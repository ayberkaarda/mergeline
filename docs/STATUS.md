# Status

| Field          | Value                                   |
| -------------- | --------------------------------------- |
| Current phase  | P2 — Sync protocol and relay            |
| Open PR        | P2 sync protocol (`feat/sync-protocol`) |
| Last CI result | Pending                                 |
| Next step      | P3 — Lab page                           |

## Phases

| Phase | Scope                                  | State     |
| ----- | -------------------------------------- | --------- |
| P0    | Workspace, web app, relay, Compose, CI | Done      |
| P1    | Local-only editor                      | Done      |
| P2    | Sync protocol and relay                | In review |
| P3    | Lab page                               | Planned   |
| P4    | Inspector                              | Planned   |
| P5    | Hardening and observability            | In review |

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

## P5 — Hardening and observability

- Convergence fuzz test of the whole sync stack (`packages/sync/src/convergence.fuzz.test.ts`):
  random text and rich-text edits on 2 to 4 replicas, partitions, latency, packet loss, room
  eviction with compaction and relay restarts; 24 seeds on every PR, 1,000 nightly
  (`.github/workflows/fuzz.yml`). It found and now guards a relay bug: pending updates were
  decoded in the wrong Yjs encoding when the staging copy was rebuilt.
- Relay telemetry through OpenTelemetry (OTLP, off unless an endpoint is set): rooms, clients,
  update bytes and updates per second, handshake, storage append, room load and compaction
  latency, bytes saved by compaction, rejections by reason; spans for handshakes, updates,
  storage appends, room loads and compactions; JSON logs with `trace_id`.
- Compose `observability` profile (collector, Prometheus, Tempo, Grafana with a provisioned
  dashboard) and `demo` profile (typing bots); see [observability.md](observability.md).
- Published numbers in [benchmarks.md](benchmarks.md#sync-protocol): sync payload versus full
  state, time to converge after reconnect, fuzz statistics.
