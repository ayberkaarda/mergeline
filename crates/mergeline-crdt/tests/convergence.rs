//! Property tests: replicas that edit concurrently and receive each other's
//! updates in any order, any number of times, end with identical documents.

use mergeline_crdt::{Doc, StateVector, Update};
use proptest::prelude::*;

#[derive(Clone, Debug)]
enum Op {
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

fn op(replicas: usize) -> impl Strategy<Value = Op> {
    let r = 0..replicas;
    prop_oneof![
        4 => (r.clone(), any::<usize>(), "[a-e]{1,4}")
            .prop_map(|(replica, pos, text)| Op::Insert { replica, pos, text }),
        2 => (r.clone(), any::<usize>(), 1usize..4)
            .prop_map(|(replica, pos, len)| Op::Delete { replica, pos, len }),
        3 => (r.clone(), any::<usize>())
            .prop_map(|(replica, message)| Op::Deliver { replica, message }),
        1 => (r.clone(), r).prop_map(|(into, from)| Op::Merge { into, from }),
    ]
}

fn scenario() -> impl Strategy<Value = (usize, Vec<Op>, u64)> {
    (2usize..=5).prop_flat_map(|n| (Just(n), prop::collection::vec(op(n), 1..120), any::<u64>()))
}

/// Deterministic shuffle so a failing case shrinks and replays exactly.
fn shuffle<T>(items: &mut [T], mut seed: u64) {
    for i in (1..items.len()).rev() {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        let j = (seed % (i as u64 + 1)) as usize;
        items.swap(i, j);
    }
}

fn run(n: usize, ops: &[Op], seed: u64) -> Vec<Doc> {
    let mut docs: Vec<Doc> = (0..n).map(|i| Doc::new(100 + i as u32)).collect();
    let mut messages: Vec<Vec<u8>> = Vec::new();
    for op in ops {
        match op {
            Op::Insert { replica, pos, text } => {
                let doc = &mut docs[*replica];
                let pos = pos % (doc.len() + 1);
                let mut expected = doc.text();
                expected.insert_str(pos, text);
                messages.push(doc.insert(pos, text).encode());
                assert_eq!(doc.text(), expected, "local insert");
            }
            Op::Delete { replica, pos, len } => {
                let doc = &mut docs[*replica];
                if doc.is_empty() {
                    continue;
                }
                let pos = pos % doc.len();
                let end = (pos + len).min(doc.len());
                let mut expected = doc.text();
                expected.replace_range(pos..end, "");
                messages.push(doc.delete(pos, *len).encode());
                assert_eq!(doc.text(), expected, "local delete");
            }
            Op::Deliver { replica, message } => {
                if !messages.is_empty() {
                    let bytes = &messages[message % messages.len()];
                    docs[*replica].apply_update_bytes(bytes).unwrap();
                }
            }
            Op::Merge { into, from } => {
                if into != from {
                    let sv = StateVector::decode(&docs[*into].state_vector().encode()).unwrap();
                    let bytes = docs[*from].encode_update_since(&sv).encode();
                    docs[*into].apply_update_bytes(&bytes).unwrap();
                }
            }
        }
        for doc in &docs {
            doc.check_invariants();
        }
    }
    for (i, doc) in docs.iter_mut().enumerate() {
        let mut order: Vec<usize> = (0..messages.len()).chain(0..messages.len() / 2).collect();
        shuffle(
            &mut order,
            seed.wrapping_add((i as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15)) | 1,
        );
        for m in order {
            doc.apply_update_bytes(&messages[m]).unwrap();
        }
    }
    docs
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    #[test]
    fn replicas_converge((n, ops, seed) in scenario()) {
        let docs = run(n, &ops, seed);
        let reference = docs[0].items();
        for doc in &docs {
            prop_assert_eq!(doc.pending_len(), 0);
            prop_assert_eq!(doc.text(), docs[0].text());
            prop_assert_eq!(doc.items(), reference.clone());
            doc.check_invariants();
        }
    }

    #[test]
    fn merging_full_states_converges((n, ops, seed) in scenario()) {
        let docs = run(n, &ops, seed);
        let mut fresh = Doc::new(1);
        for doc in docs.iter().rev() {
            fresh.merge(doc);
        }
        prop_assert_eq!(fresh.text(), docs[0].text());
        let mut copy = Doc::new(2);
        copy.apply_update_bytes(&docs[n - 1].encode_state_as_update().encode()).unwrap();
        prop_assert_eq!(copy.items(), docs[0].items());
    }

    #[test]
    fn updates_round_trip_through_bytes((n, ops, seed) in scenario()) {
        let docs = run(n, &ops, seed);
        let update = docs[0].encode_state_as_update();
        prop_assert_eq!(Update::decode(&update.encode()).unwrap(), update);
    }

    #[test]
    fn decoding_garbage_never_panics(bytes in prop::collection::vec(any::<u8>(), 0..64)) {
        let mut doc = Doc::new(1);
        let _ = doc.apply_update_bytes(&bytes);
        let _ = StateVector::decode(&bytes);
        doc.check_invariants();
    }
}
