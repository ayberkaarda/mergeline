# ADR 0001: Use a CRDT, not operational transformation

- Status: accepted
- Date: 2026-12-19

## Context

Mergeline is local-first: every client edits its own copy of a document, possibly offline for a
long time, and the copies must end up identical once they exchange changes. Two families of
techniques make concurrent text editing converge:

- **Operational transformation (OT)**: clients send operations such as "insert `x` at 4"; a central
  server orders them and transforms each one against the operations it missed. Google Docs works
  this way.
- **Conflict-free replicated data types (CRDTs)**: every character gets a unique, stable id and is
  inserted relative to its neighbours' ids. Merging is commutative, associative and idempotent, so
  any replica can apply any set of updates in any order and reach the same state.

## Decision

Use a sequence CRDT, Yjs (YATA), for the document model.

## Reasons

- **Offline first.** OT needs a server to decide the order of operations. A client that edits
  offline for hours has to transform its whole history against the server's when it returns, and
  correctness depends on the server being reachable. A CRDT merges whatever arrives, whenever it
  arrives, including peer to peer.
- **A simple relay.** With a CRDT the relay only stores and forwards updates; it never rewrites
  them. The handshake reduces to comparing state vectors (`docs/protocol.md`).
- **Testable convergence.** Commutativity makes "random operations, random partitions, any delivery
  order, identical result" a property test.
- **Maturity.** Yjs is widely deployed, has bindings for ProseMirror/TipTap, compact binary
  encoding and garbage collection of deleted content.

## Costs

- Metadata overhead: deleted items remain as tombstones (Yjs compresses runs and garbage-collects
  their content) and every item carries an id and origins.
- Intent is preserved per character, not per word. Two people typing into the same spot interleave
  deterministically by client id, which can be surprising; the inspector (P4) makes this visible.
- The server cannot validate edits semantically; it only checks that updates decode.

## Alternatives

- **OT with a central server**: kept as a comparison (optional module M6) to show the difference
  under the same lab scenarios. Results: [OT vs CRDT](../ot-vs-crdt.md).
- **Own CRDT**: a Rust/WASM sequence CRDT (optional module M1) can be swapped in behind the same
  document interface and benchmarked against Yjs.
