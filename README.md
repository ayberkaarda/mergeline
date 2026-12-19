<div align="center">

# Mergeline

**A local-first collaborative editor: every browser keeps the whole document and saves it in IndexedDB, edits never wait for the network, and a small relay forwards binary CRDT deltas so copies edited offline converge when they reconnect.**

English | [Türkçe](README.tr.md)

[![CI](https://github.com/ayberkaarda/mergeline/actions/workflows/ci.yml/badge.svg)](https://github.com/ayberkaarda/mergeline/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<img src="docs/images/app/editor-dark.png" alt="Mergeline editor in the dark theme: the document list on the left with five documents stored in this browser, the open document 'Kitchen renovation plan' with headings, paragraphs and bulleted lists, a block toolbar for paragraph, H1 to H3 and lists, a 'Synced' pill, an 'End-to-end encrypted' badge, two collaborators' faces and a Share button in the header, their carets and a selection in the text, and a footer saying the document is saved in this browser" width="900">

</div>

> **Pre-release.** On `main`: the workspace, relay, Docker Compose stack and CI (P0); a local-only editor with TipTap, IndexedDB persistence and an installable offline PWA (P1); a custom binary sync protocol with relay rooms over WebSocket, an append-only update log in SQLite or Postgres and compaction into snapshots (P2); the Lab page, where two to four simulated clients edit behind their own network cables and a badge reports convergence (P3); a convergence fuzz test in CI and nightly, relay telemetry through OpenTelemetry and a Grafana dashboard (P5); the design system with dark and light themes; an own FugueMax text CRDT in Rust, compiled to WebAssembly and benchmarked against Yjs (module M1); and an operational transformation engine with a scenario runner that measures OT against the CRDT on the same simulated network (module M6). The editor runs on Yjs; the own CRDT runs as the Lab's second, plain-text engine. Also on `main`: a timeline scrubber that replays a recorded lab run edit by edit (module M2), and presence with names, colours, live carets and selections (module M3). The OT vs CRDT page runs that comparison in the browser (module M6b). The Lab can switch its clients to the own CRDT, and the Benchmark page shows its published numbers against Yjs and runs a smaller trace in the browser (module M1b). Documents are end-to-end encrypted by default, with the key in the share link (module M4, in review). See [Project status](#project-status).

**Worth a look:**

- **"Saved" means committed.** `y-indexeddb` does not report whether its writes committed, so `YjsDocument` replaces its writer and tracks each transaction; the editor says "Saved" only after every write has committed, and a failed write (for example a full quota) shows "Not saved" with a retry. The next write stores the complete document state, so its success covers every earlier change ([Client documents and persistence](docs/ARCHITECTURE.md#client-documents-and-persistence)).
- **A sync protocol that fits on one page.** Seven binary message types over one WebSocket per document. The handshake is a state-vector exchange: `Hello` carries the client's state vector, `Diff` returns exactly what the client is missing plus the relay's state vector, and the client answers with one `Update` that covers everything it edited offline, however long it was away ([Sync protocol](docs/protocol.md), [ADR 0002](docs/adr/0002-custom-sync-provider.md)).
- **Persist, then apply.** The relay handles one update per room at a time: it integrates the update into a staging copy first, refuses it if that fails, acknowledges a duplicate without growing the log, and otherwise appends it to the log and only then applies, broadcasts and acknowledges it. Acks are per update, not cumulative, so a lossy link cannot confirm an update that was never stored ([Session](docs/protocol.md#session)).
- **An outbound queue shared by every tab.** Unacknowledged updates are kept in IndexedDB, keyed by writer, so a reload or a second tab never loses or double-sends an edit; past 100 entries the queue is merged into one row that remembers which updates it covers. Reconnects use exponential backoff with full jitter (250 ms to 30 s), and a missing Diff or Ack triggers a reconnect after 15 s ([Session](docs/protocol.md#session), [Recovery](docs/protocol.md#recovery)).
- **Own CRDT, 7 to 8x the throughput of Yjs.** `crates/mergeline-crdt` implements FugueMax, which never interleaves text typed concurrently at the same place, in Rust with `unsafe_code = "forbid"`, and ships it to the browser through `wasm-bindgen`. On the 259,778-operation automerge-paper trace it applies 1,468,137 local and 2,005,543 remote operations per second against 179,014 and 277,919 for Yjs; whole-document loads are slower and memory is higher, because items are per UTF-16 code unit ([Benchmarks](docs/benchmarks.md), [ADR 0004](docs/adr/0004-own-crdt-fugue.md)).
- **Checked against a naive reference.** Property tests run up to five replicas with random inserts and deletes, delivered in random order with duplicates or synced only through state vectors, and every replica must match a deliberately naive FugueMax implementation item for item. Updates that reference themselves or reuse known ids with different content are refused before anything changes ([ADR 0004](docs/adr/0004-own-crdt-fugue.md#consequences)).
- **OT measured, not argued.** `packages/ot` is a complete OT system for plain text (operations with `transform`, `compose` and `invert`, a central server, the three-state Jupiter client) that plays the same scripted edits, network cuts and outages as the CRDT on a deterministic virtual-time network. In the server-outage scenario OT shows three different documents during the outage, while two CRDT clients with a direct link already agree ([OT vs CRDT](docs/ot-vs-crdt.md), [ADR 0001](docs/adr/0001-crdt-over-ot.md)).
- **Bounded at every layer.** 1 MiB WebSocket frames with chunking for larger messages, 32 MiB reassembled messages at the relay, 8 MiB of outbound buffer per peer before a slow reader is dropped, 4 MiB of updates waiting for missing dependencies per room, 1000 resident rooms and a 10 s handshake deadline ([Chunking](docs/protocol.md#chunking), [Relay configuration](docs/protocol.md#relay-configuration)).

## Demo

<img src="docs/images/app/demo.webp" alt="Recording of the Mergeline lab: client A goes offline while A and B edit the same sentence and the badge shows Diverged with two state hashes; A reconnects, updates cross the relay and both copies converge to 'Ship the signed tested release by Friday.' The inspector explains why 'signed' comes before 'tested' (1873 < 4120, A left of B), then the run is scrubbed in the timeline" width="900">

The recording shows the real app: the lab's same-sentence scenario with one client offline, the reconnect and convergence, the inspector's explanation of the deciding rule, and the run replayed in the timeline. `node scripts/demo.mjs` records it again.

## Features

- **Rich-text editor.** TipTap with paragraphs, headings (levels 1 to 3), bulleted and numbered lists, bold and italic, bound to a Yjs document behind a `CollaborativeDocument` interface (`packages/editor`) so another engine can replace Yjs.
- **Local-first storage.** Document content in IndexedDB through `y-indexeddb`, the document list in its own IndexedDB store; create, rename and delete, with changes and deletions announced to other tabs over a `BroadcastChannel`.
- **Offline PWA.** A Workbox service worker precaches the app shell, so after the first visit the app loads and edits offline. New versions wait for an update prompt and reload only after open documents and title drafts are stored.
- **Automatic sync.** Every open document connects to the relay while the browser is online; the header shows the sync state (connecting, syncing, synced, offline), queued updates and how many collaborators are online.
- **Shared titles.** A title lives in the document's shared `meta` map as well as in the local list, so a rename syncs like any other edit.
- **Join by link.** Opening `/d/<id>` for a document this device does not know offers to start a local copy under that id, so a shared link works before sync has delivered anything.
- **Relay.** Node 22 and `ws`: rooms rebuilt from snapshot and update log, paginated catch-up, compaction on eviction, HMAC room tokens, an origin allow-list, presence through y-protocols awareness, and SQLite (`node:sqlite`) locally or Postgres when `DATABASE_URL` is set.
- **Own CRDT (M1).** FugueMax in Rust, compiled to WebAssembly, with state-vector sync, causal buffering and a compact binary update format.
- **OT engine and comparison (M6).** A central-server OT implementation, a scenario runner and `compareScenario`, which runs one scenario against OT and the CRDT and reports convergence time, messages, bytes and transforms.
- **Dark and light themes.** Design tokens with a persisted theme choice, on desktop and phone layouts.

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser client (per tab)"]
    ED["Editor<br/>TipTap / ProseMirror"]
    DOC["CRDT document<br/>Yjs"]
    IDB[("IndexedDB<br/>updates, document list,<br/>outbound queue")]
    NET["SyncProvider<br/>state vectors, ack queue,<br/>backoff, awareness"]
    SW["Service worker<br/>offline app shell"]
  end
  subgraph Relay["Relay (Node 22 + ws)"]
    WS["WebSocket rooms<br/>RoomHost"]
    TOK["Room tokens<br/>HMAC, origin check"]
    STORE[("Update log + snapshots<br/>SQLite / Postgres")]
    COMPACT["Compaction<br/>on room eviction"]
  end

  ED <--> DOC
  DOC <--> IDB
  DOC <--> NET
  NET <-- "binary deltas" --> WS
  WS --> TOK
  WS <--> STORE
  COMPACT --> STORE
```

The own CRDT (`crates/mergeline-crdt`, `packages/crdt-wasm`) and the OT engine (`packages/ot`) are separate packages next to this path: the app uses the CRDT as the Lab's second engine and on the Benchmark page, and the OT engine on the OT vs CRDT page.

**Critical path: offline edits on two clients, then reconnect**

```mermaid
sequenceDiagram
  participant A as Client A
  participant R as Relay
  participant B as Client B
  Note over A: network cut
  A->>A: insert "fast " at 4, persisted to IndexedDB, queued
  B->>R: Update u_b (insert "very " at 4)
  R-->>B: Ack
  Note over A: network restored
  A->>R: Hello + state vector SV_A
  R-->>A: Diff(SV_A) = [u_b] + SV_R
  A->>R: Update u_a (everything the relay is missing)
  Note over R: persist, then apply
  R-->>A: Ack
  R-->>B: Update u_a
  Note over A,B: both converge to the same text
```

`packages/sync` holds both ends of the protocol: `SyncProvider` on the client and `RoomHost` on the relay side, independent of network and database. The relay wires `RoomHost` to `ws`, the SQL storage and the room-token check, and must run as a single instance per database: on Postgres it takes a session advisory lock at startup and a second instance refuses to start ([ADR 0003](docs/adr/0003-single-relay-instance.md)). The full design is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Screenshots

Captured from a production build in headless Chromium with `scripts/screenshots.mjs`.

### Editor

A document open in the editor, with the block toolbar, the document list and the save status.

![Editor in the light theme](docs/images/app/editor-light.png)

### Documents

The document list with no document open; documents live in this browser and keep working offline.

![Document list in the dark theme](docs/images/app/documents-dark.png)

![Document list in the light theme](docs/images/app/documents-light.png)

### Phone

The editor and the document list on a phone-sized screen, in both themes.

<p>
<img src="docs/images/app/editor-mobile-dark.png" alt="Editor on a phone-sized screen in the dark theme" width="200">
<img src="docs/images/app/editor-mobile-light.png" alt="Editor on a phone-sized screen in the light theme" width="200">
<img src="docs/images/app/documents-mobile-dark.png" alt="Document list on a phone-sized screen in the dark theme" width="200">
<img src="docs/images/app/documents-mobile-light.png" alt="Document list on a phone-sized screen in the light theme" width="200">
</p>

## Modules

Optional modules built next to the core editor and sync path. Each one has its own decision record or document.

### Own CRDT in Rust and WebAssembly (M1)

`crates/mergeline-crdt` is a FugueMax sequence CRDT (Weidner and Kleppmann, "The Art of the Fugue", 2023) with no dependencies. Each insert references both its left and right neighbour, so runs typed concurrently at the same place never interleave, whether typed forwards or backwards. Items are one per UTF-16 code unit, so positions match JavaScript string indices; ids are `(replica, counter)` with dense counters, which makes a state vector a complete description of what a replica knows. An insert is applied only when its predecessor and both origins are present; a waiting run is filed under the one item it still needs, so out-of-order delivery costs `O(n log n)`, and applying an update twice changes nothing. The encoding uses LEB128 varints, a replica table, runs of consecutive inserts as one entry and delete sets as ranges; the decoder bounds every count by the remaining input and rejects malformed data without panicking. The document order is a list of chunks of at most 512 items with a cursor, so typing near the last edit is constant time.

`crates/mergeline-crdt-wasm` exposes it through `wasm-bindgen`, and `packages/crdt-wasm` wraps it as `WasmTextDoc` with random 32-bit replica ids, the same approach Yjs uses. The WebAssembly module is built in CI and by `pnpm test` when the toolchain is present; it is not committed.

Design, encoding and tests: [ADR 0004](docs/adr/0004-own-crdt-fugue.md). Numbers: [docs/benchmarks.md](docs/benchmarks.md).

In the app (module M1b), the Lab's **Yjs | Mergeline CRDT** switch runs the same scenarios, simulated links, fuzzer and convergence badge on the own CRDT: each client is its own WebAssembly replica in a plain text field, synced through an in-page relay that carries the CRDT's update and state-vector bytes in the same frames as the Yjs relay. The engine is plain text only (no formatting, undo or presence), and its inspector lists the items with their origins and tombstones and every state vector. The **Benchmark** page (`/benchmark`) shows the published run from `packages/crdt-wasm/bench/results.json` as cards, a cumulative replay-time chart and every run, and **Run in this browser** replays a 20,000-edit trace against both engines in a Web Worker, shown apart as that browser's numbers.

<p>
<img src="docs/images/app/lab-mergeline-dark.png" alt="Lab on the Mergeline CRDT engine in the dark theme after the same-sentence scenario: both plain-text clients read 'Ship the signed tested release by Friday.' with each client's words tinted in its colour, the relay lane between them, a Converged badge, and the inspector listing the items of Client A in runs with ids, origins and one tombstone" width="900">
<img src="docs/images/app/benchmark-dark.png" alt="Benchmark page in the dark theme for the automerge-paper trace: cards for replay throughput (1.47 M against 179 k operations per second, 8.2x faster), memory after replay and encoded size, a cumulative replay-time chart where Yjs reaches 1,451 ms and Mergeline 177 ms, and a table of the three runs" width="900">
</p>

### OT engine and comparison (M6)

`packages/ot` contains a small, complete OT system for plain text: operations as `retain`, `insert` and `delete` components with `apply`, `compose`, `invert` and `transform`; a server with one linear history that transforms each submission against what it missed, deduplicates resubmissions per session and keeps frozen copies of accepted operations; and the three-state client of the Jupiter / ot.js design. The wire format uses the same varints as the sync protocol, so byte counts are comparable.

A scenario runner plays the same clients, link conditions, edit script and outages against OT and against Yjs with Mergeline's handshake, on a virtual clock, so a scenario gives the same timeline for the same seed. TP1, compose and invert are property-tested with fast-check (2,000 random cases each), and 600 random multi-client runs with offline periods, a server outage and lossy links must converge with an independent oracle checking that every inserted character survives exactly once.

```ts
import { compareScenario, scenarios } from '@mergeline/ot';

const { ot, crdt } = compareScenario(scenarios[0]!);
ot.converged; // all clients and the server ended with the same text
```

Implementation, network model and measured results: [docs/ot-vs-crdt.md](docs/ot-vs-crdt.md).

The **OT vs CRDT** page (`/compare`, module M6b) runs `compareScenario` in the browser for one of the five built-in scenarios or a random seed. Both runs sit side by side as numbered steps with op notation, such as `T(ins(10,"very "), r1) = ins(4,"very ") → r2` when the server transforms a late insert, each with a result box that shows every replica's text and when it converged. A step control reveals both columns up to the same virtual time, and a table compares messages, wire bytes, server and client transforms, connections, dropped frames and convergence time. Every value comes from the run; a link with the seed reproduces it.

<p>
<img src="docs/images/app/compare-dark.png" alt="OT vs CRDT page in the dark theme, server-outage scenario stepped to 2,500 ms: two columns of numbered steps with op notation for OT and the CRDT, each ending at the checkpoint taken while the server is down; the OT result box shows three different client texts, the CRDT one shows clients A and B already agreeing over their direct link" width="900">
</p>

### Timeline scrubber (M2)

The Lab records every update each client makes, exactly as Yjs emitted it and in the order it was made, with its time, its author, cable cuts and the moment it reached the relay from that client. **Open in timeline** hands the recording to `/timeline`, which replays it update by update at their own times, so a word appears keystroke by keystroke and any point is a state Yjs can show; runs of keystrokes are grouped into operations only to step through them and to name them in the side card. Every character is underlined in the colour of the client that typed it, bold and italic are kept, deleted text is struck through with its deleter (text that went with a deleted block is credited to whoever deleted the block), and the operation at the playhead is flagged. The scrubber has one lane per client with a tick per operation, hatched spans while a cable was cut (edits made offline still tick inside them) and a dashed line where those edits reached the relay; it steps by operation or by sync, plays at 1×, 4× or 16× and works from the keyboard. Checkpoints every 64 updates, within a byte budget, keep scrubbing a 5,000-update history at about a millisecond per step. Any point can be saved as a new document.

<p>
<img src="docs/images/app/timeline-dark.png" alt="Timeline in the dark theme: the replayed release checklist with text underlined in each client's colour, a struck-through deletion and Client B's offline sentence flagged as op 6, a side card naming that operation and when it reached the relay, and the scrubber with lanes for Client A and Client B, one hatched offline span on each and two dashed sync lines" width="900">
</p>

### Presence (M3)

Each browser picks a name and one of the four replica colours (stored locally, editable from its own face in the doc toolbar); collaborators appear as faces next to the lock badge and as carets with name flags and coloured selections in the text. Everything received over awareness is validated first: names are cleaned and cut to 32 characters, colours only choose a palette slot, and states that stop being renewed disappear after 30 s. Details: [docs/protocol.md](docs/protocol.md#presence-state).

### End-to-end encryption (M4)

New documents are end-to-end encrypted. Each one has a 256-bit secret that lives in this browser's IndexedDB and travels only inside the share link, after `#k=`: browsers never send the fragment to a server, and the app removes it from the address bar as soon as it has stored the key. HKDF derives an AES-GCM-256 key (non-extractable in WebCrypto), an access proof and a fingerprint from it. Every update, snapshot and presence state (names included) leaves the browser as an envelope with a random 96-bit nonce, authenticated together with the document id, the protocol version, the key epoch and, for presence, the client id and clock, so nothing can be moved to another document, epoch or client without failing to decrypt.

The relay keeps an append-only log of ciphertext and only the SHA-256 of the access proof: it orders, stores and forwards updates and enforces every limit, but cannot read them, and a client without the key is refused before it receives a byte. Because the relay cannot merge what it cannot read, the handshake runs on sequence numbers instead of state vectors and clients upload encrypted snapshots to compact the log. The relay cannot check a snapshot, so it keeps the previous checkpoint and every update after it: joining clients rebuild from those, check the newest snapshot against them, and replace one that lacks something; key holders are trusted not to destroy history on purpose. **Rotate key** re-encrypts the document under a new key; old links stop working and connected collaborators are locked out until they get the new link. If the connection drops before the relay confirms a rotation, the browser keeps both keys and uses the one the relay accepts. A key from a link replaces the stored one only after the relay accepts it, and the editor opens only with a key the relay accepted (or, offline, one it accepted before). A link without its key, or with an old one, opens a locked page instead of the document. Documents created before encryption stay readable to the relay. Design and trade-offs: [ADR 0005](docs/adr/0005-end-to-end-encryption.md); wire format: [docs/protocol.md](docs/protocol.md#end-to-end-encrypted-rooms).

<p>
<img src="docs/images/app/share-dark.png" alt="Share dialog in the dark theme over the kitchen renovation plan: an 'End-to-end encrypted' explainer, the link with the base address dimmed and the '#k=' key in full contrast next to a lime 'Copy link' button, the AES-GCM 256 key fingerprint with a red 'Rotate key' button and what rotating does, and the footer 'Lost the key? Nobody, including the relay, can recover it.'" width="900">
</p>

<p>
<img src="docs/images/app/locked-dark.png" alt="Locked page in the dark theme: a 'Key missing' badge, the heading 'This document is end-to-end encrypted', an explanation that the link has no key, and a field to paste the full link or key" width="440">
<img src="docs/images/app/share-mobile-light.png" alt="Share dialog on a phone-sized screen in the light theme" width="200">
</p>

## Tech stack

| Component    | Path                                                           | Stack                                                                                                |
| ------------ | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| web          | [`apps/web`](apps/web)                                         | React 19, TypeScript 6, Vite 8, `vite-plugin-pwa` (Workbox); served by nginx in Compose              |
| relay        | [`apps/relay`](apps/relay)                                     | Node 22, `ws`, `node:sqlite` or Postgres (`pg`); versioned migrations                                |
| editor       | [`packages/editor`](packages/editor)                           | TipTap 3, Yjs, `y-indexeddb`                                                                         |
| sync         | [`packages/sync`](packages/sync)                               | Binary protocol (lib0 encodings), `SyncProvider`, `RoomHost`, IndexedDB queue, y-protocols awareness |
| own CRDT     | [`crates`](crates), [`packages/crdt-wasm`](packages/crdt-wasm) | Rust 2024 edition (toolchain 1.99.1), `wasm-bindgen`, proptest                                       |
| OT           | [`packages/ot`](packages/ot)                                   | TypeScript, fast-check                                                                               |
| tests        |                                                                | Vitest, Playwright (headless Chromium), `fake-indexeddb`, `cargo test`                               |
| build and CI | [`deploy`](deploy), [`.github/workflows`](.github/workflows)   | pnpm workspaces, Docker Compose with Postgres 17, GitHub Actions                                     |

## Quick start

**Requirements:** Docker with Docker Compose for the whole stack. For local development: Node.js 22.13 or later and pnpm. For the own CRDT: the Rust toolchain from `rust-toolchain.toml` and `wasm-bindgen-cli` 0.2.130.

```sh
git clone https://github.com/ayberkaarda/mergeline.git
cd mergeline

# Whole stack: Postgres, relay and web
docker compose -f deploy/docker-compose.yml up --build
```

This starts the web app on http://localhost:8080 and the relay on http://localhost:8787 (`/healthz` reports the storage backend and the number of rooms and clients). Both ports are bound to 127.0.0.1; set `WEB_BIND=0.0.0.0` and `RELAY_BIND=0.0.0.0` to publish them on the network. `scripts/smoke.sh` checks a running stack. Set `RELAY_TOKEN_SECRET` (32 or more characters) for a stable token secret; without it the relay picks a random one on every start.

Local development, with the relay on SQLite:

```sh
pnpm install
pnpm dev:relay   # http://localhost:8787/healthz
pnpm dev:web     # http://localhost:5173, proxies /rooms/ and /healthz to the relay
```

To see sync, open the same document in two browser profiles (or one normal and one private window), take one offline, type in both and bring it back online.

| Service | Port                       |
| ------- | -------------------------- |
| Web     | 8080 (Compose), 5173 (dev) |
| Relay   | 8787                       |

## Observability

The relay records metrics and traces through OpenTelemetry and sends them over OTLP only when an endpoint is configured; the base stack exports nothing. An override adds an OpenTelemetry Collector, Prometheus, Tempo and Grafana with a provisioned relay dashboard:

```sh
GRAFANA_ADMIN_PASSWORD=<choose one> docker compose \
  -f deploy/docker-compose.yml -f deploy/docker-compose.observability.yml \
  --profile demo up --build
```

Grafana is on http://127.0.0.1:3000 and Prometheus on http://127.0.0.1:9090. The `demo` profile adds typing bot clients and, with `LOADGEN_INTRUDER=true` (set by the demo service only), a client with a forged token so rejections show up. Metrics are named `mergeline_relay_*` (active rooms, connected clients, committed updates and bytes, rejections, compaction savings, and handshake, storage, room-load and compaction durations); no document ids or tokens are used as labels. Logs are JSON with the trace id. Trace sampling defaults to 10 %. See [docs/observability.md](docs/observability.md).

<img src="docs/images/grafana-relay.png" alt="Grafana dashboard of the Mergeline relay during the demo load: active rooms, connected clients, committed updates per second, update bytes, rejections and handshake and storage latency" width="900">

## Benchmarks

The own CRDT, compiled to WebAssembly, against Yjs 13.6.33 on two editing traces, run on 2026-12-19. Measured on an AMD Ryzen 5 7600 (6 cores), 31 GiB RAM, Windows 11, Node 22. Times are medians of 5 runs (synthetic) or 3 runs (automerge-paper), each implementation and trace in its own Node process.

| Trace           | Implementation        |     Ops | Local ops/s | Remote ops/s | Load state | Encoded state |                       Memory |
| --------------- | --------------------- | ------: | ----------: | -----------: | ---------: | ------------: | ---------------------------: |
| synthetic       | mergeline-crdt (Wasm) | 100,000 |   1,378,379 |    1,948,786 |    12.1 ms |     371.5 KiB |  6.4 MiB linear + 0.1 MiB JS |
| synthetic       | Yjs                   | 100,000 |     175,785 |      266,420 |    11.1 ms |     242.7 KiB |                   5.1 MiB JS |
| automerge-paper | mergeline-crdt (Wasm) | 259,778 |   1,468,137 |    2,005,543 |     9.3 ms |     266.6 KiB | 12.4 MiB linear + 0.1 MiB JS |
| automerge-paper | Yjs                   | 259,778 |     179,014 |      277,919 |     4.8 ms |     218.2 KiB |                   3.4 MiB JS |

Throughput is where the WebAssembly CRDT wins: about 8x on local edits and 7x on remote updates. Loading a whole document is slower and memory is higher on the long trace, because Yjs stores runs of characters as one item while this CRDT stores one item per code unit; run-length items are the next step.

```sh
pnpm --filter @mergeline/crdt-wasm bench           # prints the table
pnpm --filter @mergeline/crdt-wasm bench:publish   # also writes the JSON the Benchmark page reads
```

**OT vs CRDT.** `compareScenario` on the built-in scenarios, in virtual milliseconds:

| Scenario          | Engine | Converged at | Messages | Bytes | Server transforms | Client transforms |
| ----------------- | ------ | -----------: | -------: | ----: | ----------------: | ----------------: |
| Concurrent insert | OT     |          840 |       16 |   174 |                 3 |                 4 |
|                   | CRDT   |          600 |       10 |   188 |                 0 |                 0 |
| Offline burst     | OT     |        3,040 |       63 |   850 |                 0 |                24 |
|                   | CRDT   |        2,880 |       68 | 1,345 |                 0 |                 0 |
| Server outage     | OT     |        3,550 |       36 |   431 |                 9 |                12 |
|                   | CRDT   |        3,450 |       42 |   910 |                 0 |                 0 |

OT pays in transforms, which grow with concurrency; the CRDT pays in larger messages and metadata that stays in the document. Every scenario, the trace sources, the method and the caveats are in [docs/benchmarks.md](docs/benchmarks.md) and [docs/ot-vs-crdt.md](docs/ot-vs-crdt.md).

## Running tests

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm test   # every workspace package
pnpm exec playwright install chromium      # once
pnpm e2e                                   # browser end-to-end tests, headless

cargo test --workspace --locked            # the Rust CRDT
pnpm --filter @mergeline/crdt-wasm test    # builds the WebAssembly module and tests the wrapper
```

The relay's storage and sync tests run against SQLite, and also against Postgres when `TEST_DATABASE_URL` is set. The end-to-end tests cover document create, rename and delete, formatting across reloads, opening an unknown document id, deletion in another tab, an offline reload served by the service worker, and two browser contexts converging after concurrent edits, offline edits and a late join.

## CI

One workflow, `CI`, runs on pull requests and on pushes to `main`, with a read-only token:

- **check:** `pnpm install --frozen-lockfile`, format check, lint, type check and unit tests, with a Postgres 17 service for the relay tests.
- **rust:** `cargo fmt`, `clippy` with warnings as errors (also for the `wasm32-unknown-unknown` target), `cargo test`, then the WebAssembly build and its tests with the build required.
- **e2e:** Playwright in headless Chromium.
- **compose:** builds the Docker images, starts the stack with `docker compose up --wait` and runs `scripts/smoke.sh`.

A pull request is merged only when CI is green.

## Security notes

Mergeline is pre-release and meant for demos:

- **Demo room tokens.** The relay hands out room tokens through a **demo-only** endpoint (`POST /token`, enabled with `DEMO_TOKENS`, which the Compose stack turns on): any browser on an allowed origin gets a token for any document, so anyone who can reach the relay and knows a document id can open that document. Use the demo stack for demos, not for private notes. A real deployment turns it off and issues tokens after authenticating the user ([Room tokens and origins](docs/protocol.md#room-tokens-and-origins)).
- **Deletion is local.** Deleting a document removes its content, its list entry and its unsent sync queue from this device only; the relay keeps its copy, and opening the same link again downloads the document ([Documents in the web app](docs/protocol.md#documents-in-the-web-app)).
- **Tokens.** Room tokens are HMAC-SHA256 signed, bound to one document and expire after an hour by default. They travel inside `Hello`, not in the URL, so they do not end up in proxy access logs, and they are checked on every `Hello` for the whole session.
- **Origins.** WebSocket upgrades must come from an origin in `ALLOWED_ORIGINS`; `POST /token` refuses requests without an `Origin` header.
- **Limits.** Frames, reassembled messages, chunk transfers, outbound buffers, queued inbound messages, buffered updates and resident rooms are all capped, and a malformed frame closes the connection ([Relay configuration](docs/protocol.md#relay-configuration)).
- **Headers.** nginx sends `Content-Security-Policy: frame-ancestors 'none'` and `X-Content-Type-Options: nosniff` on every response.

Documents created in the app are end-to-end encrypted ([End-to-end encryption](#end-to-end-encryption-m4)): the relay stores ciphertext only, never receives the key, and refuses clients that cannot prove they hold it. It still sees metadata: document ids, the number, size and timing of updates, how many people are connected and when, their IP addresses and when a key was rotated. It can withhold updates or serve an older state, which clients cannot detect, and a key holder can still remove history on purpose ([ADR 0005](docs/adr/0005-end-to-end-encryption.md#relay-an-append-only-ciphertext-log)). These properties are covered by tests, not by an audit. Keys are kept only in the browser that created or opened them; clearing site data deletes them, and nobody can recover a lost key. Documents created before encryption, and documents opened by id without a key that the relay does not know as encrypted, are not encrypted, and the relay can read them. The device is trusted: content, outbound queue and keys are stored unencrypted in the browser profile.

## Project status

| Phase | Scope                                                                                                                   | Status    |
| ----- | ----------------------------------------------------------------------------------------------------------------------- | --------- |
| P0    | Workspace, web app and relay skeletons, Docker Compose, CI                                                              | Done      |
| P1    | Local-only editor: TipTap, IndexedDB persistence, document list, offline PWA                                            | Done      |
| P2    | Sync protocol and relay: binary protocol, `SyncProvider`, rooms, update log and snapshots on SQLite or Postgres, tokens | Done      |
| P3    | Lab page: several clients side by side with a simulated network                                                         | Done      |
| P4    | Inspector: op log and CRDT internals                                                                                    | In review |
| P5    | Hardening and observability                                                                                             | Done      |

Optional modules ([Modules](#modules)):

| Module | Scope                                                                                           | Status    |
| ------ | ----------------------------------------------------------------------------------------------- | --------- |
| M1     | Own FugueMax CRDT in Rust, compiled to WebAssembly, benchmarked against Yjs (ADR 0004)          | Done      |
| M6     | OT engine, scenario runner and OT vs CRDT comparison ([docs/ot-vs-crdt.md](docs/ot-vs-crdt.md)) | Done      |
| M2     | Timeline scrubber: replay of a recorded lab run with per-client attribution                     | Done      |
| M3     | Presence: names, colours, live carets and selections, faces in the doc toolbar                  | Done      |
| M6b    | OT vs CRDT page: both runs step by step, in sync by virtual time, with a measurement table      | Done      |
| M1b    | Own CRDT as the Lab's second engine; Benchmark page with published and in-browser runs          | Done      |
| M4     | End-to-end encryption: per-document AES-GCM key in the link fragment, ciphertext-only relay     | In review |

### Known limitations

- **Demo-grade access control.** There are no user accounts; with the demo token endpoint on, knowing a document id is enough to open it (see [Security notes](#security-notes)).
- **One relay per database.** A second relay on the same Postgres database refuses to start ([ADR 0003](docs/adr/0003-single-relay-instance.md)).
- **Deletion does not reach the relay.** Deleting on the relay is not part of the protocol yet.
- **The editor still runs on Yjs.** The own CRDT covers plain text only; rich-text marks, undo and garbage collection of tombstones are out of scope for it, so it runs only in the Lab and on the Benchmark page.
- **Per-character items.** The own CRDT stores one item per UTF-16 code unit and keeps the content of deleted characters in encoded state, so long documents load slower and use more memory than with Yjs ([Benchmarks](docs/benchmarks.md#reading-the-numbers)).
- **Very large offline deltas.** An offline delta larger than the relay's 32 MiB message limit cannot be delivered in one handshake.

## Project structure

```text
mergeline/
├── apps/
│   ├── web/                 React app: document list, editor, sync status, PWA, design system components
│   └── relay/               WebSocket relay: rooms, room tokens, SQLite and Postgres storage, migrations
├── packages/
│   ├── editor/              TipTap binding, CollaborativeDocument interface, Yjs engine, IndexedDB document store
│   ├── sync/                Wire protocol, SyncProvider, RoomHost, chunking, outbound queues, backoff
│   ├── crdt-wasm/           TypeScript wrapper of the WebAssembly CRDT and the benchmark harness
│   ├── ot/                  OT operations, server, client, simulated network, scenarios, compareScenario
│   └── inspector/           Reads Yjs internals: decoded op log, item list with origins, ties, clocks
├── crates/
│   ├── mergeline-crdt/      FugueMax text CRDT in Rust, with property and robustness tests
│   └── mergeline-crdt-wasm/ wasm-bindgen bindings
├── e2e/                     Playwright end-to-end tests
├── deploy/                  Docker Compose stack (Postgres, relay, web) and nginx configuration
├── scripts/                 smoke.sh, screenshot capture, icon generation
├── docs/                    Architecture, protocol, benchmarks, OT vs CRDT, status, ADRs, screenshots
└── .github/workflows/       CI: checks, Rust and WebAssembly, end-to-end tests, Compose smoke test
```

## Documentation

| Document                                       | Contents                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)   | Components, the offline-then-reconnect critical path, relay storage and endpoints, client documents and persistence, the offline shell                                                                                                                                                                                                                                            |
| [docs/protocol.md](docs/protocol.md)           | Wire format, messages and error codes, session rules, recovery, chunking, awareness, room tokens and origins, relay configuration and limits, compaction                                                                                                                                                                                                                          |
| [docs/benchmarks.md](docs/benchmarks.md)       | The own CRDT against Yjs: results, what is measured, traces, reading the numbers, how to reproduce                                                                                                                                                                                                                                                                                |
| [docs/ot-vs-crdt.md](docs/ot-vs-crdt.md)       | The OT implementation, the simulated network, measured scenario results, using the runner                                                                                                                                                                                                                                                                                         |
| [docs/observability.md](docs/observability.md) | Relay metrics and traces, the observability stack, the demo load profile, the convergence fuzz test                                                                                                                                                                                                                                                                               |
| [docs/STATUS.md](docs/STATUS.md)               | Phase overview and what each finished phase contains                                                                                                                                                                                                                                                                                                                              |
| [docs/adr/](docs/adr/)                         | Architecture decision records: [0001](docs/adr/0001-crdt-over-ot.md) a CRDT, not operational transformation, [0002](docs/adr/0002-custom-sync-provider.md) a custom sync provider and protocol, [0003](docs/adr/0003-single-relay-instance.md) one relay instance per database, [0004](docs/adr/0004-own-crdt-fugue.md) own sequence CRDT: Fugue in Rust, compiled to WebAssembly |

## Contributing

This is a personal portfolio project and is not open for outside contributions at the moment; issues and suggestions are welcome. The workflow is one branch per change, small focused commits, and green CI before merge.

## License

Released under the [MIT License](LICENSE).
