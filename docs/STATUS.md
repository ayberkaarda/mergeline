# Status

| Field          | Value                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------ |
| Current phase  | P2 — Sync protocol and relay                                                               |
| Open PR        | P2 sync protocol (`feat/sync-protocol`)                                                    |
| Last CI result | Pending                                                                                    |
| Next step      | Wire `SyncProvider` into the web app; Playwright test with two browser contexts (after P1) |

## Phases

| Phase | Scope                                  | State       |
| ----- | -------------------------------------- | ----------- |
| P0    | Workspace, web app, relay, Compose, CI | Done        |
| P1    | Local-only editor                      | In progress |
| P2    | Sync protocol and relay                | In review   |
| P3    | Lab page                               | Planned     |
| P4    | Inspector                              | Planned     |
| P5    | Hardening and observability            | Planned     |

## P2 delivered

- Binary, versioned wire protocol with chunking for messages over the 1 MiB frame limit
  ([protocol.md](protocol.md)).
- `SyncProvider`: state-vector handshake, acknowledged outbound queue (in memory or IndexedDB),
  reconnect with exponential backoff and full jitter, awareness, status events.
- `RoomHost` and relay: rooms hydrated from snapshot and update log, persist-then-broadcast,
  compaction on eviction, HMAC room tokens, origin allow-list, size and backpressure limits.
- `SimulatedLink` for the lab: network cut, latency, jitter, packet loss.
- Integration tests over real WebSockets against SQLite and Postgres.
