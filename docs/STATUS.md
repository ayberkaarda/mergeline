# Status

| Field          | Value                                                                         |
| -------------- | ----------------------------------------------------------------------------- |
| Current phase  | P1 — Local-only editor                                                        |
| Open PR        | P1 local editor (`feat/local-editor`)                                         |
| Last CI result | Local gate passing (format, lint, typecheck, unit, Playwright, Compose)       |
| Next step      | P2 — Sync protocol and relay (custom provider, state-vector handshake, rooms) |

## Phases

| Phase | Scope                                  | State     |
| ----- | -------------------------------------- | --------- |
| P0    | Workspace, web app, relay, Compose, CI | Done      |
| P1    | Local-only editor                      | In review |
| P2    | Sync protocol and relay                | Planned   |
| P3    | Lab page                               | Planned   |
| P4    | Inspector                              | Planned   |
| P5    | Hardening and observability            | Planned   |

## P1 — Local-only editor

- TipTap editor (paragraphs, headings, lists) bound to a Yjs document behind the
  `CollaborativeDocument` interface (`packages/editor`).
- Content persisted with `y-indexeddb`; "Saved" is shown only after the write has committed.
- Document list with create, rename and delete; metadata in IndexedDB.
- Installable PWA: manifest, monogram icons, Workbox service worker precaching the app shell.
- Tests: document store and IndexedDB round trip (`fake-indexeddb`), Playwright offline reload
  served by the service worker with content intact.
