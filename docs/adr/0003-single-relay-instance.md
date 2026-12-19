# ADR 0003: One relay instance per database

- Status: accepted
- Date: 2026-12-19

## Context

The relay keeps one in-memory Yjs document per active room, built from the snapshot and the update
log. Compaction writes a snapshot of that in-memory document and prunes the log up to the last
sequence number the room applied. This is only correct if the room has seen every update stored
for the document: a second relay instance sharing the same Postgres database could append updates
the first never applied, and the first would then prune them while its snapshot lacks them.

Options considered:

1. **Per-room ownership** across instances (advisory lock per document, routing clients of a room
   to its owner, handing rooms over on failure).
2. **Compacting from the database** instead of from memory (rebuild the document from snapshot and
   log inside the compaction transaction).
3. **One relay per database**, enforced.

## Decision

Run exactly one relay per database, and enforce it. On Postgres the relay takes a session-level
advisory lock (`pg_try_advisory_lock`) on a dedicated connection at startup and holds it until it
shuts down; a second instance fails to start with "another relay instance is already using this
database". SQLite is a local file used by a single process by design.

## Consequences

- Compaction from memory stays simple and correct.
- Horizontal scaling of the relay is out of scope. A single Node process handles many rooms; the
  limits in `docs/protocol.md` bound its memory. Scaling out later means option 1 (route each room
  to one owner) together with option 2 for compaction.
- A restarted relay (Compose `restart: on-failure`) takes the lock again once the previous process
  is gone, because Postgres releases session locks when the connection closes.
