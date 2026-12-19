use std::collections::BTreeMap;

use crate::encoding::{self, DecodeError};
use crate::{Id, ReplicaId};

/// For every replica, how many of its items a document has seen.
///
/// Items of one replica are always integrated in counter order, so this single
/// number per replica describes exactly which inserts a document contains.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StateVector(pub BTreeMap<ReplicaId, u32>);

impl StateVector {
    /// Number of items of `replica` that are known.
    pub fn get(&self, replica: ReplicaId) -> u32 {
        self.0.get(&replica).copied().unwrap_or(0)
    }

    /// Encodes the state vector in the binary format.
    pub fn encode(&self) -> Vec<u8> {
        encoding::encode_state_vector(self)
    }

    /// Decodes a state vector. An empty slice decodes to the empty state vector.
    pub fn decode(bytes: &[u8]) -> Result<Self, DecodeError> {
        encoding::decode_state_vector(bytes)
    }
}

/// A run of consecutive inserts made by one replica.
///
/// The first unit has the origins `left` and `right`; each following unit has the
/// previous unit of the run as its left origin and the same right origin.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InsertRun {
    /// Id of the first unit; the others follow with consecutive counters.
    pub id: Id,
    /// Left origin of the first unit, `None` for the start of the document.
    pub left: Option<Id>,
    /// Right origin of every unit, `None` for the end of the document.
    pub right: Option<Id>,
    /// The inserted UTF-16 code units.
    pub content: Vec<u16>,
}

impl InsertRun {
    /// Structural checks that need no document: the run has content, its
    /// counters fit in 32 bits, and its origins could have existed before it
    /// (neither is the run itself or a later item of the same replica, and the
    /// two origins differ).
    pub fn is_valid(&self) -> bool {
        let Ok(len) = u32::try_from(self.content.len()) else {
            return false;
        };
        if len == 0 || self.id.seq.checked_add(len).is_none() {
            return false;
        }
        let earlier =
            |o: Option<Id>| o.is_none_or(|o| o.replica != self.id.replica || o.seq < self.id.seq);
        earlier(self.left)
            && earlier(self.right)
            && (self.left.is_none() || self.left != self.right)
    }
}

/// A range of deleted items of one replica: counters `start..start + len`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct DeleteRange {
    /// Replica that created the deleted items.
    pub replica: ReplicaId,
    /// First deleted counter.
    pub start: u32,
    /// Number of deleted counters.
    pub len: u32,
}

impl DeleteRange {
    /// One past the last deleted counter, saturating at `u32::MAX`.
    pub fn end(&self) -> u32 {
        self.start.saturating_add(self.len)
    }
}

/// A set of changes that can be sent to another replica.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Update {
    /// Inserted runs, in an order that respects causality.
    pub inserts: Vec<InsertRun>,
    /// Deleted ranges, sorted and coalesced.
    pub deletes: Vec<DeleteRange>,
}

impl Update {
    /// True when the update carries no change.
    pub fn is_empty(&self) -> bool {
        self.inserts.is_empty() && self.deletes.is_empty()
    }

    /// Encodes the update in the binary format.
    pub fn encode(&self) -> Vec<u8> {
        encoding::encode_update(self)
    }

    /// Decodes an update from the binary format.
    pub fn decode(bytes: &[u8]) -> Result<Self, DecodeError> {
        encoding::decode_update(bytes)
    }
}

/// Sorts delete ranges and merges the ones that touch or overlap.
pub(crate) fn normalize_deletes(ranges: &mut Vec<DeleteRange>) {
    ranges.retain(|r| r.len > 0);
    ranges.sort_unstable();
    let mut out: Vec<DeleteRange> = Vec::with_capacity(ranges.len());
    for r in ranges.drain(..) {
        match out.last_mut() {
            Some(last) if last.replica == r.replica && r.start <= last.end() => {
                let end = last.end().max(r.end());
                last.len = end - last.start;
            }
            _ => out.push(r),
        }
    }
    *ranges = out;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_merges_adjacent_and_overlapping_ranges() {
        let mut ranges = vec![
            DeleteRange {
                replica: 2,
                start: 5,
                len: 2,
            },
            DeleteRange {
                replica: 1,
                start: 3,
                len: 2,
            },
            DeleteRange {
                replica: 1,
                start: 0,
                len: 3,
            },
            DeleteRange {
                replica: 2,
                start: 6,
                len: 4,
            },
            DeleteRange {
                replica: 2,
                start: 20,
                len: 0,
            },
        ];
        normalize_deletes(&mut ranges);
        assert_eq!(
            ranges,
            vec![
                DeleteRange {
                    replica: 1,
                    start: 0,
                    len: 5
                },
                DeleteRange {
                    replica: 2,
                    start: 5,
                    len: 5
                },
            ]
        );
    }
}
