//! Property tests: replicas that edit concurrently and receive each other's
//! updates in any order, any number of times, end with identical documents,
//! and those documents match an independent reference implementation.

mod support;

use mergeline_crdt::{Doc, StateVector, Update};
use proptest::prelude::*;
use support::{reference, run, scenario, shape, shuffle};

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn replicas_converge_under_any_delivery((n, ops, seed) in scenario(120)) {
        let (mut docs, messages) = run(n, &ops);
        for (i, doc) in docs.iter_mut().enumerate() {
            let mut order: Vec<usize> = (0..messages.len()).chain(0..messages.len() / 2).collect();
            shuffle(&mut order, seed.wrapping_add((i as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15)) | 1);
            for m in order {
                doc.apply_update_bytes(&messages[m]).unwrap();
            }
        }
        let expected = shape(reference(&messages).items());
        for doc in &docs {
            doc.check_invariants();
            prop_assert_eq!(doc.pending_len(), 0);
            prop_assert_eq!(shape(&doc.items()), expected.clone());
        }
    }

    #[test]
    fn state_vector_sync_alone_converges_from_partially_buffered_replicas(
        (n, ops, _seed) in scenario(120)
    ) {
        // Replicas end the scenario diverged, some with buffered updates. They
        // then exchange only state-vector deltas: no original message is resent.
        let (mut docs, messages) = run(n, &ops);
        for _ in 0..2 {
            for from in 0..n {
                for into in 0..n {
                    if from != into {
                        let sv = StateVector::decode(&docs[into].state_vector().encode()).unwrap();
                        let bytes = docs[from].encode_update_since(&sv).encode();
                        docs[into].apply_update_bytes(&bytes).unwrap();
                    }
                }
            }
        }
        let expected = shape(reference(&messages).items());
        for doc in &docs {
            doc.check_invariants();
            prop_assert_eq!(doc.pending_len(), 0);
            prop_assert_eq!(shape(&doc.items()), expected.clone());
        }
    }

    #[test]
    fn snapshots_of_buffering_replicas_lose_nothing((n, ops, _seed) in scenario(120)) {
        let (docs, messages) = run(n, &ops);
        let mut restored: Vec<Doc> = docs
            .iter()
            .enumerate()
            .map(|(i, d)| {
                let mut copy = Doc::new(500 + i as u32);
                copy.apply_update_bytes(&d.encode_state_as_update().encode()).unwrap();
                copy
            })
            .collect();
        for (copy, doc) in restored.iter().zip(&docs) {
            prop_assert_eq!(copy.pending_len(), doc.pending_len());
            prop_assert_eq!(copy.units(), doc.units());
        }
        let expected = shape(reference(&messages).items());
        for copy in &mut restored {
            for m in &messages {
                copy.apply_update_bytes(m).unwrap();
            }
            prop_assert_eq!(shape(&copy.items()), expected.clone());
        }
    }

    #[test]
    fn updates_round_trip_through_bytes((n, ops, _seed) in scenario(60)) {
        let (docs, _) = run(n, &ops);
        for doc in &docs {
            let update = doc.encode_state_as_update();
            prop_assert_eq!(Update::decode(&update.encode()).unwrap(), update);
        }
    }

    #[test]
    fn decoding_garbage_never_panics(bytes in prop::collection::vec(any::<u8>(), 0..64)) {
        let mut doc = Doc::new(1);
        let _ = doc.apply_update_bytes(&bytes);
        let _ = StateVector::decode(&bytes);
        doc.check_invariants();
    }
}
