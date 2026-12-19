//! Parts of updates that wait for their dependencies.
//!
//! An insert run waits for exactly one missing item at a time and is filed under
//! that item's replica and counter. When a replica's counter advances, only the
//! runs filed under counters it has now reached are woken, so a long chain of
//! out-of-order runs is resolved in `O(n log n)` instead of by repeated scans.
//! Pending delete ranges are kept per replica as disjoint intervals.

use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{Hash, Hasher};

use crate::update::{DeleteRange, InsertRun};
use crate::{Id, ReplicaId};

/// Upper bound on buffered work: buffered code units plus buffered delete ranges.
pub(crate) const MAX_PENDING_COST: usize = 1 << 20;

/// Hash of everything in a run except its id, to tell equal copies from conflicting ones.
pub(crate) fn fingerprint(run: &InsertRun) -> u64 {
    let mut h = DefaultHasher::new();
    run.left.hash(&mut h);
    run.right.hash(&mut h);
    run.content.hash(&mut h);
    h.finish()
}

/// Outcome of buffering something.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Buffered {
    /// It was not buffered before.
    New,
    /// An equal copy was already buffered.
    Known,
    /// The buffer is full; it was dropped.
    Full,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct Pending {
    runs: HashMap<ReplicaId, BTreeMap<u32, Vec<InsertRun>>>,
    fingerprints: HashSet<(Id, u64)>,
    deletes: HashMap<ReplicaId, BTreeMap<u32, u32>>,
    run_count: usize,
    delete_count: usize,
    cost: usize,
}

impl Pending {
    pub(crate) fn len(&self) -> usize {
        self.run_count + self.delete_count
    }

    /// Files `run` until item `dep` exists.
    pub(crate) fn park(&mut self, dep: Id, run: InsertRun) -> Buffered {
        let key = (run.id, fingerprint(&run));
        if self.fingerprints.contains(&key) {
            return Buffered::Known;
        }
        let cost = run.content.len();
        if self.cost + cost > MAX_PENDING_COST {
            return Buffered::Full;
        }
        self.fingerprints.insert(key);
        self.cost += cost;
        self.run_count += 1;
        self.runs
            .entry(dep.replica)
            .or_default()
            .entry(dep.seq)
            .or_default()
            .push(run);
        Buffered::New
    }

    /// Removes and returns the runs waiting for an item of `replica` below `next`.
    pub(crate) fn take_ready(&mut self, replica: ReplicaId, next: u32) -> Vec<InsertRun> {
        let Some(map) = self.runs.get_mut(&replica) else {
            return Vec::new();
        };
        if map.first_key_value().is_none_or(|(&k, _)| k >= next) {
            return Vec::new();
        }
        let rest = map.split_off(&next);
        let ready = std::mem::replace(map, rest);
        if map.is_empty() {
            self.runs.remove(&replica);
        }
        let out: Vec<InsertRun> = ready.into_values().flatten().collect();
        for run in &out {
            self.fingerprints.remove(&(run.id, fingerprint(run)));
            self.cost -= run.content.len();
            self.run_count -= 1;
        }
        out
    }

    /// Every buffered run.
    pub(crate) fn runs(&self) -> impl Iterator<Item = &InsertRun> {
        self.runs.values().flat_map(|m| m.values().flatten())
    }

    /// Buffers a delete range, merging it with touching ranges of the same replica.
    pub(crate) fn add_delete(&mut self, range: DeleteRange) -> Buffered {
        let (mut start, mut end) = (range.start, range.end());
        if end <= start {
            return Buffered::Known;
        }
        let map = self.deletes.entry(range.replica).or_default();
        if let Some((_, &e)) = map.range(..=start).next_back() {
            if e >= end {
                return Buffered::Known;
            }
        }
        if self.cost >= MAX_PENDING_COST {
            return Buffered::Full;
        }
        let touching: Vec<(u32, u32)> = map
            .range(..=end)
            .rev()
            .take_while(|&(_, &e)| e >= start)
            .map(|(&s, &e)| (s, e))
            .collect();
        for (s, e) in touching {
            start = start.min(s);
            end = end.max(e);
            map.remove(&s);
            self.delete_count -= 1;
            self.cost -= 1;
        }
        map.insert(start, end);
        self.delete_count += 1;
        self.cost += 1;
        Buffered::New
    }

    /// Removes and returns the delete ranges of `replica` that start below `next`.
    pub(crate) fn take_deletes(&mut self, replica: ReplicaId, next: u32) -> Vec<DeleteRange> {
        let Some(map) = self.deletes.get_mut(&replica) else {
            return Vec::new();
        };
        if map.first_key_value().is_none_or(|(&k, _)| k >= next) {
            return Vec::new();
        }
        let rest = map.split_off(&next);
        let ready = std::mem::replace(map, rest);
        if map.is_empty() {
            self.deletes.remove(&replica);
        }
        self.delete_count -= ready.len();
        self.cost -= ready.len();
        ready
            .into_iter()
            .map(|(start, end)| DeleteRange {
                replica,
                start,
                len: end - start,
            })
            .collect()
    }

    /// Every buffered delete range.
    pub(crate) fn deletes(&self) -> impl Iterator<Item = DeleteRange> + '_ {
        self.deletes.iter().flat_map(|(&replica, m)| {
            m.iter().map(move |(&start, &end)| DeleteRange {
                replica,
                start,
                len: end - start,
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn range(replica: ReplicaId, start: u32, len: u32) -> DeleteRange {
        DeleteRange {
            replica,
            start,
            len,
        }
    }

    #[test]
    fn delete_ranges_merge_and_wake_by_counter() {
        let mut p = Pending::default();
        assert_eq!(p.add_delete(range(1, 10, 5)), Buffered::New);
        assert_eq!(p.add_delete(range(1, 11, 2)), Buffered::Known);
        assert_eq!(p.add_delete(range(1, 15, 5)), Buffered::New);
        assert_eq!(p.add_delete(range(1, 30, 1)), Buffered::New);
        assert_eq!(p.len(), 2);
        assert!(p.take_deletes(1, 10).is_empty());
        assert_eq!(p.take_deletes(1, 11), vec![range(1, 10, 10)]);
        assert_eq!(p.deletes().collect::<Vec<_>>(), vec![range(1, 30, 1)]);
    }

    #[test]
    fn runs_are_deduplicated_and_woken_by_dependency() {
        let mut p = Pending::default();
        let run = InsertRun {
            id: Id::new(2, 5),
            left: Some(Id::new(2, 4)),
            right: None,
            content: vec![1, 2],
        };
        assert_eq!(p.park(Id::new(2, 4), run.clone()), Buffered::New);
        assert_eq!(p.park(Id::new(2, 4), run.clone()), Buffered::Known);
        assert!(p.take_ready(2, 4).is_empty());
        assert_eq!(p.take_ready(2, 5), vec![run]);
        assert_eq!(p.len(), 0);
    }
}
