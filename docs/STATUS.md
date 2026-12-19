# Status

| Field          | Value                                                               |
| -------------- | ------------------------------------------------------------------- |
| Current phase  | P4 — Inspector and P5 — Hardening and observability, both in review |
| In review      | P4 on `feat/inspector`; P5 on `feat/observability` (PR #9)          |
| Last CI result | Green on `main` and on PR #9                                        |
| Next step      | Merge P4 and P5 once their reviews are resolved                     |

## Phases

| Phase | Scope                                  | State     |
| ----- | -------------------------------------- | --------- |
| P0    | Workspace, web app, relay, Compose, CI | Done      |
| P1    | Local-only editor                      | Done      |
| P2    | Sync protocol and relay                | Done      |
| P3    | Lab page                               | Done      |
| P4    | Inspector                              | In review |
| P5    | Hardening and observability            | In review |

## Modules

| Module | Scope                                                | State |
| ------ | ---------------------------------------------------- | ----- |
| M1     | Own FugueMax CRDT in Rust, compiled to WebAssembly   | Done  |
| M6     | OT engine, scenario runner and OT vs CRDT comparison | Done  |

## P1 — Local-only editor

- TipTap editor (paragraphs, headings, lists) bound to a Yjs document behind the
  `CollaborativeDocument` interface (`packages/editor`).
- Content persisted with `y-indexeddb`; "Saved" is shown only after the write has committed.
- Document list with create, rename and delete; metadata in IndexedDB.
- Installable PWA: manifest, monogram icons, Workbox service worker precaching the app shell.
- Tests: document store and IndexedDB round trip (`fake-indexeddb`), Playwright offline reload
  served by the service worker with content intact.

## P2 — Sync protocol and relay

- Binary, versioned wire protocol with chunking for messages over the 1 MiB frame limit
  ([protocol.md](protocol.md)).
- `SyncProvider`: state-vector handshake, per-update acknowledgements, outbound queue keyed by
  writer (in memory or IndexedDB, shared safely between tabs), reconnect with exponential backoff
  and full jitter, awareness, status events.
- `RoomHost` and relay: rooms hydrated from snapshot and update log, serialized mutations with
  persist-then-apply (Diffs show committed state only), compaction on eviction with snapshot
  retention, HMAC room tokens enforced for the whole session, demo token issuance behind
  `DEMO_TOKENS`, origin allow-list, size, slice and backpressure limits, resident-room cap, one
  relay per database ([ADR 0003](adr/0003-single-relay-instance.md)).
- Web app: the editor connects to the relay, shows the sync status next to the save status and how
  many collaborators are online.
- `SimulatedLink` for the lab: network cut, latency, jitter, packet loss.
- Tests: codec fuzzing, room-host race regressions, provider over a lossy link, integration over
  real WebSockets against SQLite and Postgres, Playwright with two browser contexts (concurrent
  edits, offline edits, late join).

## P3 — Lab page

- `/lab`: two to four simulated clients side by side, each with its own Yjs document, sync
  provider and `SimulatedLink` to one in-page `RoomHost` over a `MemoryUpdateLog`. Nothing is
  written to IndexedDB, and no client shares state with another except through the relay.
- Per client: cable switch (cut, reconnecting with the backoff countdown, online), latency,
  jitter and packet drop, queued updates, link statistics (frames up and down, frames lost) and
  the state vector. Three or four clients use compact panes with the network ranges behind a
  toggle and a one-line relay summary.
- Convergence badge with a 64-bit FNV-1a hash of each replica's state vector and content:
  converged when every replica has the same hash and nothing is queued or on the wire, syncing
  while connected clients still have updates travelling, diverged otherwise (one hash per group
  of identical replicas).
- Relay lane: wire diagram with frames travelling at the simulated latency (hidden when reduced
  motion is requested), recent messages folded by kind, updates held by a cut-off client.
- Editor: remote carets and selections through awareness, and text written since the scenario
  started marked in its author's colour.
- Scenarios (same sentence with one client offline, flaky network with four clients, line
  deleted while edited offline, slow link), reset, and an in-page fuzzer (100 random edits,
  deletions and cable cuts, then every cable plugged back in).
- Converged means every client is connected and synced, nothing is queued or on the wire, and
  the full canonical states (state vector, delete set, content) are equal; the hash is only the
  displayed fingerprint. Periodic re-handshakes neither resend acknowledged deletions nor make a
  synced client look busy.
- Tests: hash and verdict units, lab session runs on virtual time (cut and reconnect, latency and
  loss, late joiners, every scenario, ten fuzz seeds, idle re-handshakes); Playwright:
  cut-edit-reconnect, latency with packet drop, three seeded random runs through the UI, four
  clients after the flaky-network scenario, each checking verdict, connections, queues and text
  in one observation.

## P5 — Hardening and observability

- Convergence fuzz test of the whole sync stack (`packages/sync/src/convergence.fuzz.test.ts`):
  random text and rich-text edits on 2 to 4 replicas, partitions, latency, packet loss, room
  eviction with compaction and relay restarts, on a simulated clock so every seed replays
  exactly; converged means equal state vectors, delete sets and content with nothing pending,
  also after a further round of edits, for a late joiner and for a replay from storage; 24 seeds
  on every PR, 1,000 nightly (`.github/workflows/fuzz.yml`). It found and now guards a relay bug: pending updates were
  decoded in the wrong Yjs encoding when the staging copy was rebuilt.
- Relay telemetry through OpenTelemetry (OTLP; traces and metrics each off unless an endpoint
  is set, 10 % trace sampling by default): rooms, clients,
  update bytes and updates per second, handshake, storage append, room load and compaction
  latency, bytes saved by compaction, rejections by reason; spans for handshakes, updates,
  storage appends, room loads and compactions; JSON logs with `trace_id`.
- Compose override `deploy/docker-compose.observability.yml` (OTLP export, collector,
  Prometheus, Tempo, Grafana with a provisioned dashboard and a required admin password) and
  `demo` profile (typing bots); relay and web ports bind to loopback by default; see
  [observability.md](observability.md).
- Published numbers in [benchmarks.md](benchmarks.md#sync-protocol): sync payload versus full
  state, time to converge after reconnect, fuzz statistics.
