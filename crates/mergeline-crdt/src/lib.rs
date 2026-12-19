//! A text sequence CRDT based on Fugue (FugueMax), with a compact binary update format.
//!
//! Every UTF-16 code unit of the text is an item with a unique [`Id`] made of the
//! replica that created it and that replica's own counter. An item remembers the
//! items that were its left and right neighbours when it was inserted (its
//! *origins*). Concurrent inserts between the same origins are ordered by the
//! Fugue rule, which never interleaves two runs of text typed concurrently at the
//! same place, whether they were typed forwards or backwards.
//!
//! Deleted items stay in the sequence as tombstones so that later inserts can
//! still find their origins. Updates are delivered in any order and any number of
//! times: an update whose dependencies are missing is buffered until they arrive,
//! and an update that was already applied is ignored.
//!
//! ```
//! use mergeline_crdt::Doc;
//!
//! let mut a = Doc::new(1);
//! let mut b = Doc::new(2);
//! let ua = a.insert(0, "Hello");
//! let ub = b.insert(0, "World");
//! a.apply_update(&ub).unwrap();
//! b.apply_update(&ua).unwrap();
//! assert_eq!(a.text(), b.text());
//! ```

mod doc;
mod encoding;
mod pending;
mod update;

pub use doc::{Applied, ApplyError, Doc, ItemInfo};
pub use encoding::{DecodeError, MAX_DELETE_RANGES, MAX_REPLICAS, MAX_RUNS, MAX_UNITS};
pub use update::{DeleteRange, InsertRun, StateVector, Update};

/// Identifier of a replica. Two live replicas must never share an id.
pub type ReplicaId = u32;

/// Unique identifier of one item (one UTF-16 code unit) of the text.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Id {
    /// The replica that created the item.
    pub replica: ReplicaId,
    /// Position of the item in the creating replica's own sequence, starting at 0.
    pub seq: u32,
}

impl Id {
    /// Creates an id.
    pub const fn new(replica: ReplicaId, seq: u32) -> Self {
        Self { replica, seq }
    }
}
