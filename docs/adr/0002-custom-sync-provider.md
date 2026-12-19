# ADR 0002: Write a custom sync provider and protocol

- Status: accepted
- Date: 2026-12-19

## Context

Yjs ships `y-websocket`, a ready-made provider and server. Mergeline needs more than it offers:

- an outbound queue that survives reloads, with acknowledgements, so the UI can say when an edit is
  stored on the relay and not just sent;
- a relay that persists every update in an append-only log (SQLite or Postgres) with sequence
  numbers, compaction into snapshots and paginated catch-up;
- room tokens and an origin allow-list;
- messages larger than the relay's 1 MiB frame limit after long offline sessions;
- a transport that the lab page can replace with a simulated network (cut, latency, jitter, loss)
  and that a test can drive deterministically;
- a protocol small enough to explain on one page, because showing how sync works is a goal of the
  project.

## Decision

Implement the protocol and both ends in `packages/sync`:

- `protocol.ts`: a versioned binary format (version byte, type byte, lib0 varints) with seven
  messages: Hello, Diff, Update, Ack, Awareness, Error, Chunk. See `docs/protocol.md`.
- `provider.ts`: `SyncProvider`, which runs the state-vector handshake, the persisted outbound queue
  with acknowledgements, reconnects with exponential backoff and full jitter, and syncs awareness.
- `server.ts`: `RoomHost`, the relay side, independent of network and database: rooms per document,
  hydration from snapshot plus log, persist-then-broadcast, compaction on eviction.
- `transport.ts` and `memory-transport.ts`: a three-method transport interface with a WebSocket
  implementation and an in-memory `SimulatedLink`.

`apps/relay` wires `RoomHost` to `ws`, the SQL storage and the token check. Awareness messages reuse
the y-protocols awareness encoding, which is well specified and not worth reinventing.

## Consequences

- The same room host runs in the relay and in the browser lab, so the lab exercises the real
  protocol rather than a mock.
- Ack-based queues give a precise "saved on the relay" state and let clients resend after any
  failure; the relay makes resends cheap by not logging updates that change nothing.
- We own the edge cases y-websocket already handles (awareness clocks after reconnect, half-open
  connections, lost frames). Integration tests cover each of them over real WebSockets against
  SQLite and Postgres, plus a lossy-link convergence test.
- The protocol is versioned from the first byte, so an incompatible change can be detected and
  refused (`UnsupportedVersion`) instead of corrupting documents.
