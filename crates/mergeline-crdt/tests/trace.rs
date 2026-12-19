//! Replays a small recorded editing trace (positions in UTF-16 units, in the
//! `[position, deleted, inserted]` patch format of common editing-trace corpora)
//! and checks the result on the editing replica and on remote replicas.

use mergeline_crdt::{Doc, Update};

const PATCHES: &[(usize, usize, &str)] = &[
    (0, 0, "The quick brown fox"),
    (19, 0, " jumps over the lazy dog."),
    (4, 6, ""),
    (4, 0, "slow "),
    (39, 3, "cat"),
    (0, 0, "> "),
    (44, 1, "!"),
    (2, 3, "A"),
    (8, 0, ", red"),
    (23, 0, " \u{1f98a}"),
];

const END: &str = "> A slow, red brown fox \u{1f98a} jumps over the lazy cat!";

fn replay() -> (Doc, Vec<Update>) {
    let mut doc = Doc::new(7);
    let mut model: Vec<u16> = Vec::new();
    let mut updates = Vec::new();
    for &(pos, del, ins) in PATCHES {
        if del > 0 {
            updates.push(doc.delete(pos, del));
            model.drain(pos..pos + del);
        }
        if !ins.is_empty() {
            updates.push(doc.insert(pos, ins));
            let units: Vec<u16> = ins.encode_utf16().collect();
            model.splice(pos..pos, units);
        }
        assert_eq!(doc.units(), model);
    }
    (doc, updates)
}

#[test]
fn trace_produces_the_recorded_text() {
    let (doc, _) = replay();
    assert_eq!(doc.text(), END);
    doc.check_invariants();
}

#[test]
fn remote_replicas_converge_in_any_delivery_order() {
    let (doc, updates) = replay();
    let bytes: Vec<Vec<u8>> = updates.iter().map(Update::encode).collect();

    let mut reversed = Doc::new(8);
    for b in bytes.iter().rev() {
        reversed.apply_update_bytes(b).unwrap();
    }
    assert_eq!(reversed.text(), END);
    assert_eq!(reversed.pending_len(), 0);

    let mut twice = Doc::new(9);
    for b in bytes.iter().chain(bytes.iter()) {
        twice.apply_update_bytes(b).unwrap();
    }
    assert_eq!(twice.items(), doc.items());
}

#[test]
fn state_vector_sync_sends_only_missing_parts() {
    let (doc, updates) = replay();
    let mut peer = Doc::new(8);
    for u in &updates[..4] {
        peer.apply_update(u).unwrap();
    }
    let full = doc.encode_state_as_update().encode().len();
    let delta = doc.encode_update_since(&peer.state_vector());
    assert!(delta.encode().len() < full);
    peer.apply_update(&delta).unwrap();
    assert_eq!(peer.text(), END);
}
