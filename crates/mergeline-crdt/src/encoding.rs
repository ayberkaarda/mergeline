//! Binary format for updates and state vectors.
//!
//! All integers are unsigned LEB128 varints. Replica ids are written once in a
//! table at the start of an update and referenced by index afterwards.
//!
//! ```text
//! update       = 0x01 replicas runs deletes
//! replicas     = count replica-id*
//! runs         = count run*
//! run          = replica-index seq flags [left] [right] content
//! flags        = bit 0: has left origin, bit 1: has right origin,
//!                bit 2: left origin is the previous counter of the same replica,
//!                bit 3: content is raw UTF-16 instead of UTF-8
//! left, right  = replica-index seq
//! content      = byte-length utf8-bytes | unit-count unit*
//! deletes      = count (replica-index range-count (gap len)*)*
//! state-vector = 0x02 count (replica-id count)*
//! ```

use std::collections::BTreeMap;
use std::fmt;

use crate::update::{DeleteRange, InsertRun, StateVector, Update, normalize_deletes};
use crate::{Id, ReplicaId};

const TAG_UPDATE: u8 = 0x01;
const TAG_STATE_VECTOR: u8 = 0x02;

const FLAG_LEFT: u8 = 1;
const FLAG_RIGHT: u8 = 2;
const FLAG_LEFT_IS_PREV: u8 = 4;
const FLAG_RAW_UTF16: u8 = 8;
const KNOWN_FLAGS: u8 = FLAG_LEFT | FLAG_RIGHT | FLAG_LEFT_IS_PREV | FLAG_RAW_UTF16;

/// Maximum number of replicas in one message. The decoder limits keep a hostile
/// message from requesting allocations that abort the process (on wasm32 the
/// whole address space is 4 GiB).
pub const MAX_REPLICAS: usize = 1 << 16;
/// Maximum number of insert runs in one update.
pub const MAX_RUNS: usize = 1 << 21;
/// Maximum number of UTF-16 code units in one update.
pub const MAX_UNITS: usize = 1 << 26;
/// Maximum number of delete ranges in one update.
pub const MAX_DELETE_RANGES: usize = 1 << 22;
/// Capacity reserved up front for any list; larger lists grow as they are read.
const PREALLOC: usize = 1024;

fn push<T>(list: &mut Vec<T>, value: T) -> Result<(), DecodeError> {
    list.try_reserve(1).map_err(|_| DecodeError::TooLarge)?;
    list.push(value);
    Ok(())
}

fn reserve_units(n: usize) -> Result<Vec<u16>, DecodeError> {
    let mut units = Vec::new();
    units
        .try_reserve_exact(n)
        .map_err(|_| DecodeError::TooLarge)?;
    Ok(units)
}

/// Why a byte sequence could not be decoded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DecodeError {
    /// The input ended in the middle of a value.
    UnexpectedEnd,
    /// The first byte does not name the expected kind of message.
    BadTag(u8),
    /// A varint is longer than its type allows.
    VarintOverflow,
    /// A replica index points outside the replica table.
    BadReplicaIndex(u32),
    /// A run or range would overflow the 32-bit counter space.
    CounterOverflow,
    /// A run has no content or unknown flags.
    MalformedRun,
    /// UTF-8 content is not valid.
    InvalidUtf8,
    /// Bytes remain after the message.
    TrailingBytes,
    /// The message declares more entries than the decoder accepts.
    TooLarge,
}

impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnexpectedEnd => write!(f, "unexpected end of input"),
            Self::BadTag(tag) => write!(f, "unexpected message tag {tag:#04x}"),
            Self::VarintOverflow => write!(f, "varint overflows its type"),
            Self::BadReplicaIndex(i) => write!(f, "replica index {i} is out of range"),
            Self::CounterOverflow => write!(f, "counter range overflows"),
            Self::MalformedRun => write!(f, "malformed insert run"),
            Self::InvalidUtf8 => write!(f, "content is not valid UTF-8"),
            Self::TrailingBytes => write!(f, "trailing bytes after message"),
            Self::TooLarge => write!(f, "message exceeds the decoder limits"),
        }
    }
}

impl std::error::Error for DecodeError {}

struct Writer {
    buf: Vec<u8>,
}

impl Writer {
    fn new() -> Self {
        Self { buf: Vec::new() }
    }

    fn u8(&mut self, v: u8) {
        self.buf.push(v);
    }

    fn varint(&mut self, mut v: u32) {
        while v >= 0x80 {
            self.buf.push((v as u8) | 0x80);
            v >>= 7;
        }
        self.buf.push(v as u8);
    }

    fn len(&mut self, v: usize) {
        self.varint(u32::try_from(v).expect("length fits in u32"));
    }
}

struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.bytes.len() - self.pos
    }

    fn u8(&mut self) -> Result<u8, DecodeError> {
        let b = *self.bytes.get(self.pos).ok_or(DecodeError::UnexpectedEnd)?;
        self.pos += 1;
        Ok(b)
    }

    fn varint(&mut self) -> Result<u32, DecodeError> {
        let mut out: u32 = 0;
        for shift in (0..35).step_by(7) {
            let b = self.u8()?;
            let part = u32::from(b & 0x7f);
            if shift == 28 && part > 0x0f {
                return Err(DecodeError::VarintOverflow);
            }
            out |= part << shift;
            if b & 0x80 == 0 {
                return Ok(out);
            }
        }
        Err(DecodeError::VarintOverflow)
    }

    /// Reads a count of entries that each take at least `min_bytes` bytes, so a
    /// hostile count cannot make the decoder allocate more than the input size.
    fn count(&mut self, min_bytes: usize) -> Result<usize, DecodeError> {
        let n = self.varint()? as usize;
        if n.saturating_mul(min_bytes) > self.remaining() {
            return Err(DecodeError::UnexpectedEnd);
        }
        Ok(n)
    }

    fn bytes(&mut self, n: usize) -> Result<&'a [u8], DecodeError> {
        if n > self.remaining() {
            return Err(DecodeError::UnexpectedEnd);
        }
        let out = &self.bytes[self.pos..self.pos + n];
        self.pos += n;
        Ok(out)
    }

    fn finish(&self) -> Result<(), DecodeError> {
        if self.remaining() == 0 {
            Ok(())
        } else {
            Err(DecodeError::TrailingBytes)
        }
    }
}

/// Maps replica ids to indices in the order they are first seen.
struct ReplicaTable {
    ids: Vec<ReplicaId>,
    index: BTreeMap<ReplicaId, u32>,
}

impl ReplicaTable {
    fn new() -> Self {
        Self {
            ids: Vec::new(),
            index: BTreeMap::new(),
        }
    }

    fn add(&mut self, r: ReplicaId) {
        if !self.index.contains_key(&r) {
            let i = u32::try_from(self.ids.len()).expect("replica count fits in u32");
            self.index.insert(r, i);
            self.ids.push(r);
        }
    }

    fn get(&self, r: ReplicaId) -> u32 {
        self.index[&r]
    }
}

pub(crate) fn encode_update(update: &Update) -> Vec<u8> {
    let mut table = ReplicaTable::new();
    for run in &update.inserts {
        table.add(run.id.replica);
        if let Some(l) = run.left {
            table.add(l.replica);
        }
        if let Some(r) = run.right {
            table.add(r.replica);
        }
    }
    let mut deletes = update.deletes.clone();
    normalize_deletes(&mut deletes);
    for d in &deletes {
        table.add(d.replica);
    }

    let mut w = Writer::new();
    w.u8(TAG_UPDATE);
    w.len(table.ids.len());
    for &r in &table.ids {
        w.varint(r);
    }

    let runs: Vec<&InsertRun> = update
        .inserts
        .iter()
        .filter(|r| !r.content.is_empty())
        .collect();
    w.len(runs.len());
    for run in runs {
        let utf8 = String::from_utf16(&run.content).ok();
        let left_is_prev =
            run.id.seq > 0 && run.left == Some(Id::new(run.id.replica, run.id.seq - 1));
        let mut flags = 0;
        if run.left.is_some() {
            flags |= FLAG_LEFT;
        }
        if run.right.is_some() {
            flags |= FLAG_RIGHT;
        }
        if left_is_prev {
            flags |= FLAG_LEFT_IS_PREV;
        }
        if utf8.is_none() {
            flags |= FLAG_RAW_UTF16;
        }
        w.varint(table.get(run.id.replica));
        w.varint(run.id.seq);
        w.u8(flags);
        if let Some(l) = run.left.filter(|_| !left_is_prev) {
            w.varint(table.get(l.replica));
            w.varint(l.seq);
        }
        if let Some(r) = run.right {
            w.varint(table.get(r.replica));
            w.varint(r.seq);
        }
        match utf8 {
            Some(s) => {
                w.len(s.len());
                w.buf.extend_from_slice(s.as_bytes());
            }
            None => {
                w.len(run.content.len());
                for &u in &run.content {
                    w.varint(u32::from(u));
                }
            }
        }
    }

    let mut groups: Vec<(ReplicaId, Vec<DeleteRange>)> = Vec::new();
    for d in deletes {
        match groups.last_mut() {
            Some((r, list)) if *r == d.replica => list.push(d),
            _ => groups.push((d.replica, vec![d])),
        }
    }
    w.len(groups.len());
    for (replica, ranges) in groups {
        w.varint(table.get(replica));
        w.len(ranges.len());
        let mut prev_end = 0;
        for d in ranges {
            w.varint(d.start - prev_end);
            w.varint(d.len);
            prev_end = d.end();
        }
    }
    w.buf
}

pub(crate) fn decode_update(bytes: &[u8]) -> Result<Update, DecodeError> {
    let mut r = Reader::new(bytes);
    let tag = r.u8()?;
    if tag != TAG_UPDATE {
        return Err(DecodeError::BadTag(tag));
    }
    let n_replicas = r.count(1)?;
    if n_replicas > MAX_REPLICAS {
        return Err(DecodeError::TooLarge);
    }
    let mut replicas = Vec::with_capacity(n_replicas.min(PREALLOC));
    for _ in 0..n_replicas {
        push(&mut replicas, r.varint()?)?;
    }
    let replica = |i: u32| -> Result<ReplicaId, DecodeError> {
        replicas
            .get(i as usize)
            .copied()
            .ok_or(DecodeError::BadReplicaIndex(i))
    };

    let n_runs = r.count(4)?;
    if n_runs > MAX_RUNS {
        return Err(DecodeError::TooLarge);
    }
    let mut inserts = Vec::with_capacity(n_runs.min(PREALLOC));
    let mut units_total: usize = 0;
    for _ in 0..n_runs {
        let id = Id::new(replica(r.varint()?)?, r.varint()?);
        let flags = r.u8()?;
        if flags & !KNOWN_FLAGS != 0 {
            return Err(DecodeError::MalformedRun);
        }
        let left = if flags & FLAG_LEFT == 0 {
            if flags & FLAG_LEFT_IS_PREV != 0 {
                return Err(DecodeError::MalformedRun);
            }
            None
        } else if flags & FLAG_LEFT_IS_PREV != 0 {
            let seq = id.seq.checked_sub(1).ok_or(DecodeError::MalformedRun)?;
            Some(Id::new(id.replica, seq))
        } else {
            Some(Id::new(replica(r.varint()?)?, r.varint()?))
        };
        let right = if flags & FLAG_RIGHT == 0 {
            None
        } else {
            Some(Id::new(replica(r.varint()?)?, r.varint()?))
        };
        let n = r.count(1)?;
        if units_total.saturating_add(n) > MAX_UNITS {
            return Err(DecodeError::TooLarge);
        }
        let content: Vec<u16> = if flags & FLAG_RAW_UTF16 == 0 {
            let text = std::str::from_utf8(r.bytes(n)?).map_err(|_| DecodeError::InvalidUtf8)?;
            let mut units = reserve_units(n)?;
            units.extend(text.encode_utf16());
            units
        } else {
            let mut units = reserve_units(n)?;
            for _ in 0..n {
                let u = r.varint()?;
                units.push(u16::try_from(u).map_err(|_| DecodeError::VarintOverflow)?);
            }
            units
        };
        units_total += content.len();
        if content.is_empty() {
            return Err(DecodeError::MalformedRun);
        }
        let len = u32::try_from(content.len()).map_err(|_| DecodeError::CounterOverflow)?;
        id.seq
            .checked_add(len)
            .ok_or(DecodeError::CounterOverflow)?;
        let run = InsertRun {
            id,
            left,
            right,
            content,
        };
        if !run.is_valid() {
            return Err(DecodeError::MalformedRun);
        }
        push(&mut inserts, run)?;
    }

    let n_groups = r.count(2)?;
    let mut deletes = Vec::new();
    for _ in 0..n_groups {
        let rep = replica(r.varint()?)?;
        let n_ranges = r.count(2)?;
        let mut prev_end: u32 = 0;
        for _ in 0..n_ranges {
            let start = prev_end
                .checked_add(r.varint()?)
                .ok_or(DecodeError::CounterOverflow)?;
            let len = r.varint()?;
            prev_end = start.checked_add(len).ok_or(DecodeError::CounterOverflow)?;
            if deletes.len() >= MAX_DELETE_RANGES {
                return Err(DecodeError::TooLarge);
            }
            push(
                &mut deletes,
                DeleteRange {
                    replica: rep,
                    start,
                    len,
                },
            )?;
        }
    }
    r.finish()?;
    normalize_deletes(&mut deletes);
    Ok(Update { inserts, deletes })
}

pub(crate) fn encode_state_vector(sv: &StateVector) -> Vec<u8> {
    let mut w = Writer::new();
    w.u8(TAG_STATE_VECTOR);
    let entries: Vec<_> = sv.0.iter().filter(|(_, n)| **n > 0).collect();
    w.len(entries.len());
    for (&replica, &n) in entries {
        w.varint(replica);
        w.varint(n);
    }
    w.buf
}

pub(crate) fn decode_state_vector(bytes: &[u8]) -> Result<StateVector, DecodeError> {
    if bytes.is_empty() {
        return Ok(StateVector::default());
    }
    let mut r = Reader::new(bytes);
    let tag = r.u8()?;
    if tag != TAG_STATE_VECTOR {
        return Err(DecodeError::BadTag(tag));
    }
    let n = r.count(2)?;
    let mut map = BTreeMap::new();
    for _ in 0..n {
        let replica = r.varint()?;
        let count = r.varint()?;
        if map.len() >= MAX_REPLICAS {
            return Err(DecodeError::TooLarge);
        }
        map.insert(replica, count);
    }
    r.finish()?;
    Ok(StateVector(map))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn varints_round_trip_at_the_edges() {
        for v in [0, 1, 127, 128, 16_383, 16_384, u32::MAX - 1, u32::MAX] {
            let mut w = Writer::new();
            w.varint(v);
            let mut r = Reader::new(&w.buf);
            assert_eq!(r.varint().unwrap(), v);
            r.finish().unwrap();
        }
    }

    #[test]
    fn oversized_varint_is_rejected() {
        let mut r = Reader::new(&[0xff, 0xff, 0xff, 0xff, 0x7f]);
        assert_eq!(r.varint(), Err(DecodeError::VarintOverflow));
    }

    #[test]
    fn update_round_trips_with_utf16_and_raw_content() {
        let update = Update {
            inserts: vec![
                InsertRun {
                    id: Id::new(7, 0),
                    left: None,
                    right: None,
                    content: "héllo 👋".encode_utf16().collect(),
                },
                InsertRun {
                    id: Id::new(9, 3),
                    left: Some(Id::new(9, 2)),
                    right: Some(Id::new(7, 1)),
                    content: vec![0xd800, b'x'.into()],
                },
            ],
            deletes: vec![
                DeleteRange {
                    replica: 7,
                    start: 2,
                    len: 3,
                },
                DeleteRange {
                    replica: 7,
                    start: 9,
                    len: 1,
                },
                DeleteRange {
                    replica: 9,
                    start: 0,
                    len: 1,
                },
            ],
        };
        let bytes = update.encode();
        assert_eq!(Update::decode(&bytes).unwrap(), update);
    }

    #[test]
    fn hostile_counts_do_not_allocate() {
        let bytes = [TAG_UPDATE, 0xff, 0xff, 0xff, 0xff, 0x0f];
        assert_eq!(Update::decode(&bytes), Err(DecodeError::UnexpectedEnd));
    }

    #[test]
    fn declared_counts_beyond_the_limits_are_rejected() {
        // Enough padding that the byte-length check passes; the run limit must catch it.
        let mut bytes = vec![TAG_UPDATE, 0];
        let mut w = Writer::new();
        w.len(MAX_RUNS + 1);
        bytes.extend_from_slice(&w.buf);
        bytes.resize(bytes.len() + 4 * (MAX_RUNS + 1), 0);
        assert_eq!(Update::decode(&bytes), Err(DecodeError::TooLarge));
    }

    #[test]
    fn self_referencing_runs_are_rejected() {
        let update = Update {
            inserts: vec![InsertRun {
                id: Id::new(1, 4),
                left: None,
                right: Some(Id::new(1, 4)),
                content: vec![u16::from(b'x')],
            }],
            deletes: Vec::new(),
        };
        assert_eq!(
            Update::decode(&update.encode()),
            Err(DecodeError::MalformedRun)
        );
    }

    #[test]
    fn empty_and_trailing_input_is_handled() {
        assert_eq!(Update::decode(&[]), Err(DecodeError::UnexpectedEnd));
        assert_eq!(StateVector::decode(&[]).unwrap(), StateVector::default());
        let mut bytes = Update::default().encode();
        bytes.push(0);
        assert_eq!(Update::decode(&bytes), Err(DecodeError::TrailingBytes));
    }

    #[test]
    fn state_vector_round_trips() {
        let mut sv = StateVector::default();
        sv.0.insert(1, 10);
        sv.0.insert(u32::MAX, 3);
        assert_eq!(StateVector::decode(&sv.encode()).unwrap(), sv);
    }
}
