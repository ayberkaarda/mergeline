//! FugueMax edge cases, each checked against the naive reference implementation
//! and, where the answer is easy to state, against the expected text.

mod support;

use mergeline_crdt::{Doc, Update};
use support::{RefDoc, shape};

/// Delivers every update to a fresh replica in reverse order and to the
/// reference in creation order, and checks both agree with `doc`.
fn check_against_reference(docs: &[&Doc], log: &[Update]) {
    let mut reference = RefDoc::default();
    for u in log {
        reference.apply(u);
    }
    let mut late = Doc::new(999);
    for u in log.iter().rev() {
        late.apply_update(u).unwrap();
    }
    assert_eq!(late.pending_len(), 0);
    assert_eq!(shape(&late.items()), shape(reference.items()));
    for doc in docs {
        let mut doc = (*doc).clone();
        for u in log {
            doc.apply_update(u).unwrap();
        }
        assert_eq!(shape(&doc.items()), shape(reference.items()));
        doc.check_invariants();
    }
}

#[test]
fn nested_right_origins() {
    let mut log = Vec::new();
    let mut a = Doc::new(1);
    let mut b = Doc::new(2);
    log.push(a.insert(0, "ac"));
    b.apply_update(&log[0]).unwrap();
    // Concurrently: B puts "b" between a and c; A puts "x" there, then "y"
    // between a and its own x, so y's right origin is a sibling of b.
    log.push(b.insert(1, "b"));
    log.push(a.insert(1, "x"));
    log.push(a.insert(1, "y"));
    check_against_reference(&[&a, &b], &log);
    for u in &log {
        a.apply_update(u).unwrap();
        b.apply_update(u).unwrap();
    }
    assert_eq!(a.text(), "ayxbc");
    assert_eq!(b.text(), "ayxbc");
}

#[test]
fn backward_runs_with_forward_tails_do_not_interleave() {
    let mut log = Vec::new();
    let mut a = Doc::new(1);
    let mut b = Doc::new(2);
    log.push(a.insert(0, "[]"));
    b.apply_update(&log[0]).unwrap();
    // Each replica types a word backwards at the same place, then appends a tail.
    for c in ["c", "b", "a"] {
        log.push(a.insert(1, c));
    }
    log.push(a.insert(4, "!!"));
    for c in ["z", "y", "x"] {
        log.push(b.insert(1, c));
    }
    log.push(b.insert(4, "??"));
    check_against_reference(&[&a, &b], &log);
    for u in &log {
        a.apply_update(u).unwrap();
        b.apply_update(u).unwrap();
    }
    let text = a.text();
    assert_eq!(text, b.text());
    assert!(
        text == "[abc!!xyz??]" || text == "[xyz??abc!!]",
        "interleaved: {text}"
    );
}

#[test]
fn utf16_units_and_unpaired_surrogates_survive_sync() {
    let mut a = Doc::new(1);
    let mut b = Doc::new(2);
    let mut log = vec![a.insert(0, "a\u{1d11e}b")];
    // Split the surrogate pair with a raw unit and add a lone high surrogate.
    log.push(a.insert_units(2, &[u16::from(b'|')]));
    log.push(a.insert_units(0, &[0xd800]));
    for u in &log {
        b.apply_update_bytes(&u.encode()).unwrap();
    }
    assert_eq!(b.units(), a.units());
    assert_eq!(b.units(), vec![0xd800, 0x61, 0xd834, 0x7c, 0xdd1e, 0x62]);
    let mut copy = Doc::new(3);
    copy.apply_update_bytes(&a.encode_state_as_update().encode())
        .unwrap();
    assert_eq!(copy.units(), a.units());
}

#[test]
fn multi_chunk_concurrent_histories_match_the_reference() {
    let mut docs: Vec<Doc> = (1..=3).map(Doc::new).collect();
    let mut log: Vec<Update> = Vec::new();
    let mut seed = 0x2545_f491_4f6c_dd1du64;
    let mut next = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    for round in 0..6 {
        for d in docs.iter_mut() {
            for _ in 0..120 {
                let r = next();
                if r % 5 == 0 && !d.is_empty() {
                    let pos = (next() as usize) % d.len();
                    log.push(d.delete(pos, 1 + (r as usize >> 8) % 3));
                } else {
                    let pos = (next() as usize) % (d.len() + 1);
                    let len = 1 + (r as usize >> 8) % 6;
                    let text: String = (0..len)
                        .map(|k| (b'a' + (k as u8 + round) % 26) as char)
                        .collect();
                    log.push(d.insert(pos, &text));
                }
            }
        }
        // Partial sync between rounds keeps histories concurrent but connected.
        let snapshot = log.clone();
        for d in docs.iter_mut() {
            for u in snapshot.iter().step_by(2) {
                d.apply_update(u).unwrap();
            }
        }
    }
    assert!(docs[0].item_count() > 1500, "spans several chunks");
    let refs: Vec<&Doc> = docs.iter().collect();
    check_against_reference(&refs, &log);
}
