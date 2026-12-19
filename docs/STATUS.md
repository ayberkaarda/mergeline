# Status

| Field          | Value                    |
| -------------- | ------------------------ |
| Current phase  | P3 — Lab page            |
| Open PR        | P3 lab page (`feat/lab`) |
| Last CI result | Green on `main`          |
| Next step      | P4 — Inspector           |

## Phases

| Phase | Scope                                  | State   |
| ----- | -------------------------------------- | ------- |
| P0    | Workspace, web app, relay, Compose, CI | Done    |
| P1    | Local-only editor                      | Done    |
| P2    | Sync protocol and relay                | Done    |
| P3    | Lab page                               | Planned |
| P4    | Inspector                              | Planned |
| P5    | Hardening and observability            | Planned |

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
