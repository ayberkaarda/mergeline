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

| Path                 | Role                                                                   |
| -------------------- | ---------------------------------------------------------------------- |
| `apps/web`           | Vite + React app: document list, editor, lab page, timeline, benchmark |
| `apps/relay`         | Node 22 + `ws` relay: rooms, update log, compaction                    |
| `packages/editor`    | Editor binding (TipTap on top of the CRDT document)                    |
| `packages/sync`      | Custom sync provider: state-vector handshake, delta queue, reconnect   |
| `packages/inspector` | Reads CRDT internals: decoded op log, item list with origins, ties     |
| `packages/crdt-wasm` | Own FugueMax CRDT (Rust, WebAssembly) wrapper and benchmark harness    |
| `deploy/`            | Docker Compose stack: Postgres, relay, web (nginx)                     |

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

| Endpoint           | Purpose                                                                                  |
| ------------------ | ---------------------------------------------------------------------------------------- |
| `GET /healthz`     | Liveness and storage check: `{"status":"ok","storage":"postgres","rooms":0,"clients":0}` |
| `POST /token`      | Issues a room token for `{"docId":"..."}` (demo only: `DEMO_TOKENS`, origin-checked)     |
| `WS /rooms/:docId` | Binary sync protocol for one document, see [protocol.md](protocol.md)                    |

## Sync

`packages/sync` holds both ends of the protocol: `SyncProvider` (client) and `RoomHost` (relay
side, independent of network and database). The relay wires `RoomHost` to `ws`, the SQL storage and
the room-token check; the lab page can run the same `RoomHost` in memory behind a `SimulatedLink`.
Decisions are recorded in [ADR 0001](adr/0001-crdt-over-ot.md) (CRDT over OT) and
[ADR 0002](adr/0002-custom-sync-provider.md) (custom provider). The relay must run as a single
instance per database ([ADR 0003](adr/0003-single-relay-instance.md)).

## Inspector

The lab's Inspector shows one party's state at a time: a client or the relay.

- **Recording.** `InspectorRecorder` (`apps/web/src/lab/inspector`) listens to each client
  document's `update` event and tells local edits from remote ones by the transaction origin (the
  sync provider applies remote updates). The relay's state comes from a mirror: the lab gives the
  in-page `RoomHost` an update log that also applies every appended update to its own document,
  and the relay appends right before it applies, so the mirror equals the relay's committed
  state. Client updates are decoded into rows (`packages/inspector`); relay rows are read from
  the mirror's transaction (`afterTransaction`, before deleted content is collected), so they list
  only what each update changed. Rows are kept in a ring buffer of 500 per party with content
  previews capped at 160 characters. A reset bumps a generation that stale relay logs check.
- **On relay or queued.** A client's own row is `on relay` once the relay's state vector
  (insertions) or delete set (deletions) covers it. This is presence in the relay's state, not a
  protocol acknowledgement.
- **Who deleted.** Yjs delete sets do not name the deleter, and a reconnecting client resends
  its whole delete set. A row says who deleted only for a client's own deletions; at the relay
  it names the sender and leaves the deleter unknown.
- **Tombstones.** Lab clients run with garbage collection off, so deleted items keep their
  content and the Items tab can show it; the relay collects deleted content as in production.
- **Decisive item.** Yjs integrates an item between its left and right origin and, among
  competing items with the same left origin, puts the lower client id to the left. Two items with
  the same parent and the same two origins from different clients were made without seeing each
  other, so that comparison alone ordered them. The detector reports only this case, among the
  text items the Items tab shows. Origins belong to a run's first unit, so only the first units
  are claimed to be concurrent.
- **Cost.** The dock subscribes only while expanded and redraws once per animation frame.
  Derived state is cached per document until that party's revision changes; the item walk runs
  only for the tabs that show it. Recording continues while collapsed, since rows cannot be
  rebuilt afterwards.

## Timeline

The timeline replays one recorded lab run (`apps/web/src/timeline`).

- **Source.** `HistoryRecorder` sits next to the inspector's recorder in the lab session. It
  keeps every local update of every client whole, as Yjs emitted it, in the order they were made,
  with its time (never going back) and author; cable cuts and plugs per client id, each with its
  place among the updates; and when a client leaves. The starting content is kept once as the
  base. This is the only history that has times and authors: the editor's IndexedDB store merges
  updates and the relay's log has no client times, so neither can be replayed this way.
- **Delivery.** An update has reached the relay once its insertions are in the relay's state
  (only their author can produce them) and its deletions were carried by a message from that
  client's connection, or the relay acknowledged everything the client sent. The relay's state
  alone is not enough for deletions: another client may have deleted the same unit already, and
  a resend of it is acknowledged but never committed again.
- **Handover.** "Open in timeline" hands a copy to the page, in memory and in session storage as
  a versioned format (`mergeline-timeline`, version 1). Reading it back checks every field, base64
  and update decoding, client ownership, time order and size limits; anything else is dropped. A
  recording that does not fit removes the stored one and is marked as kept in memory only.
- **Replay.** Position `p` is the base plus the first `p` recorded updates, applied in recording
  order to a document with garbage collection off. Every update was made on a client that had
  everything it builds on, so every prefix integrates without pending structs; the replayer
  checks this once and refuses a recording that does not. A time maps to the updates made by
  then. Checkpoints every 64 updates are kept least recently used first within 24 MiB; a dropped
  one is rebuilt from an earlier one when needed. Moving forward from the shown position applies
  only the updates in between.
- **Operations.** For navigation and the side card, updates of one client join into one
  operation while they carry on the same run (typing on, erasing on) within 800 ms and without a
  cable change, and only while what they build on is the run's own or older than the run
  (checked per range of units). Operations are ordered by their first update; stepping by
  operation stops where one is complete.
- **Attribution.** While applying, the replayer reads each transaction's effective delete set:
  units the update named are deleted by its author; the rest went with a deleted block (inside a
  block it deleted without having seen them, or inserted into a block deleted before) and are
  credited to the nearest deleted block's deleter. Formatting runs for bold and italic are read
  from the text's format items; other marks are left out.
- **Derived marks.** Offline spans pair each cut with the next plug of the same client and end
  when the client leaves. A sync line is where operations made offline reached the relay,
  grouped within 400 ms. The run ends at its last event, not when it was handed over.
- **Cost.** On a 5,000-update history (three clients typing, erasing and syncing), building the
  operations, checkpoints and summaries takes about 0.1 s and a random scrub step, replay plus
  view tree, has a median of about 1 ms. The lanes draw their ticks twice, faint and full, and
  clip the full layer at the playhead, so moving the playhead restyles one element per lane.

## Lab engine: the own CRDT

The lab runs its clients on Yjs or on the own CRDT (`apps/web/src/lab/crdt`). The own CRDT covers
plain text only, so the switch is a second lab session rather than another `CollaborativeDocument`
behind the editor.

- **Module.** The WebAssembly build (`packages/crdt-wasm/dist/wasm`) is found with
  `import.meta.glob`, so a checkout without the Rust toolchain still builds; the lab then says the
  engine is not included. The web image builds the module in its own stage.
- **Clients.** Each client is a `WasmTextDoc` with its own replica id, bound to a text field: a
  change in the field becomes one delete and one insert (the field is not rewritten between the
  two, so the browser's selection stays), and a change from elsewhere rewrites the field and maps
  the caret through the same diff.
- **Relay.** `CrdtRelay` keeps one replica and speaks the sync protocol's Hello, Diff, Update and
  Ack frames with the CRDT's update and state-vector bytes inside; clients connect over the same
  `SimulatedLink`s as on Yjs. `CrdtSyncClient` keeps every update queued until the relay
  acknowledges that very update (the link may lose an earlier one), sends one catch-up update
  after a handshake when the relay lacks items or deletions (the Diff carries the relay's delete
  set) or an acknowledgement is overdue, and repeats the handshake every 1.5 s to repair lost
  frames. A Diff or update it cannot read or apply leaves it unsynced until a later handshake
  succeeds.
- **Convergence.** A replica's canonical state is its state vector and every item in document
  order with its id, origins, deleted flag and content. The verdict is the same function as on
  Yjs, with the relay's copy taking part like a client and buffered update parts on any replica
  counting as unsettled.

The benchmark page reads the harness output (`packages/crdt-wasm/bench/results.json`) and can run
a smaller trace in a Web Worker (`apps/web/src/benchmark`) through the same engines.

## Client documents and persistence

The app never talks to Yjs directly. `packages/editor` exposes a `CollaborativeDocument`
interface (load, save state, flush, editor binding, destroy) and a `DocumentEngine` that opens and
removes documents. `YjsDocument` is the current engine; an own CRDT can replace it later by
providing the same interface and its own TipTap binding.

| Data             | Where                                                  | Notes                                             |
| ---------------- | ------------------------------------------------------ | ------------------------------------------------- |
| Document content | IndexedDB `mergeline-doc-<replica>-<id>` (y-indexeddb) | Yjs updates, merged into one state every 500      |
| Document list    | IndexedDB `mergeline`, store `documents`               | `{ id, title, createdAt, updatedAt, deletedAt? }` |

The replica id (`local` in the app) keeps several replicas of one document apart, as the lab page
runs them side by side in one browser.

**Saved means durable.** `y-indexeddb` loads and compacts stored updates, but its own writer does
not report whether a write committed. `YjsDocument` replaces that writer and adds each update in a
transaction whose outcome it tracks; "Saved" appears only after every write has committed. A
failed write (for example a full quota) shows "Not saved" with a retry; the next write stores the
complete document state, so its success really covers every change. A database that cannot be
opened or read rejects `whenLoaded` (with a timeout) and the editor offers to try again.

**Deletion.** Deleting writes a tombstone (`deletedAt`), removes the content database and then the
tombstone. An interrupted deletion is finished the next time the store opens. Changes and
deletions are announced to other tabs over a `BroadcastChannel`; an editor whose document was
deleted elsewhere stops at once.

**Joining by id.** Opening `/d/<id>` for a document this device does not know offers to start a
local copy under that id, so a shared link works before sync has delivered anything.

**Schema.** The editor allows paragraphs, headings (levels 1–3), bulleted and numbered lists,
bold and italic. The trailing-paragraph helper is disabled because every replica would append its
own empty paragraph, which duplicates them after a merge.

## Offline shell (PWA)

`vite-plugin-pwa` generates a Workbox service worker that precaches the built app shell (HTML,
JS, CSS, icons, manifest) and answers navigations with the cached `index.html`, except for the
relay paths `/rooms/` and `/healthz`. The first worker claims open pages at once, so the first
visit is enough to make the next load work offline. Later versions wait: the app shows an update
prompt and reloads only after open documents and title drafts are stored. nginx serves `sw.js` and the
manifest with `Cache-Control: no-cache` so installed clients pick up new versions, and sends
`Content-Security-Policy: frame-ancestors 'none'` and `X-Content-Type-Options: nosniff` on every
response. In development Vite proxies `/rooms/` (WebSocket) and `/healthz` to the relay on 8787. The icons are
rendered by `scripts/generate-icons.mjs` from the same shape as `favicon.svg`.
