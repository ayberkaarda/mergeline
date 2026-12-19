//! Buffering, snapshots, hostile updates and resource limits.

use std::time::{Duration, Instant};

use mergeline_crdt::{ApplyError, Doc, Id, InsertRun, Update};

#[test]
fn snapshots_include_buffered_updates() {
    let mut a = Doc::new(1);
    let ux = a.insert(0, "x");
    let uy = a.insert(1, "y");
    let del = a.delete(0, 1);

    let mut b = Doc::new(2);
    b.apply_update(&uy).unwrap();
    b.apply_update(&del).unwrap();
    assert_eq!(b.pending_len(), 2);

    let mut restored = Doc::new(3);
    restored
        .apply_update_bytes(&b.encode_state_as_update().encode())
        .unwrap();
    restored.apply_update(&ux).unwrap();
    assert_eq!(restored.text(), "y");
    assert_eq!(restored.pending_len(), 0);
}

#[test]
fn reverse_delivery_of_many_runs_is_not_quadratic() {
    let mut a = Doc::new(1);
    let updates: Vec<Update> = (0..20_000).map(|i| a.insert(i, "x")).collect();
    let mut b = Doc::new(2);
    let start = Instant::now();
    for u in updates.iter().rev() {
        b.apply_update(u).unwrap();
    }
    let elapsed = start.elapsed();
    assert_eq!(b.units(), a.units());
    assert_eq!(b.pending_len(), 0);
    // Repeated scans of the buffer took minutes here; indexed wake-ups take well under a second.
    assert!(elapsed < Duration::from_secs(10), "took {elapsed:?}");
}

#[test]
fn self_referencing_and_same_origin_runs_are_refused() {
    let mut doc = Doc::new(1);
    let bad = |left, right| Update {
        inserts: vec![InsertRun {
            id: Id::new(7, 3),
            left,
            right,
            content: vec![u16::from(b'q')],
        }],
        deletes: Vec::new(),
    };
    for update in [
        bad(Some(Id::new(7, 3)), None),
        bad(None, Some(Id::new(7, 9))),
        bad(Some(Id::new(8, 1)), Some(Id::new(8, 1))),
    ] {
        assert_eq!(
            doc.apply_update(&update).unwrap_err(),
            ApplyError::InvalidRun(Id::new(7, 3))
        );
    }
    assert_eq!(doc.pending_len(), 0);
}

#[test]
fn conflicting_payloads_are_refused_and_do_not_block_the_real_run() {
    let mut a = Doc::new(1);
    let real = a.insert(0, "x");
    let forged = Update {
        inserts: vec![InsertRun {
            id: Id::new(1, 0),
            left: Some(Id::new(42, 99)),
            right: None,
            content: vec![u16::from(b'q')],
        }],
        deletes: Vec::new(),
    };
    let mut b = Doc::new(2);
    b.apply_update(&forged).unwrap();
    assert_eq!(b.pending_len(), 1);
    // The forged copy waits for an item that never comes; the real run still applies.
    b.apply_update(&real).unwrap();
    assert_eq!(b.text(), "x");
    // Once the real run is known, a different payload under its id is refused.
    assert_eq!(
        b.apply_update(&forged).unwrap_err(),
        ApplyError::Conflict(Id::new(1, 0))
    );
    let mut tampered = real.clone();
    tampered.inserts[0].content = vec![u16::from(b'z')];
    assert_eq!(
        b.apply_update(&tampered).unwrap_err(),
        ApplyError::Conflict(Id::new(1, 0))
    );
    assert_eq!(b.text(), "x");
}

#[test]
fn pending_buffer_is_capped() {
    let mut doc = Doc::new(1);
    let huge = Update {
        inserts: vec![InsertRun {
            id: Id::new(5, 10),
            left: None,
            right: None,
            content: vec![u16::from(b'a'); (1 << 20) + 1],
        }],
        deletes: Vec::new(),
    };
    let applied = doc.apply_update(&huge).unwrap();
    assert_eq!(applied.dropped, 1);
    assert_eq!(doc.pending_len(), 0);
}

#[test]
fn duplicates_are_reported_as_nothing_new() {
    let mut a = Doc::new(1);
    let u1 = a.insert(0, "hello");
    let u2 = a.delete(0, 1);
    let mut b = Doc::new(2);
    let first = b.apply_update(&u1).unwrap();
    assert!(!first.is_empty());
    assert_eq!(b.accepted_update(&first), u1);
    assert!(b.apply_update(&u1).unwrap().is_empty());
    let del = b.apply_update(&u2).unwrap();
    assert_eq!(b.accepted_update(&del), u2);
    assert!(b.apply_update(&u2).unwrap().is_empty());
}
