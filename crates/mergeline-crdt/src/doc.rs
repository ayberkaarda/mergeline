//! The document: items, their order, and the Fugue integration rule.
//!
//! Items live in an arena (`items`) in the order this replica integrated them,
//! which is always a causal order. The document order is kept in chunks of at
//! most [`CHUNK_MAX`] item indices; each chunk knows how many visible units it
//! holds, so finding the n-th visible unit walks chunks instead of items. A small
//! cursor remembers the last chunk visited, which makes the typical editing
//! pattern (many edits close to each other) cheap.

use std::collections::HashMap;
use std::fmt;

use crate::pending::{Buffered, Pending, fingerprint};
use crate::update::{DeleteRange, InsertRun, StateVector, Update, normalize_deletes};
use crate::{DecodeError, Id, ReplicaId};

const NONE: u32 = u32::MAX;
const CHUNK_MAX: usize = 512;

#[derive(Clone, Debug)]
struct Item {
    client: u32,
    seq: u32,
    left: u32,
    right: u32,
    chunk: u32,
    unit: u16,
    deleted: bool,
}

#[derive(Clone, Debug, Default)]
struct Chunk {
    items: Vec<u32>,
    visible: u32,
    ord: u32,
}

/// One item as seen by an inspector.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ItemInfo {
    /// The item's id.
    pub id: Id,
    /// The item that was immediately left of it when it was inserted.
    pub left: Option<Id>,
    /// The item that was immediately right of it when it was inserted.
    pub right: Option<Id>,
    /// Whether the item has been deleted (it stays as a tombstone).
    pub deleted: bool,
    /// The UTF-16 code unit the item holds.
    pub unit: u16,
}

/// Why an update was refused. A refused update changes nothing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ApplyError {
    /// The bytes are not a valid update.
    Decode(DecodeError),
    /// A run references itself, a later item of its own replica, or the same
    /// item as both origins.
    InvalidRun(Id),
    /// A run reuses ids that already hold different content or origins.
    Conflict(Id),
}

impl fmt::Display for ApplyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Decode(e) => write!(f, "{e}"),
            Self::InvalidRun(id) => write!(f, "invalid insert run {}:{}", id.replica, id.seq),
            Self::Conflict(id) => write!(
                f,
                "insert run {}:{} conflicts with known items",
                id.replica, id.seq
            ),
        }
    }
}

impl std::error::Error for ApplyError {}

impl From<DecodeError> for ApplyError {
    fn from(e: DecodeError) -> Self {
        Self::Decode(e)
    }
}

/// What one [`Doc::apply_update`] call changed. Turn it into an update for
/// other replicas with [`Doc::accepted_update`].
#[derive(Clone, Debug, Default)]
pub struct Applied {
    first_item: u32,
    end_item: u32,
    deleted: Vec<u32>,
    buffered_runs: Vec<InsertRun>,
    buffered_deletes: Vec<DeleteRange>,
    /// Runs dropped because an overlapping run with different content was
    /// integrated first.
    pub conflicts: usize,
    /// Runs and ranges dropped because the pending buffer is full.
    pub dropped: usize,
}

impl Applied {
    /// True when the update brought nothing new: no item, no deletion and
    /// nothing newly buffered.
    pub fn is_empty(&self) -> bool {
        self.first_item == self.end_item
            && self.deleted.is_empty()
            && self.buffered_runs.is_empty()
            && self.buffered_deletes.is_empty()
    }
}

/// A replica of a text document.
#[derive(Clone, Debug)]
pub struct Doc {
    replica: ReplicaId,
    clients: Vec<ReplicaId>,
    client_index: HashMap<ReplicaId, u32>,
    by_client: Vec<Vec<u32>>,
    items: Vec<Item>,
    chunks: Vec<Chunk>,
    order: Vec<u32>,
    visible_len: u32,
    cursor: Option<(usize, u32)>,
    pending: Pending,
    delete_log: Option<Vec<u32>>,
}

impl Doc {
    /// Creates an empty document for the given replica.
    pub fn new(replica: ReplicaId) -> Self {
        let mut doc = Self {
            replica,
            clients: Vec::new(),
            client_index: HashMap::new(),
            by_client: Vec::new(),
            items: Vec::new(),
            chunks: Vec::new(),
            order: Vec::new(),
            visible_len: 0,
            cursor: None,
            pending: Pending::default(),
            delete_log: None,
        };
        doc.client_of(replica);
        doc
    }

    /// The replica id of this document.
    pub fn replica(&self) -> ReplicaId {
        self.replica
    }

    /// Number of visible UTF-16 code units.
    pub fn len(&self) -> usize {
        self.visible_len as usize
    }

    /// True when no visible text remains.
    pub fn is_empty(&self) -> bool {
        self.visible_len == 0
    }

    /// Number of items including tombstones.
    pub fn item_count(&self) -> usize {
        self.items.len()
    }

    /// Number of insert runs and delete ranges waiting for their dependencies.
    pub fn pending_len(&self) -> usize {
        self.pending.len()
    }

    /// The visible text. Unpaired surrogates are replaced by U+FFFD.
    pub fn text(&self) -> String {
        String::from_utf16_lossy(&self.units())
    }

    /// The visible text as UTF-16 code units.
    pub fn units(&self) -> Vec<u16> {
        let mut out = Vec::with_capacity(self.visible_len as usize);
        for &c in &self.order {
            for &i in &self.chunks[c as usize].items {
                let item = &self.items[i as usize];
                if !item.deleted {
                    out.push(item.unit);
                }
            }
        }
        out
    }

    /// Inserts `text` before the UTF-16 offset `pos` (clamped to the length) and
    /// returns the update to send to other replicas.
    pub fn insert(&mut self, pos: usize, text: &str) -> Update {
        let units: Vec<u16> = text.encode_utf16().collect();
        self.insert_units(pos, &units)
    }

    /// Inserts UTF-16 code units; see [`Doc::insert`].
    pub fn insert_units(&mut self, pos: usize, units: &[u16]) -> Update {
        if units.is_empty() {
            return Update::default();
        }
        let pos = pos.min(self.len());
        let (left, right, mut ord, mut i) = if pos == 0 {
            let right = self
                .order
                .first()
                .map_or(NONE, |&c| self.chunks[c as usize].items[0]);
            (NONE, right, 0, 0)
        } else {
            let (o, j) = self.locate(pos as u32 - 1);
            let left = self.chunks[self.order[o] as usize].items[j];
            let (ro, rj) = self.normalize(o, j + 1);
            (left, self.item_at(ro, rj), o, j + 1)
        };
        let client = self.client_of(self.replica);
        let first_seq = self.next_seq(client);
        first_seq
            .checked_add(units.len() as u32)
            .expect("replica counter overflow");
        let mut prev = left;
        for &unit in units {
            let idx = self.push_item(client, prev, right, unit);
            let (o, j) = self.insert_at(ord, i, idx);
            ord = o;
            i = j + 1;
            prev = idx;
        }
        Update {
            inserts: vec![InsertRun {
                id: Id::new(self.replica, first_seq),
                left: self.opt_id(left),
                right: self.opt_id(right),
                content: units.to_vec(),
            }],
            deletes: Vec::new(),
        }
    }

    /// Deletes `len` UTF-16 code units starting at `pos` (both clamped to the
    /// text) and returns the update to send to other replicas.
    pub fn delete(&mut self, pos: usize, len: usize) -> Update {
        let pos = pos.min(self.len());
        let len = len.min(self.len() - pos);
        if len == 0 {
            return Update::default();
        }
        let (mut ord, mut i) = self.locate(pos as u32);
        let mut deleted = Vec::with_capacity(len);
        while deleted.len() < len {
            (ord, i) = self.normalize(ord, i);
            let idx = self.chunks[self.order[ord] as usize].items[i];
            if !self.items[idx as usize].deleted {
                self.mark_deleted(idx);
                deleted.push(self.id_of(idx));
            }
            i += 1;
        }
        Update {
            inserts: Vec::new(),
            deletes: ranges_from_ids(deleted),
        }
    }

    /// For every replica, how many of its items this document holds.
    pub fn state_vector(&self) -> StateVector {
        let mut sv = StateVector::default();
        for (a, items) in self.by_client.iter().enumerate() {
            if !items.is_empty() {
                sv.0.insert(self.clients[a], items.len() as u32);
            }
        }
        sv
    }

    /// Everything a replica with state vector `sv` is missing: the inserts it has
    /// not seen, in causal order, the full set of deletions, and every update
    /// part this replica still buffers (so that a saved snapshot loses nothing).
    pub fn encode_update_since(&self, sv: &StateVector) -> Update {
        let known: Vec<u32> = self.clients.iter().map(|&r| sv.get(r)).collect();
        let indices = (0..self.items.len() as u32)
            .filter(|&idx| {
                let item = &self.items[idx as usize];
                item.seq >= known[item.client as usize]
            })
            .collect::<Vec<_>>();
        let mut inserts = self.runs_of(&indices);
        inserts.extend(self.pending.runs().cloned());
        let mut deletes = self.delete_set();
        deletes.extend(self.pending.deletes());
        normalize_deletes(&mut deletes);
        Update { inserts, deletes }
    }

    /// Groups items (given in arena order) into insert runs.
    fn runs_of(&self, indices: &[u32]) -> Vec<InsertRun> {
        let mut inserts: Vec<InsertRun> = Vec::new();
        let mut prev = NONE;
        let mut run_right = NONE;
        for &idx in indices {
            let item = &self.items[idx as usize];
            let extends = prev != NONE && prev + 1 == idx && {
                let p = &self.items[prev as usize];
                p.client == item.client
                    && p.seq + 1 == item.seq
                    && item.left == prev
                    && item.right == run_right
            };
            if extends {
                inserts
                    .last_mut()
                    .expect("a run is open")
                    .content
                    .push(item.unit);
            } else {
                inserts.push(InsertRun {
                    id: self.id_of(idx),
                    left: self.opt_id(item.left),
                    right: self.opt_id(item.right),
                    content: vec![item.unit],
                });
                run_right = item.right;
            }
            prev = idx;
        }
        inserts
    }

    /// The part of an applied update that was new to this replica, as an update
    /// to forward to others.
    pub fn accepted_update(&self, applied: &Applied) -> Update {
        let indices: Vec<u32> = (applied.first_item..applied.end_item).collect();
        let mut inserts = self.runs_of(&indices);
        inserts.extend(applied.buffered_runs.iter().cloned());
        let mut deletes: Vec<DeleteRange> = applied
            .deleted
            .iter()
            .map(|&idx| {
                let id = self.id_of(idx);
                DeleteRange {
                    replica: id.replica,
                    start: id.seq,
                    len: 1,
                }
            })
            .chain(applied.buffered_deletes.iter().copied())
            .collect();
        normalize_deletes(&mut deletes);
        Update { inserts, deletes }
    }

    /// The whole document as one update.
    pub fn encode_state_as_update(&self) -> Update {
        self.encode_update_since(&StateVector::default())
    }

    /// Applies an update from any replica.
    ///
    /// Parts whose dependencies are missing are buffered and applied once the
    /// dependencies arrive; parts already applied are ignored, so applying is
    /// idempotent and commutative. The update is checked before anything
    /// changes: a run that references itself or reuses known ids with
    /// different content refuses the whole update.
    pub fn apply_update(&mut self, update: &Update) -> Result<Applied, ApplyError> {
        let mut seen: HashMap<Id, u64> = HashMap::new();
        for run in &update.inserts {
            if !run.is_valid() {
                return Err(ApplyError::InvalidRun(run.id));
            }
            if self.conflicts_with_integrated(run) {
                return Err(ApplyError::Conflict(run.id));
            }
            let fp = fingerprint(run);
            if *seen.entry(run.id).or_insert(fp) != fp {
                return Err(ApplyError::Conflict(run.id));
            }
        }
        let mut applied = Applied {
            first_item: self.items.len() as u32,
            ..Applied::default()
        };
        self.delete_log = Some(Vec::new());
        let mut work: Vec<(InsertRun, bool)> = update
            .inserts
            .iter()
            .rev()
            .map(|r| (r.clone(), true))
            .collect();
        self.drain(&mut work, &mut applied);
        for &range in &update.deletes {
            self.apply_delete(range, true, &mut applied);
        }
        applied.deleted = self.delete_log.take().unwrap_or_default();
        applied.end_item = self.items.len() as u32;
        Ok(applied)
    }

    /// Decodes and applies an update; see [`Doc::apply_update`].
    pub fn apply_update_bytes(&mut self, bytes: &[u8]) -> Result<Applied, ApplyError> {
        let update = Update::decode(bytes)?;
        self.apply_update(&update)
    }

    /// Brings this document up to date with `other`.
    pub fn merge(&mut self, other: &Doc) -> Result<Applied, ApplyError> {
        let update = other.encode_update_since(&self.state_vector());
        self.apply_update(&update)
    }

    /// All items in document order, tombstones included.
    pub fn items(&self) -> Vec<ItemInfo> {
        let mut out = Vec::with_capacity(self.items.len());
        for &c in &self.order {
            for &i in &self.chunks[c as usize].items {
                let item = &self.items[i as usize];
                out.push(ItemInfo {
                    id: self.id_of(i),
                    left: self.opt_id(item.left),
                    right: self.opt_id(item.right),
                    deleted: item.deleted,
                    unit: item.unit,
                });
            }
        }
        out
    }

    /// Verifies the internal bookkeeping; used by tests.
    #[doc(hidden)]
    pub fn check_invariants(&self) {
        let mut seen = 0usize;
        let mut visible = 0u32;
        for (ord, &c) in self.order.iter().enumerate() {
            let chunk = &self.chunks[c as usize];
            assert_eq!(chunk.ord as usize, ord, "chunk ordinal");
            assert!(
                !chunk.items.is_empty() && chunk.items.len() <= CHUNK_MAX,
                "chunk size"
            );
            let mut chunk_visible = 0;
            for &i in &chunk.items {
                let item = &self.items[i as usize];
                assert_eq!(item.chunk, c, "item chunk");
                if !item.deleted {
                    chunk_visible += 1;
                }
            }
            assert_eq!(chunk.visible, chunk_visible, "chunk visible count");
            visible += chunk_visible;
            seen += chunk.items.len();
        }
        assert_eq!(seen, self.items.len(), "every item is placed once");
        assert_eq!(visible, self.visible_len, "visible length");
        if let Some((ord, prefix)) = self.cursor {
            if ord < self.order.len() {
                let expected: u32 = self.order[..ord]
                    .iter()
                    .map(|&c| self.chunks[c as usize].visible)
                    .sum();
                assert_eq!(prefix, expected, "cursor prefix");
            }
        }
    }

    fn client_of(&mut self, replica: ReplicaId) -> u32 {
        if let Some(&a) = self.client_index.get(&replica) {
            return a;
        }
        let a = self.clients.len() as u32;
        self.clients.push(replica);
        self.client_index.insert(replica, a);
        self.by_client.push(Vec::new());
        a
    }

    fn next_seq(&self, client: u32) -> u32 {
        self.by_client[client as usize].len() as u32
    }

    fn find(&self, id: Id) -> Option<u32> {
        let a = *self.client_index.get(&id.replica)?;
        self.by_client[a as usize].get(id.seq as usize).copied()
    }

    fn id_of(&self, idx: u32) -> Id {
        let item = &self.items[idx as usize];
        Id::new(self.clients[item.client as usize], item.seq)
    }

    fn opt_id(&self, idx: u32) -> Option<Id> {
        (idx != NONE).then(|| self.id_of(idx))
    }

    fn push_item(&mut self, client: u32, left: u32, right: u32, unit: u16) -> u32 {
        let idx = u32::try_from(self.items.len()).expect("item count fits in u32");
        assert!(idx != NONE, "item count fits in u32");
        let seq = self.next_seq(client);
        self.items.push(Item {
            client,
            seq,
            left,
            right,
            chunk: NONE,
            unit,
            deleted: false,
        });
        self.by_client[client as usize].push(idx);
        idx
    }

    /// Moves `(ord, i)` past the end of short chunks; `ord == order.len()` is the end.
    fn normalize(&self, mut ord: usize, mut i: usize) -> (usize, usize) {
        while ord < self.order.len() && i >= self.chunks[self.order[ord] as usize].items.len() {
            ord += 1;
            i = 0;
        }
        (ord, i)
    }

    fn item_at(&self, ord: usize, i: usize) -> u32 {
        if ord < self.order.len() {
            self.chunks[self.order[ord] as usize].items[i]
        } else {
            NONE
        }
    }

    /// Position of an item in document order.
    fn place(&self, idx: u32) -> (usize, usize) {
        let chunk = &self.chunks[self.items[idx as usize].chunk as usize];
        let i = chunk
            .items
            .iter()
            .position(|&x| x == idx)
            .expect("item is in its chunk");
        (chunk.ord as usize, i)
    }

    fn order_key(&self, idx: u32) -> u64 {
        let (ord, i) = self.place(idx);
        ((ord as u64) << 32 | i as u64) + 1
    }

    fn left_key(&self, idx: u32) -> u64 {
        if idx == NONE { 0 } else { self.order_key(idx) }
    }

    fn right_key(&self, idx: u32) -> u64 {
        if idx == NONE {
            u64::MAX
        } else {
            self.order_key(idx)
        }
    }

    /// Chunk ordinal and offset of the `k`-th visible unit (`k < len`).
    fn locate(&mut self, k: u32) -> (usize, usize) {
        debug_assert!(k < self.visible_len);
        let (mut ord, mut prefix) = match self.cursor {
            Some((o, p)) if o < self.order.len() => (o, p),
            _ => (0, 0),
        };
        loop {
            if k < prefix {
                ord -= 1;
                prefix -= self.chunks[self.order[ord] as usize].visible;
                continue;
            }
            let visible = self.chunks[self.order[ord] as usize].visible;
            if k >= prefix + visible {
                prefix += visible;
                ord += 1;
                continue;
            }
            break;
        }
        self.cursor = Some((ord, prefix));
        let mut rest = k - prefix;
        let chunk = &self.chunks[self.order[ord] as usize];
        for (i, &idx) in chunk.items.iter().enumerate() {
            if !self.items[idx as usize].deleted {
                if rest == 0 {
                    return (ord, i);
                }
                rest -= 1;
            }
        }
        unreachable!("chunk visible count is consistent")
    }

    fn shift_cursor(&mut self, ord: usize, delta: i32) {
        if let Some((cursor_ord, prefix)) = &mut self.cursor {
            if *cursor_ord > ord {
                *prefix = prefix.wrapping_add_signed(delta);
            }
        }
    }

    /// Places a new visible item before position `(ord, i)` and returns where it
    /// ended up (a chunk split may move it).
    fn insert_at(&mut self, ord: usize, i: usize, idx: u32) -> (usize, usize) {
        if self.order.is_empty() {
            self.chunks.push(Chunk::default());
            self.order.push(self.chunks.len() as u32 - 1);
        }
        let (ord, i) = if ord >= self.order.len() {
            let last = self.order.len() - 1;
            (last, self.chunks[self.order[last] as usize].items.len())
        } else {
            (ord, i)
        };
        let cid = self.order[ord];
        self.items[idx as usize].chunk = cid;
        let chunk = &mut self.chunks[cid as usize];
        chunk.items.insert(i, idx);
        chunk.visible += 1;
        let full = chunk.items.len() > CHUNK_MAX;
        self.visible_len += 1;
        self.shift_cursor(ord, 1);
        if full {
            let half = self.split(ord);
            if i >= half {
                return (ord + 1, i - half);
            }
        }
        (ord, i)
    }

    /// Splits the chunk at `ord` in two and returns the size of the first half.
    fn split(&mut self, ord: usize) -> usize {
        let cid = self.order[ord] as usize;
        let half = self.chunks[cid].items.len() / 2;
        let tail = self.chunks[cid].items.split_off(half);
        let new_cid = self.chunks.len() as u32;
        let mut visible = 0;
        for &x in &tail {
            let item = &mut self.items[x as usize];
            item.chunk = new_cid;
            if !item.deleted {
                visible += 1;
            }
        }
        self.chunks[cid].visible -= visible;
        self.chunks.push(Chunk {
            items: tail,
            visible,
            ord: 0,
        });
        self.order.insert(ord + 1, new_cid);
        for o in ord + 1..self.order.len() {
            self.chunks[self.order[o] as usize].ord = o as u32;
        }
        if let Some((cursor_ord, _)) = &mut self.cursor {
            if *cursor_ord > ord {
                *cursor_ord += 1;
            }
        }
        half
    }

    fn mark_deleted(&mut self, idx: u32) {
        if let Some(log) = &mut self.delete_log {
            log.push(idx);
        }
        let item = &mut self.items[idx as usize];
        debug_assert!(!item.deleted);
        item.deleted = true;
        let chunk = &mut self.chunks[item.chunk as usize];
        chunk.visible -= 1;
        let ord = chunk.ord as usize;
        self.visible_len -= 1;
        self.shift_cursor(ord, -1);
    }

    /// Integrates one remote unit with the FugueMax rule (equivalent to the
    /// corrected Yjs integration): scan the items between the left and right
    /// origins and place the new item among concurrent siblings so that runs
    /// typed by different replicas never interleave.
    ///
    /// `left_at` is the known position of `left`, if any. Returns the new item
    /// and its position.
    fn integrate(
        &mut self,
        client: u32,
        left: u32,
        left_at: Option<(usize, usize)>,
        right: u32,
        unit: u16,
    ) -> (u32, (usize, usize)) {
        let idx = self.push_item(client, left, right, unit);
        let replica = self.clients[client as usize];
        let (mut ord, mut i) = if left == NONE {
            (0, 0)
        } else {
            let (o, j) = left_at.unwrap_or_else(|| self.place(left));
            (o, j + 1)
        };
        let mut dest = (ord, i);
        let mut scanning = false;
        let mut left_key = None;
        let mut right_key = None;
        loop {
            (ord, i) = self.normalize(ord, i);
            if !scanning {
                dest = (ord, i);
            }
            if ord >= self.order.len() {
                break;
            }
            let other = self.chunks[self.order[ord] as usize].items[i];
            if other == right {
                break;
            }
            let o = &self.items[other as usize];
            let (o_left, o_right, o_client) = (o.left, o.right, o.client);
            if o_left != left {
                let lk = *left_key.get_or_insert_with(|| self.left_key(left));
                if self.left_key(o_left) < lk {
                    break;
                }
                // The sibling hangs off an item inside the range: skip it.
            } else if o_right == right {
                if replica < self.clients[o_client as usize] {
                    break;
                }
                scanning = false;
            } else {
                let rk = *right_key.get_or_insert_with(|| self.right_key(right));
                scanning = self.right_key(o_right) < rk;
            }
            i += 1;
        }
        let at = self.insert_at(dest.0, dest.1, idx);
        (idx, at)
    }

    fn exists(&self, id: Id) -> bool {
        self.find(id).is_some()
    }

    fn next_seq_of(&self, replica: ReplicaId) -> u32 {
        self.client_index
            .get(&replica)
            .map_or(0, |&c| self.next_seq(c))
    }

    /// True when the run overlaps integrated items whose content or origins differ.
    fn conflicts_with_integrated(&self, run: &InsertRun) -> bool {
        let Some(&client) = self.client_index.get(&run.id.replica) else {
            return false;
        };
        let next = self.next_seq(client);
        if run.id.seq >= next {
            return false;
        }
        let overlap = ((next - run.id.seq) as usize).min(run.content.len());
        let right = run.right;
        (0..overlap).any(|k| {
            let seq = run.id.seq + k as u32;
            let idx = self.by_client[client as usize][seq as usize];
            let item = &self.items[idx as usize];
            let left = if k == 0 {
                run.left
            } else {
                Some(Id::new(run.id.replica, seq - 1))
            };
            item.unit != run.content[k]
                || self.opt_id(item.left) != left
                || self.opt_id(item.right) != right
        })
    }

    /// The first item the run still needs, or `None` when it can be applied.
    fn first_missing(&self, run: &InsertRun) -> Option<Id> {
        let next = self.next_seq_of(run.id.replica);
        if run.id.seq > next {
            return Some(Id::new(run.id.replica, run.id.seq - 1));
        }
        if run.id.seq == next {
            if let Some(left) = run.left.filter(|&l| !self.exists(l)) {
                return Some(left);
            }
        }
        run.right.filter(|&r| !self.exists(r))
    }

    /// Integrates runs from `work` (a stack), buffering the ones that must wait
    /// and waking buffered runs whose dependency just arrived.
    fn drain(&mut self, work: &mut Vec<(InsertRun, bool)>, applied: &mut Applied) {
        while let Some((run, fresh)) = work.pop() {
            if self.conflicts_with_integrated(&run) {
                applied.conflicts += 1;
                continue;
            }
            let end = run.id.seq + run.content.len() as u32;
            if end <= self.next_seq_of(run.id.replica) {
                continue;
            }
            if let Some(dep) = self.first_missing(&run) {
                match self.pending.park(dep, run.clone()) {
                    Buffered::New if fresh => applied.buffered_runs.push(run),
                    Buffered::Full => applied.dropped += 1,
                    _ => {}
                }
                continue;
            }
            if self.integrate_run(&run) {
                let replica = run.id.replica;
                let next = self.next_seq_of(replica);
                for ready in self.pending.take_ready(replica, next) {
                    work.push((ready, false));
                }
                for range in self.pending.take_deletes(replica, next) {
                    self.apply_delete(range, false, applied);
                }
            }
        }
    }

    /// Integrates the part of a run that is not present yet. Its dependencies
    /// must be present. Returns whether anything was added.
    fn integrate_run(&mut self, run: &InsertRun) -> bool {
        let client = self.client_of(run.id.replica);
        let next = self.next_seq(client);
        let end = run.id.seq + run.content.len() as u32;
        if end <= next {
            return false;
        }
        let skip = (next - run.id.seq) as usize;
        let mut left = if skip > 0 {
            self.by_client[client as usize][next as usize - 1]
        } else {
            run.left
                .map_or(NONE, |id| self.find(id).expect("left origin is present"))
        };
        let right = run
            .right
            .map_or(NONE, |id| self.find(id).expect("right origin is present"));
        let mut left_at = None;
        for &unit in &run.content[skip..] {
            let (idx, at) = self.integrate(client, left, left_at, right, unit);
            left = idx;
            left_at = Some(at);
        }
        true
    }

    /// Deletes what is present of a range and buffers the rest.
    fn apply_delete(&mut self, range: DeleteRange, fresh: bool, applied: &mut Applied) {
        let next = self.next_seq_of(range.replica);
        let end = range.end();
        if range.start < next {
            let client = self.client_index[&range.replica];
            for seq in range.start..end.min(next) {
                let idx = self.by_client[client as usize][seq as usize];
                if !self.items[idx as usize].deleted {
                    self.mark_deleted(idx);
                }
            }
        }
        if end > next {
            let start = range.start.max(next);
            let rest = DeleteRange {
                replica: range.replica,
                start,
                len: end - start,
            };
            match self.pending.add_delete(rest) {
                Buffered::New if fresh => applied.buffered_deletes.push(rest),
                Buffered::Full => applied.dropped += 1,
                _ => {}
            }
        }
    }

    fn delete_set(&self) -> Vec<DeleteRange> {
        let mut out = Vec::new();
        for (a, items) in self.by_client.iter().enumerate() {
            let replica = self.clients[a];
            let mut open: Option<DeleteRange> = None;
            for (seq, &idx) in items.iter().enumerate() {
                if self.items[idx as usize].deleted {
                    match &mut open {
                        Some(r) => r.len += 1,
                        None => {
                            open = Some(DeleteRange {
                                replica,
                                start: seq as u32,
                                len: 1,
                            })
                        }
                    }
                } else if let Some(r) = open.take() {
                    out.push(r);
                }
            }
            out.extend(open);
        }
        normalize_deletes(&mut out);
        out
    }
}

fn ranges_from_ids(ids: Vec<Id>) -> Vec<DeleteRange> {
    let mut ranges: Vec<DeleteRange> = ids
        .into_iter()
        .map(|id| DeleteRange {
            replica: id.replica,
            start: id.seq,
            len: 1,
        })
        .collect();
    normalize_deletes(&mut ranges);
    ranges
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sync(a: &mut Doc, b: &mut Doc) {
        let ua = a.encode_update_since(&b.state_vector());
        let ub = b.encode_update_since(&a.state_vector());
        b.apply_update(&ua).unwrap();
        a.apply_update(&ub).unwrap();
    }

    #[test]
    fn local_edits_behave_like_a_string() {
        let mut d = Doc::new(1);
        d.insert(0, "hello");
        d.insert(5, " world");
        d.insert(0, ">> ");
        d.delete(3, 6);
        d.insert(3, "big");
        assert_eq!(d.text(), ">> bigworld");
        d.check_invariants();
    }

    #[test]
    fn positions_are_utf16_code_units() {
        let mut d = Doc::new(1);
        d.insert(0, "a👋b");
        assert_eq!(d.len(), 4);
        d.insert(3, "!");
        assert_eq!(d.text(), "a👋!b");
        d.delete(1, 2);
        assert_eq!(d.text(), "a!b");
    }

    #[test]
    fn concurrent_forward_runs_do_not_interleave() {
        let mut a = Doc::new(1);
        let mut b = Doc::new(2);
        for (i, c) in "abc".chars().enumerate() {
            a.insert(i, &c.to_string());
        }
        for (i, c) in "xyz".chars().enumerate() {
            b.insert(i, &c.to_string());
        }
        sync(&mut a, &mut b);
        assert_eq!(a.text(), b.text());
        assert_eq!(a.text(), "abcxyz");
    }

    #[test]
    fn concurrent_backward_runs_do_not_interleave() {
        let mut a = Doc::new(1);
        let mut b = Doc::new(2);
        a.insert(0, "_");
        sync(&mut a, &mut b);
        for c in "cba".chars() {
            a.insert(1, &c.to_string());
        }
        for c in "zyx".chars() {
            b.insert(1, &c.to_string());
        }
        sync(&mut a, &mut b);
        assert_eq!(a.text(), b.text());
        let t = a.text();
        assert!(t == "_abcxyz" || t == "_xyzabc", "interleaved: {t}");
    }

    #[test]
    fn large_documents_split_chunks_and_stay_consistent() {
        let mut d = Doc::new(1);
        let mut model = String::new();
        for i in 0..5000usize {
            let pos = (i * 7919) % (model.len() + 1);
            d.insert(pos, "x");
            model.insert(pos, 'x');
            if i % 3 == 0 {
                let pos = (i * 104_729) % model.len();
                d.delete(pos, 1);
                model.remove(pos);
            }
        }
        assert_eq!(d.text(), model);
        d.check_invariants();
        let mut copy = Doc::new(2);
        copy.apply_update_bytes(&d.encode_state_as_update().encode())
            .unwrap();
        assert_eq!(copy.text(), model);
        copy.check_invariants();
    }
}
