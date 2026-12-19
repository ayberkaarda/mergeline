# Architecture

Mergeline is a local-first collaborative editor. Every client keeps a full CRDT document (Yjs) and
persists it in IndexedDB, so editing never waits for the network. A small relay forwards binary
deltas between clients in the same room and keeps an update log so late joiners can catch up.

## Components

```mermaid
flowchart LR
  subgraph Browser["Browser client (per tab / per lab pane)"]
    ED["Editor<br/>TipTap / ProseMirror binding"]
    DOC["CRDT document<br/>Yjs (core) or own engine (M1)"]
    IDB[("IndexedDB<br/>updates + snapshots")]
    NET["Sync provider<br/>state vectors, delta queue"]
    SW["Service worker<br/>offline shell (PWA)"]
    VIS["Inspector<br/>op log, state tree, timeline"]
  end
  subgraph Server["Relay (Node + TypeScript)"]
    WS["WebSocket rooms"]
    STORE[("Update log<br/>SQLite / Postgres")]
    COMPACT["Compactor<br/>merge updates into snapshots"]
  end
  OTEL["OTel → Prometheus / Grafana"]

  ED <--> DOC
  DOC <--> IDB
  DOC <--> NET
  DOC --> VIS
  NET <-- "binary deltas" --> WS
  WS <--> STORE
  COMPACT --> STORE
  Server -.-> OTEL
```

| Path                 | Role                                                                 |
| -------------------- | -------------------------------------------------------------------- |
| `apps/web`           | Vite + React app: document list, editor, lab page                    |
| `apps/relay`         | Node 22 + `ws` relay: rooms, update log, compaction                  |
| `packages/editor`    | Editor binding (TipTap on top of the CRDT document)                  |
| `packages/sync`      | Custom sync provider: state-vector handshake, delta queue, reconnect |
| `packages/inspector` | Reads CRDT internals and renders the op log and item origins         |
| `deploy/`            | Docker Compose stack: Postgres, relay, web (nginx)                   |

## Critical path: offline edits on two clients, then reconnect

```mermaid
sequenceDiagram
  participant A as Client A
  participant R as Relay
  participant B as Client B
  Note over A: network cut
  A->>A: insert "fast " at pos 4 → local update, persisted to IndexedDB, queued
  B->>R: insert "very " at pos 4 → update u_b
  R-->>B: ack
  Note over A: network restored
  A->>R: hello + state vector SV_A
  R-->>A: diff(SV_A) = [u_b]
  A->>R: queued updates [u_a]
  R-->>B: [u_a]
  A->>A: apply u_b, deterministic ordering by (clientId, clock)
  B->>B: apply u_a
  Note over A,B: both converge to the same text, inspector highlights interleaving decision
```

## Relay storage

The relay stores an append-only update log and periodic snapshots behind a small `Storage`
interface (`apps/relay/src/storage`). It uses SQLite (`node:sqlite`) by default and Postgres when
`DATABASE_URL` is set, as it is in Docker Compose.

| Table      | Columns                                     | Notes                                                                       |
| ---------- | ------------------------------------------- | --------------------------------------------------------------------------- |
| `update`   | `doc_id, seq, bytes, client_id, created_at` | Primary key `(doc_id, seq)`                                                 |
| `snapshot` | `doc_id, upto_seq, bytes`                   | Compacted state covering every update with `seq <= upto_seq`                |
| `doc`      | `doc_id, last_seq`                          | Per-document sequence counter; numbers are never reused, even after pruning |

Migrations are versioned in `apps/relay/src/storage/migrations.ts` and recorded in
`schema_migrations`; the relay applies them on startup. Catch-up reads are paginated by row count
and byte budget (`readUpdates(docId, afterSeq, { limit, maxBytes })`), so a reconnecting client
never forces the whole log into memory.

## Relay endpoints

| Endpoint            | Purpose                                                                                  |
| ------------------- | ---------------------------------------------------------------------------------------- |
| `GET /healthz`      | Liveness and storage check: `{"status":"ok","storage":"postgres","rooms":0,"clients":0}` |
| `WS /rooms/:roomId` | Joins a room; frames are forwarded to the other members (sync protocol lands in P2)      |

## Client documents and persistence

The app never talks to Yjs directly. `packages/editor` exposes a `CollaborativeDocument`
interface (load, save state, flush, editor binding, destroy) and a `DocumentEngine` that opens and
removes documents. `YjsDocument` is the current engine; an own CRDT can replace it later by
providing the same interface and its own TipTap binding.

| Data             | Where                                        | Notes                                                          |
| ---------------- | -------------------------------------------- | -------------------------------------------------------------- |
| Document content | IndexedDB `mergeline-doc-<id>` (y-indexeddb) | Append-only Yjs updates, merged into one state every 500       |
| Document list    | IndexedDB `mergeline`, store `documents`     | `{ id, title, createdAt, updatedAt }`; delete removes both DBs |

**Saved means durable.** `y-indexeddb` writes each update in its own read-write transaction but
does not say when it commits. Read-write transactions on the same store run in creation order, so
after every update `YjsDocument` opens an empty read-write transaction on that store; when it
completes, the update has committed. Only then does the save indicator switch from "Saving…" to
"Saved".

**Schema.** The editor allows paragraphs, headings (levels 1–3), bulleted and numbered lists,
bold and italic. The trailing-paragraph helper is disabled because every replica would append its
own empty paragraph, which duplicates them after a merge.

## Offline shell (PWA)

`vite-plugin-pwa` generates a Workbox service worker that precaches the built app shell (HTML,
JS, CSS, icons, manifest) and answers navigations with the cached `index.html`, except for the
relay paths `/rooms/` and `/healthz`. The worker activates immediately and claims open pages, so
the first visit is enough to make the next load work offline. nginx serves `sw.js` and the
manifest with `Cache-Control: no-cache` so installed clients pick up new versions. The icons are
rendered by `scripts/generate-icons.mjs` from the same shape as `favicon.svg`.
