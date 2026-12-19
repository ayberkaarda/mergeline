//! Shared helpers for the integration tests: random editing scenarios and an
//! independent reference implementation of FugueMax.
#![allow(dead_code)]

use std::collections::HashMap;

use mergeline_crdt::{Doc, Id, ItemInfo, Update};
use proptest::prelude::*;

/// A deliberately naive FugueMax: a flat vector and the integration rule written
/// exactly as in the reference description, with positions found by index.
#[derive(Default)]
pub struct RefDoc {
    items: Vec<ItemInfo>,
    pos: HashMap<Id, usize>,
}

impl RefDoc {
    fn index(&self, id: Id) -> usize {
        self.pos[&id]
    }

    fn integrate(&mut self, item: ItemInfo) {
        let len = self.items.len() as isize;
        let left = item.left.map_or(-1, |id| self.index(id) as isize);
        let right = item.right.map_or(len, |id| self.index(id) as isize);
        let mut dest = left + 1;
        let mut scanning = false;
        let mut i = dest;
        loop {
            if !scanning {
                dest = i;
            }
            if i == len || i == right {
                break;
            }
            let other = &self.items[i as usize];
            let o_left = other.left.map_or(-1, |id| self.index(id) as isize);
            let o_right = other.right.map_or(len, |id| self.index(id) as isize);
            if o_left < left {
                break;
            } else if o_left == left {
                if o_right < right {
                    scanning = true;
                } else if o_right == right {
                    if item.id.replica < other.id.replica {
                        break;
                    }
                    scanning = false;
                } else {
                    scanning = false;
                }
            }
            i += 1;
        }
        self.items.insert(dest as usize, item);
        for (k, it) in self.items.iter().enumerate().skip(dest as usize) {
            self.pos.insert(it.id, k);
        }
    }

    /// Applies an update whose dependencies are all present (causal order).
    pub fn apply(&mut self, update: &Update) {
        for run in &update.inserts {
            for (k, &unit) in run.content.iter().enumerate() {
                let seq = run.id.seq + k as u32;
                let id = Id::new(run.id.replica, seq);
                if self.pos.contains_key(&id) {
                    continue;
                }
                let left = if k == 0 {
                    run.left
                } else {
                    Some(Id::new(run.id.replica, seq - 1))
                };
                self.integrate(ItemInfo {
                    id,
                    left,
                    right: run.right,
                    deleted: false,
                    unit,
                });
            }
        }
        for d in &update.deletes {
            for seq in d.start..d.end() {
                let i = self.index(Id::new(d.replica, seq));
                self.items[i].deleted = true;
            }
        }
    }

    pub fn items(&self) -> &[ItemInfo] {
        &self.items
    }
}

/// Replays every message in creation order (a causal order) into the reference.
pub fn reference(messages: &[Vec<u8>]) -> RefDoc {
    let mut r = RefDoc::default();
    for m in messages {
        r.apply(&Update::decode(m).unwrap());
    }
    r
}

#[derive(Clone, Debug)]
pub enum Op {
    Insert {
        replica: usize,
        pos: usize,
        text: String,
    },
    Delete {
        replica: usize,
        pos: usize,
        len: usize,
    },
    Deliver {
        replica: usize,
        message: usize,
    },
    Merge {
        into: usize,
        from: usize,
    },
}

fn text() -> impl Strategy<Value = String> {
    prop_oneof![
        6 => "[a-e]{1,4}",
        2 => "[a-cé\u{1d11e}]{1,6}",
        1 => "[a-z]{20,60}",
    ]
}

fn op(replicas: usize) -> impl Strategy<Value = Op> {
    let r = 0..replicas;
    prop_oneof![
        4 => (r.clone(), any::<usize>(), text())
            .prop_map(|(replica, pos, text)| Op::Insert { replica, pos, text }),
        2 => (r.clone(), any::<usize>(), 1usize..6)
            .prop_map(|(replica, pos, len)| Op::Delete { replica, pos, len }),
        3 => (r.clone(), any::<usize>())
            .prop_map(|(replica, message)| Op::Deliver { replica, message }),
        1 => (r.clone(), r).prop_map(|(into, from)| Op::Merge { into, from }),
    ]
}

pub fn scenario(max_ops: usize) -> impl Strategy<Value = (usize, Vec<Op>, u64)> {
    (2usize..=5).prop_flat_map(move |n| {
        (
            Just(n),
            prop::collection::vec(op(n), 1..max_ops),
            any::<u64>(),
        )
    })
}

/// Deterministic shuffle so a failing case shrinks and replays exactly.
pub fn shuffle<T>(items: &mut [T], mut seed: u64) {
    for i in (1..items.len()).rev() {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        let j = (seed % (i as u64 + 1)) as usize;
        items.swap(i, j);
    }
}

/// Runs the ops: local edits (checked against a plain UTF-16 model), random
/// out-of-order and duplicate deliveries, and occasional state-vector merges.
/// Returns the replicas and every update in creation order.
pub fn run(n: usize, ops: &[Op]) -> (Vec<Doc>, Vec<Vec<u8>>) {
    let mut docs: Vec<Doc> = (0..n).map(|i| Doc::new(100 + i as u32)).collect();
    let mut messages: Vec<Vec<u8>> = Vec::new();
    for op in ops {
        match op {
            Op::Insert { replica, pos, text } => {
                let doc = &mut docs[*replica];
                let pos = pos % (doc.len() + 1);
                let units: Vec<u16> = text.encode_utf16().collect();
                let mut expected = doc.units();
                expected.splice(pos..pos, units.iter().copied());
                messages.push(doc.insert_units(pos, &units).encode());
                assert_eq!(doc.units(), expected, "local insert");
            }
            Op::Delete { replica, pos, len } => {
                let doc = &mut docs[*replica];
                if doc.is_empty() {
                    continue;
                }
                let pos = pos % doc.len();
                let end = (pos + len).min(doc.len());
                let mut expected = doc.units();
                expected.drain(pos..end);
                messages.push(doc.delete(pos, *len).encode());
                assert_eq!(doc.units(), expected, "local delete");
            }
            Op::Deliver { replica, message } => {
                if !messages.is_empty() {
                    let bytes = &messages[message % messages.len()];
                    docs[*replica].apply_update_bytes(bytes).unwrap();
                }
            }
            Op::Merge { into, from } => {
                if into != from {
                    let sv = docs[*into].state_vector();
                    let bytes = docs[*from].encode_update_since(&sv).encode();
                    docs[*into].apply_update_bytes(&bytes).unwrap();
                }
            }
        }
    }
    (docs, messages)
}

/// Item order, tombstones and content, the observable state of a replica.
pub fn shape(items: &[ItemInfo]) -> Vec<(Id, bool, u16)> {
    items.iter().map(|i| (i.id, i.deleted, i.unit)).collect()
}
