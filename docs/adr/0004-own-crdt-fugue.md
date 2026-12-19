# 0004 — Own sequence CRDT: Fugue in Rust, compiled to WebAssembly

- Status: accepted
- Scope: `crates/mergeline-crdt`, `crates/mergeline-crdt-wasm`, `packages/crdt-wasm`

## Context

The editor runs on Yjs. Optional module M1 adds an own text CRDT that can sit behind the same
document interface and be benchmarked against Yjs. It has to converge under any delivery order,
survive duplicated and out-of-order updates, sync with state vectors like the Yjs provider does,
and expose its internals (origins, tombstones) to the inspector.

Two sequence CRDT families were considered:

- **RGA**: each insert references only its left neighbour; concurrent inserts at the same place
  are ordered by timestamp. Simple, but two users typing at the same place can have their text
  interleaved character by character when one of them types backwards (or after a reconnect).
- **Fugue** (Weidner and Kleppmann, "The Art of the Fugue", 2023): each insert references both
  its left and right neighbours. Its FugueMax variant is _maximally non-interleaving_: runs typed
  concurrently at the same place never interleave, whether typed forwards or backwards. FugueMax
  is equivalent to the corrected Yjs integration rule, so it can be implemented as a scan between
  the two origins, which is fast in the common case where nothing concurrent sits there.

## Decision

Implement FugueMax in Rust and ship it to the browser through `wasm-bindgen`.

- **Items**: one item per UTF-16 code unit, so positions match JavaScript string indices and the
  editor's offsets without conversion. An item stores its id, its left and right origins, a
  tombstone flag and the code unit.
- **Ids**: `(replica, counter)`, where the counter is a per-replica sequence starting at 0. The
  counters are kept dense rather than Lamport timestamps: dense counters make "everything up to
  n" a complete description of a replica's inserts, which is what a state vector needs, and the
  integration rule orders concurrent siblings by position and replica id, so it never needs a
  global clock.
- **Causal delivery**: an insert run is applied only when its replica's previous counter and
  both origins are present; a delete waits for its target. Waiting parts are buffered and retried
  after every applied update. Parts already applied are skipped, which makes applying an update
  idempotent; the integration rule makes it commutative.
- **Sync**: the state vector maps each replica to its count of known items. An update for a
  state vector carries the missing inserts in this replica's integration order (always causal, so
  a receiver never has to buffer them) and the full delete set, as Yjs does.
- **Encoding**: LEB128 varints, a replica table so ids are written as small indices, runs of
  consecutive inserts as one entry with UTF-8 content, and delete sets as gap/length ranges. The
  decoder bounds every count by the remaining input and rejects malformed data without
  panicking.
- **Order storage**: the document order is a list of chunks of at most 512 item indices, each
  with its visible length, plus a cursor that remembers the last chunk visited. Finding an offset
  walks chunks, inserting moves at most one chunk, and typing near the last edit is constant
  time.
- **Packaging**: the WebAssembly module is built in CI and by `pnpm test` when the toolchain is
  present; it is not committed. The CI Rust job runs `cargo fmt`, `clippy`, the property tests
  and the WebAssembly tests with the build required.

## Consequences

- Convergence is checked by property tests: up to five replicas make random inserts and deletes
  while updates are delivered in random order with duplicates, then must hold identical item
  lists. A mutation of the integration rule makes these tests fail, so they exercise the rule
  rather than only the plumbing.
- The benchmark (`docs/benchmarks.md`) shows about an order of magnitude more throughput than
  Yjs, but more memory on long documents because items are per code unit rather than per run.
  Run-length items, and dropping the content of deleted runs from encoded state, are the next
  optimisations.
- Replica ids must be unique per document. The wrapper picks random 32-bit ids, the same
  approach Yjs uses.
- The CRDT covers plain text only. Rich text marks, undo and garbage collection of tombstones
  are out of scope for this module.
