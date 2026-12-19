<div align="center">

# Mergeline

**A local-first collaborative editor: every browser keeps the whole document and saves it in IndexedDB, edits never wait for the network, and a small relay forwards binary CRDT deltas so copies edited offline converge when they reconnect.**

English | [Türkçe](README.tr.md)

[![CI](https://github.com/ayberkaarda/mergeline/actions/workflows/ci.yml/badge.svg)](https://github.com/ayberkaarda/mergeline/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<img src="docs/images/app/editor-dark.png" alt="Mergeline editor in the dark theme: the document list on the left with five documents stored in this browser, the open document 'Kitchen renovation plan' with headings, paragraphs and bulleted lists, a block toolbar for paragraph, H1 to H3 and lists, a 'Synced' pill, an 'End-to-end encrypted' badge, two collaborators' faces and a Share button in the header, their carets and a selection in the text, and a footer saying the document is saved in this browser" width="900">

</div>

> **Pre-release.** Phases P0 to P5 are done: the workspace, relay, Docker Compose stack and CI (P0); a local-only editor with TipTap, IndexedDB persistence and an installable offline PWA (P1); a custom binary sync protocol with relay rooms over WebSocket, an append-only update log in SQLite or Postgres and compaction into snapshots (P2); the Lab page, where two to four simulated clients edit behind their own network cables and a badge reports convergence (P3); the Inspector, which decodes every update into an op log, walks the CRDT's items and tombstones, compares clocks and names the rule that ordered two concurrent inserts (P4); and a convergence fuzz test in CI and nightly, relay telemetry through OpenTelemetry and a Grafana dashboard (P5), all in one design system with dark and light themes. Every optional module is done as well: an own FugueMax text CRDT in Rust, compiled to WebAssembly and benchmarked against Yjs (M1), which also runs as the Lab's second, plain-text engine next to a Benchmark page (M1b); a timeline scrubber that replays a recorded lab run edit by edit (M2); presence with names, colours, live carets and selections (M3); end-to-end encryption by default, with the key in the share link and a relay that stores ciphertext only (M4); and an operational transformation engine measured against the CRDT on the same simulated network (M6), with a page that runs that comparison in the browser (M6b). The editor itself runs on Yjs. See [Modules](#modules) and [Project status](#project-status).

**Worth a look:**

- **Own CRDT, 7 to 8x the throughput of Yjs.** `crates/mergeline-crdt` implements FugueMax, which never interleaves text typed concurrently at the same place, in Rust with `unsafe_code = "forbid"`, and ships it to the browser through `wasm-bindgen`. On the 259,778-operation automerge-paper trace it applies 1,468,137 local and 2,005,543 remote operations per second against 179,014 and 277,919 for Yjs; whole-document loads are slower and memory is higher, because items are per UTF-16 code unit. The Benchmark page shows the published run and replays a 20,000-edit trace in the visitor's browser ([Benchmarks](docs/benchmarks.md), [ADR 0004](docs/adr/0004-own-crdt-fugue.md)).
- **Checked against a naive reference.** Property tests run up to five replicas with random inserts and deletes, delivered in random order with duplicates or synced only through state vectors, and every replica must match a deliberately naive FugueMax implementation item for item. Updates that reference themselves or reuse known ids with different content are refused before anything changes ([ADR 0004](docs/adr/0004-own-crdt-fugue.md#consequences)).
- **A sync protocol that fits on one page, measured on the wire.** Seven binary message types over one WebSocket per document, five more for encrypted rooms. The handshake is a state-vector exchange: `Hello` carries the client's state vector, `Diff` returns exactly what the client is missing plus the relay's state vector, and the client answers with one `Update` that covers everything it edited offline, however long it was away. A keystroke costs about 25 bytes whatever the document size (24 B against 17.6 KiB of state at 10,000 characters), and a reconnect after offline edits on both sides settles in three round trips: about 120 ms at the median over a 40 ms round trip whether 20 or 200 keystrokes per side were made offline, and 2 to 3 ms over loopback with SQLite ([Sync protocol](docs/protocol.md), [measurements](docs/benchmarks.md#sync-protocol), [ADR 0002](docs/adr/0002-custom-sync-provider.md)).
- **Fuzzed until it found a real bug.** A seeded fuzz test runs 2 to 4 replicas of the whole sync stack through random text and rich-text edits, partitions, 2 to 10 % packet loss, room eviction with compaction and relay restarts, on a simulated clock so every seed replays exactly. Converged means equal state vectors, delete sets and content with nothing pending, again after a further round of edits, for a late joiner and for a replay from storage. 24 seeds run on every pull request, the first 8 also against end-to-end encrypted rooms, and 1,000 new seeds every night; one 1,000-seed sweep covered 68,829 operations, 4,578 partitions and 679 relay restarts. Its first sweep found a relay bug, pending updates decoded in the wrong Yjs encoding, which a regression test now guards ([Convergence fuzzing](docs/benchmarks.md#convergence-fuzzing)).
- **A lab that shows why, not just that.** Two to four clients edit side by side, each with its own document, sync provider and simulated cable (latency, jitter, packet loss, cuts) to one in-page relay; the badge says Converged only when every replica's full canonical state is equal and nothing is queued or on the wire. The Inspector decodes every update into an op log, walks the items with their origins and tombstones, compares state vectors and delete sets, and when two concurrent inserts compete for one spot it names the deciding rule: same left and right origin, so only the client ids ordered them (`1873 < 4120 → A left of B`) ([Inspector](docs/ARCHITECTURE.md#inspector)).
- **Every edit can be replayed.** The lab records each client's updates whole, with time, author, cable cuts and the moment each reached the relay. The timeline replays them update by update, underlines every character in its author's colour, strikes deleted text through with its deleter, and steps by operation or by sync; on a 5,000-update history a random scrub step takes about 1 ms at the median ([Timeline](docs/ARCHITECTURE.md#timeline)).
- **End-to-end encrypted, with the key in the fragment.** New documents get a 256-bit secret that travels only after `#k=` in the share link, which browsers never send to a server. HKDF derives a non-extractable AES-GCM-256 key, an access proof of which the relay stores only the SHA-256, and a fingerprint. The relay orders, stores and forwards ciphertext and enforces every limit, but cannot read, forge or splice updates; it still sees metadata (document ids, update sizes and timing, who is connected and when) and could withhold updates or serve an older state ([ADR 0005](docs/adr/0005-end-to-end-encryption.md), [What still leaks](docs/adr/0005-end-to-end-encryption.md#what-still-leaks)).
- **OT measured, not argued.** `packages/ot` is a complete OT system for plain text (operations with `transform`, `compose` and `invert`, a central server, the three-state Jupiter client) that plays the same scripted edits, network cuts and outages as the CRDT on a deterministic virtual-time network. In the server-outage scenario OT shows three different documents during the outage, while two CRDT clients with a direct link already agree; OT spends 9 server and 12 client transforms there, the CRDT none, at 910 wire bytes against OT's 431 ([OT vs CRDT](docs/ot-vs-crdt.md#measured-results), [ADR 0001](docs/adr/0001-crdt-over-ot.md)).
- **An observable relay.** OpenTelemetry metrics and traces over OTLP (off unless an endpoint is set, one trace in ten sampled by default), JSON logs with the trace id, and a provisioned Grafana dashboard: rooms, clients, updates and bytes per second, handshake, storage, room-load and compaction latency, bytes saved by compaction and rejections by reason. No metric is labelled with a document id or token ([Observability](docs/observability.md#golden-metrics)).
- **Persist, then apply.** The relay handles one update per room at a time: it integrates the update into a staging copy first, refuses it if that fails, acknowledges a duplicate without growing the log, and otherwise appends it to the log and only then applies, broadcasts and acknowledges it. Acks are per update, not cumulative, so a lossy link cannot confirm an update that was never stored ([Session](docs/protocol.md#session)).
- **An outbound queue shared by every tab.** Unacknowledged updates are kept in IndexedDB, keyed by writer, so a reload or a second tab never loses or double-sends an edit; past 100 entries the queue is merged into one row that remembers which updates it covers. Reconnects use exponential backoff with full jitter (250 ms to 30 s), and a missing Diff or Ack triggers a reconnect after 15 s ([Session](docs/protocol.md#session), [Recovery](docs/protocol.md#recovery)).
- **"Saved" means committed.** `y-indexeddb` does not report whether its writes committed, so `YjsDocument` replaces its writer and tracks each transaction; the editor says "Saved" only after every write has committed, and a failed write (for example a full quota) shows "Not saved" with a retry. The next write stores the complete document state, so its success covers every earlier change ([Client documents and persistence](docs/ARCHITECTURE.md#client-documents-and-persistence)).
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
- **Lab.** `/lab` runs two to four simulated clients side by side, each behind its own cable with latency, jitter, packet loss and cuts, against one in-page relay; scenarios, an in-page fuzzer and a convergence badge with a state hash per replica.
- **Inspector.** Docked under the lab: op log, items with origins and tombstones, clocks and delete sets of any client or the relay, and an explanation of the rule that ordered two concurrent inserts.
- **Timeline.** `/timeline` replays a recorded lab run update by update with per-author colours, deletions and offline spans, and saves any point as a new document.
- **Presence.** Names, colours, live carets and selections, validated before they reach the page.
- **End-to-end encryption.** New documents are encrypted with a per-document key that lives in the browser and in the share link's fragment; a Share dialog with the link, fingerprint and key rotation, and a locked page for links without a key.
- **Own CRDT (M1).** FugueMax in Rust, compiled to WebAssembly, with state-vector sync, causal buffering and a compact binary update format; the Lab's second engine and the Benchmark page (`/benchmark`).
- **OT engine and comparison (M6).** A central-server OT implementation, a scenario runner and `compareScenario`, which runs one scenario against OT and the CRDT and reports convergence time, messages, bytes and transforms; the OT vs CRDT page (`/compare`) steps through both runs.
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

The own CRDT (`crates/mergeline-crdt`, `packages/crdt-wasm`) and the OT engine (`packages/ot`) are separate packages next to this path: the app uses the CRDT as the Lab's second engine and on the Benchmark page, and the OT engine on the OT vs CRDT page. For an end-to-end encrypted document the same path carries sealed envelopes instead of plain deltas: the handshake runs on sequence numbers, the relay appends ciphertext to the log and the clients upload encrypted snapshots to compact it ([End-to-end encrypted rooms](docs/protocol.md#end-to-end-encrypted-rooms)).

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

Captured from a production build in headless Chromium with `scripts/screenshots.mjs`; the Grafana dashboard from the Compose stack with the `demo` profile.

### Lab: diverged

The same-sentence scenario with Client A offline: A typed "signed", B typed "tested" and "by", and the badge shows Diverged with one state hash per replica. The relay lane holds A's seven queued updates, and the inspector's op log lists A's insert as queued.

![Lab in the dark theme with two clients: Client A offline with 7 updates queued and the text 'Ship the signed release on Friday.', Client B online with 'Ship the tested release by Friday.', a red Diverged badge with two different state hashes, the relay lane showing a queued update held while A is offline, a lost Diff and acknowledged updates from B, and below it the inspector's op log with A's 'signed' insert marked queued and a clocks panel where A lacks B:0-9 and B and the relay lack A:110-116](docs/images/app/lab-diverged-dark.png)

### Lab: converged

After A reconnects: one Diff and one catch-up Update cross the relay, both clients read "Ship the signed tested release by Friday.", and the inspector explains why "signed" comes first.

![Lab in the dark theme after the reconnect: both clients show 'Ship the signed tested release by Friday.' with each client's words underlined in its colour, a green Converged badge with one shared state hash, the relay lane with Hello, Diff and Update frames, and the inspector's Items tab with the card 'Why signed comes before tested': both first units share the left origin A:30 and the right origin A:31, so 1873 < 4120 puts A left of B; below it the document order with one tombstone and equal clocks for A, B and the relay](docs/images/app/lab-converged-dark.png)

### Lab: four clients

The flaky-network scenario with four clients in compact panes: different latencies and packet loss per client, one client offline with its updates queued, and the relay summary in one line.

![Lab in the light theme with four clients editing 'Standup notes': A and B synced, C online at 300 ms with 30 % packet drop and updates queued, D offline with 34 updates queued and a line only it has typed, a Syncing badge with updates in flight, the relay summary 'room standup, 3 connected, 0 reconnecting, 1 offline, log 42 updates', and the inspector collapsed to a bar at the bottom](docs/images/app/lab-four-light.png)

### Inspector

The Clocks tab while Client A is offline: every party's state vector with its deficits against the union, and what each one lacks or has compared with the followed client.

![Inspector Clocks tab in the dark theme following Client A: Client A at A 117 and B 0 with a deficit of 10, Client B and the relay at A 110 with a deficit of 7 and B 10, the comparison 'lacks A:110-116, has B:0-9 that Client A lacks', and a side panel with the delete sets, where the relay shows the deleted range A:39-41 as collected](docs/images/app/inspector-clocks-dark.png)

### Timeline

A recorded lab run replayed at op 6: text underlined in each client's colour, a struck-through deletion, the operation at the playhead flagged and named in the side card, and lanes with hatched offline spans and dashed sync lines.

![Timeline in the light theme replaying the release checklist: 'Ship the signed tested release on by Friday.' with 'on' struck through, Client B's offline sentence 'Notes go out on Monday.' flagged as op 6, a side card saying Client B inserted B:10-33 offline and it reached the relay at 00:17.1, author counts of 2 and 4 operations, and the scrubber with play, step, speeds 1x, 4x and 16x, step by op or sync, and two lanes with one hatched offline span each and two dashed sync lines](docs/images/app/timeline-light.png)

### OT vs CRDT

The server-outage scenario stepped to 2,500 ms on a phone-sized screen: OT clients keep their edits pending and show three different texts, while two CRDT clients with a direct link already agree.

<img src="docs/images/app/compare-mobile-dark.png" alt="OT vs CRDT page on a phone-sized screen in the dark theme, server-outage scenario at 2,500 ms of virtual time: the scenario picker, the step control, the OT column whose checkpoint shows clients A, B and C with three different texts and the server still at 'Agenda:', the CRDT column where A and B both read 'Agenda: budget, hiring,' and only C differs, and the measurement table with 36 messages, 431 wire bytes, 9 server transforms, 12 client transforms and convergence at 3,550 ms for OT" width="300">

### Benchmark

The published run against Yjs, and a run of the smaller trace in this browser, kept apart from the published numbers.

![Benchmark page in the light theme for the automerge-paper trace: replay throughput 1.47 M against 179 k operations per second, 8.2x faster; memory after replay with each engine's measurement method and no ratio drawn; encoded size 267 against 218 KiB, 22 % larger; a cumulative replay-time chart; and the three runs](docs/images/app/benchmark-light.png)

![The 'This browser' section of the Benchmark page in the light theme after a run in Chrome: a 20,000-edit synthetic trace, 5 runs per engine after a warm-up, replay throughput 1.77 M against 317 k operations per second (5.6x faster), remote apply 2.20 M against 517 k (4.3x faster), encoded size 66 against 40 KiB, a cumulative replay-time chart where Yjs reaches 62.9 ms and Mergeline 11.3 ms, and a table of the five runs](docs/images/app/benchmark-live-light.png)

### Share dialog and locked state

The Share dialog of an encrypted document and the page a link without its key opens. The key and fingerprint in these pictures are made up.

![Share dialog in the light theme over the kitchen renovation plan: an 'End-to-end encrypted' explainer, the link with the base address dimmed and a made-up '#k=EXAMPLE' key next to a 'Copy link' button, the AES-GCM 256 fingerprint 3A9F 61C2 0B7E with a 'Rotate key' button and what rotating does, and the footer 'Lost the key? Nobody, including the relay, can recover it.'](docs/images/app/share-light.png)

<p>
<img src="docs/images/app/locked-light.png" alt="Locked page in the light theme: a 'Key missing' badge in the doc toolbar, the heading 'This document is end-to-end encrypted', an explanation that the link has no key and that only people with the part after # can read the document, a field to paste the full link or key with an Unlock button, and 'Back to documents'" width="560">
<img src="docs/images/app/locked-mobile-dark.png" alt="The same locked page on a phone-sized screen in the dark theme, with the key-missing badge as an icon in the doc toolbar" width="200">
</p>

### Relay dashboard

Grafana during the demo load: typing bots in three rooms, a solo room evicted and compacted, and a client with a forged token that is refused.

![Grafana dashboard of the Mergeline relay during the demo load: active rooms, connected clients, updates per second, update bytes in and out, handshake p95 of 1.0 ms, traffic charts, handshake, storage-append and room-load latency at p50, p95 and p99, compaction duration, bytes saved by compaction, rejected messages by reason (unauthorized), WebSocket bytes and a list of recent sync.update traces](docs/images/grafana-relay.png)

### Editor

A document open in the editor, with the block toolbar, the document list, the save and sync status, the encryption badge and two collaborators' faces and carets.

![Editor in the light theme: the kitchen renovation plan with headings, paragraphs and bulleted lists, the block toolbar, the document list with five encrypted documents, a Synced pill, '2 others online', an 'End-to-end encrypted' badge, three faces and a Share button, Mira's selection and Tomas's caret with name flags in the text, and 'Saved in this browser' in the footer](docs/images/app/editor-light.png)

### Documents

The document list with no document open; documents live in this browser and keep working offline.

![Document list in the dark theme: a 'New document' button, a search field, five documents with lock icons under 'Documents in this browser', and an empty state saying no document is open and that documents live in this browser and keep working offline](docs/images/app/documents-dark.png)

![Document list in the light theme, the same five documents and empty state](docs/images/app/documents-light.png)

### Phone

The editor and the document list on a phone-sized screen, in both themes.

<p>
<img src="docs/images/app/editor-mobile-dark.png" alt="Editor on a phone-sized screen in the dark theme: the navigation in a row under the logo, the Synced pill, an icon-only lock badge, three faces and Share on one toolbar row, and the kitchen renovation plan with Mira's selection and Tomas's caret" width="200">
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

Each browser picks a name and one of the four replica colours (stored locally, editable from its own face in the doc toolbar); collaborators appear as faces next to the lock badge and as carets with name flags and coloured selections in the text. Everything received over awareness is validated first: names are cleaned and cut to 32 characters, colours only choose a palette slot, and states that stop being renewed disappear after 30 s. The relay checks every awareness message whole, limits a state to 4 KiB and coalesces updates past a per-connection rate budget; in an encrypted room it accepts only sealed states, so names never cross it in the clear. Details: [Presence state](docs/protocol.md#presence-state), [Relay checks and limits](docs/protocol.md#relay-checks-and-limits).

<p>
<img src="docs/images/app/editor-mobile-dark.png" alt="Presence on a phone-sized screen in the dark theme: the doc toolbar with a Synced pill, the lock badge and three overlapping faces (Tomas, Mira and the local user Ada), and in the kitchen renovation plan Mira's pink selection over 'before the fitters arrive' with her name flag and Tomas's blue caret with his name flag at the end of the last bullet" width="300">
</p>

### End-to-end encryption (M4)

New documents are end-to-end encrypted. Each one has a 256-bit secret that lives in this browser's IndexedDB and travels only inside the share link, after `#k=`: browsers never send the fragment to a server, and the app removes it from the address bar as soon as it has stored the key. HKDF derives an AES-GCM-256 key (non-extractable in WebCrypto), an access proof and a fingerprint from it. Every update, snapshot and presence state (names included) leaves the browser as an envelope with a random 96-bit nonce, authenticated together with the document id, the protocol version, the key epoch and, for presence, the client id and clock, so nothing can be moved to another document, epoch or client without failing to decrypt.

The relay keeps an append-only log of ciphertext and only the SHA-256 of the access proof: it orders, stores and forwards updates and enforces every limit, but cannot read them, and a client without the key is refused before it receives a byte. Because the relay cannot merge what it cannot read, the handshake runs on sequence numbers instead of state vectors and clients upload encrypted snapshots to compact the log. The relay cannot check a snapshot, so it keeps the previous checkpoint and every update after it: joining clients rebuild from those, check the newest snapshot against them, and replace one that lacks something; key holders are trusted, since one rotation by a current key holder can replace the relay's whole copy of the document and its history. **Rotate key** re-encrypts the document under a new key; old links stop working and connected collaborators are locked out until they get the new link. If the connection drops before the relay confirms a rotation, the browser keeps both keys and uses the one the relay accepts. A key from a link replaces the stored one only after the relay accepts it, and the editor opens only with a key the relay accepted (or, offline, one it accepted before). A link without its key, or with an old one, opens a locked page instead of the document. Documents created before encryption stay readable to the relay. Design and trade-offs: [ADR 0005](docs/adr/0005-end-to-end-encryption.md); wire format: [docs/protocol.md](docs/protocol.md#end-to-end-encrypted-rooms).

<p>
<img src="docs/images/app/share-dark.png" alt="Share dialog in the dark theme over the kitchen renovation plan: an 'End-to-end encrypted' explainer, the link with the base address dimmed and a made-up '#k=EXAMPLE' key in full contrast next to a lime 'Copy link' button, the AES-GCM 256 fingerprint 3A9F 61C2 0B7E with a red 'Rotate key' button and what rotating does, and the footer 'Lost the key? Nobody, including the relay, can recover it.'" width="900">
</p>

<p>
<img src="docs/images/app/locked-dark.png" alt="Locked page in the dark theme: a 'Key missing' badge, the heading 'This document is end-to-end encrypted', an explanation that the link has no key, and a field to paste the full link or key" width="440">
<img src="docs/images/app/share-mobile-light.png" alt="Share dialog on a phone-sized screen in the light theme: the explainer, the shortened link with the made-up key and Copy link, the fingerprint with Rotate key below it, and the lost-key footer with Done" width="200">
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

The relay's storage and sync tests run against SQLite, and also against Postgres when `TEST_DATABASE_URL` is set. The end-to-end tests cover document create, rename and delete, formatting across reloads, opening an unknown document id, deletion in another tab, an offline reload served by the service worker, and two browser contexts converging after concurrent edits, offline edits and a late join; the lab (cuts, latency with packet drop, seeded random runs, four clients) and its inspector; the timeline (keyboard and pointer scrubbing, play, stepping by sync, saving a point); presence with two browser profiles; the OT vs CRDT page against `compareScenario`; the Mergeline CRDT engine and the Benchmark page, and a build without the WebAssembly module; and encrypted sharing, where two browsers converge with no plaintext or name in any relay frame, a link without its key is locked and a rotation locks out the old link.

The convergence fuzz test runs 24 seeds with `pnpm test`; `pnpm --filter @mergeline/sync test:fuzz` takes `FUZZ_SEEDS` and `FUZZ_SEED_START` to run more or to replay one seed ([Convergence fuzzing](docs/benchmarks.md#convergence-fuzzing)).

## CI

One workflow, `CI`, runs on pull requests and on pushes to `main`, with a read-only token:

- **check:** `pnpm install --frozen-lockfile`, format check, lint, type check and unit tests, with a Postgres 17 service for the relay tests.
- **rust:** `cargo fmt`, `clippy` with warnings as errors (also for the `wasm32-unknown-unknown` target), `cargo test`, then the WebAssembly build and its tests with the build required, and the lab engine and benchmark tests on that build.
- **e2e:** builds the WebAssembly CRDT, then Playwright in headless Chromium with the module required.
- **compose:** builds the Docker images, starts the stack with `docker compose up --wait` and runs `scripts/smoke.sh`.

A second workflow, `Convergence fuzz`, runs 1,000 new seeds of the sync-stack fuzz test every night (and on demand with a chosen seed range) and uploads the per-seed statistics.

A pull request is merged only when CI is green.

## Security notes

Mergeline is pre-release and meant for demos:

- **Demo room tokens.** The relay hands out room tokens through a **demo-only** endpoint (`POST /token`, on unless `NODE_ENV=production`; the Compose stack turns it on): any browser on an allowed origin gets a token for any document, so anyone who can reach the relay and knows a document id can open a plain document. An encrypted document is served, even as ciphertext, only to clients that prove they hold its key. Use the demo stack for demos, not for private notes. A real deployment turns the endpoint off and issues tokens after authenticating the user ([Room tokens and origins](docs/protocol.md#room-tokens-and-origins)).
- **Deletion is local.** Deleting a document removes its content, its list entry, its unsent sync queue and its key from this device only; the relay keeps its copy (ciphertext for an encrypted document), and opening the same link again downloads the document ([Documents in the web app](docs/protocol.md#documents-in-the-web-app)).
- **Tokens.** Room tokens are HMAC-SHA256 signed, bound to one document and expire after an hour by default. They travel inside `Hello`, not in the URL, so they do not end up in proxy access logs, and they are checked on every `Hello` for the whole session.
- **Origins.** WebSocket upgrades must come from an origin in `ALLOWED_ORIGINS`; `POST /token` refuses requests without an `Origin` header.
- **Loopback by default.** Compose publishes the web app and the relay on 127.0.0.1 only (`WEB_BIND` and `RELAY_BIND` change that), and the observability override binds Grafana and Prometheus to 127.0.0.1 too; Postgres, Tempo and the collector have no host port. To serve other machines, put a TLS reverse proxy in front.
- **Grafana has no default password.** The observability stack refuses to start until `GRAFANA_ADMIN_PASSWORD` is set, and anonymous viewing is off. `GRAFANA_ANONYMOUS=true` turns it on with the Viewer role, which can query document ids in span attributes ([Observability](docs/observability.md)).
- **Limits.** Frames, reassembled messages, chunk transfers, outbound buffers, queued inbound messages, buffered updates, resident rooms, presence states and the ciphertext an encrypted room may hold are all capped, and a malformed frame closes the connection ([Relay configuration](docs/protocol.md#relay-configuration)).
- **Headers.** nginx sends `Content-Security-Policy: frame-ancestors 'none'`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer` on every response.

**End-to-end encryption: what it guarantees and what it does not.** Documents created in the app are end-to-end encrypted ([End-to-end encryption](#end-to-end-encryption-m4)). The key lives in this browser and in the share link after `#`, which browsers never send to a server; the app removes it from the address bar at once and sends no referrer. The relay stores ciphertext and the SHA-256 of an access proof only, never receives the key, and refuses clients that cannot prove they hold it. An envelope that was tampered with, or moved to another document, kind, key epoch or presence client, fails to decrypt and is never applied.

The relay still sees metadata: document ids and that they are encrypted, the number, size and timing of updates and snapshots, how many people are connected and when, their random client ids and IP addresses, token requests, and the key epoch and when it was rotated. A malicious relay can drop, delay or withhold updates or serve an older state, and clients cannot detect a rollback; it cannot read, forge or splice updates. The relay cannot check an encrypted snapshot either, so key holders are trusted: a current key holder can replace the relay's whole copy of a document and its history with one rotation. Rotation is not retroactive: anyone who kept an old key and old ciphertext can still read the document as it was ([What still leaks](docs/adr/0005-end-to-end-encryption.md#what-still-leaks), [Relay: an append-only ciphertext log](docs/adr/0005-end-to-end-encryption.md#relay-an-append-only-ciphertext-log)). These properties are what the unit and integration tests exercise; they are not a formal proof or an audit.

Keys are kept only in the browsers that created or opened them; clearing site data deletes them, and nobody can recover a lost key. The first key presented for an empty document claims it: the app connects a new document right after creating it, but one created offline is claimed at its first connection, and with demo tokens anyone who already knows its id could claim it first. Documents created before encryption, and documents opened by id without a key that the relay does not know as encrypted, are not encrypted, and the relay can read them. The device is trusted: content, outbound queue and keys are stored unencrypted in the browser profile.

## Project status

| Phase | Scope                                                                                                                   | Status |
| ----- | ----------------------------------------------------------------------------------------------------------------------- | ------ |
| P0    | Workspace, web app and relay skeletons, Docker Compose, CI                                                              | Done   |
| P1    | Local-only editor: TipTap, IndexedDB persistence, document list, offline PWA                                            | Done   |
| P2    | Sync protocol and relay: binary protocol, `SyncProvider`, rooms, update log and snapshots on SQLite or Postgres, tokens | Done   |
| P3    | Lab page: several clients side by side with a simulated network                                                         | Done   |
| P4    | Inspector: op log and CRDT internals                                                                                    | Done   |
| P5    | Hardening and observability                                                                                             | Done   |

Optional modules ([Modules](#modules)):

| Module | Scope                                                                                           | Status |
| ------ | ----------------------------------------------------------------------------------------------- | ------ |
| M1     | Own FugueMax CRDT in Rust, compiled to WebAssembly, benchmarked against Yjs (ADR 0004)          | Done   |
| M6     | OT engine, scenario runner and OT vs CRDT comparison ([docs/ot-vs-crdt.md](docs/ot-vs-crdt.md)) | Done   |
| M2     | Timeline scrubber: replay of a recorded lab run with per-client attribution                     | Done   |
| M3     | Presence: names, colours, live carets and selections, faces in the doc toolbar                  | Done   |
| M6b    | OT vs CRDT page: both runs step by step, in sync by virtual time, with a measurement table      | Done   |
| M1b    | Own CRDT as the Lab's second engine; Benchmark page with published and in-browser runs          | Done   |
| M4     | End-to-end encryption: per-document AES-GCM key in the link fragment, ciphertext-only relay     | Done   |

### Known limitations

- **Demo-grade access control.** There are no user accounts; with the demo token endpoint on, knowing a document id is enough to open it (see [Security notes](#security-notes)).
- **One relay per database.** A second relay on the same Postgres database refuses to start ([ADR 0003](docs/adr/0003-single-relay-instance.md)).
- **Deletion does not reach the relay.** Deleting on the relay is not part of the protocol yet.
- **The editor still runs on Yjs.** The own CRDT covers plain text only; rich-text marks, undo and garbage collection of tombstones are out of scope for it, so it runs only in the Lab and on the Benchmark page.
- **Per-character items.** The own CRDT stores one item per UTF-16 code unit and keeps the content of deleted characters in encoded state, so long documents load slower and use more memory than with Yjs ([Benchmarks](docs/benchmarks.md#reading-the-numbers)).
- **Encrypted rooms are not compacted by the relay.** It cannot read them, so clients upload encrypted snapshots; until one arrives a room keeps its ciphertext log, up to 256 MiB, and its metadata stays visible to the relay ([ADR 0005](docs/adr/0005-end-to-end-encryption.md#consequences)).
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
├── scripts/                 smoke.sh, screenshot capture, demo recording, icon generation
├── docs/                    Architecture, protocol, benchmarks, OT vs CRDT, status, ADRs, screenshots
└── .github/workflows/       CI: checks, Rust and WebAssembly, end-to-end tests, Compose smoke test; nightly fuzz
```

## Documentation

| Document                                           | Contents                                                                                                                                                                                                                          |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)       | Components, the offline-then-reconnect critical path, relay storage and endpoints, sync, the inspector, the timeline, the lab engine on the own CRDT, client documents and persistence, the offline shell                         |
| [docs/protocol.md](docs/protocol.md)               | Wire format, messages and error codes, session rules, recovery, chunking, awareness and presence state, end-to-end encrypted rooms, room tokens and origins, relay configuration and limits, documents in the web app, compaction |
| [docs/benchmarks.md](docs/benchmarks.md)           | The own CRDT against Yjs (results, what is measured, traces, reading the numbers, how to reproduce) and the sync protocol: payload against full state, time to converge after reconnect, convergence fuzzing                      |
| [docs/ot-vs-crdt.md](docs/ot-vs-crdt.md)           | The OT implementation, the simulated network, measured scenario results, using the runner                                                                                                                                         |
| [docs/observability.md](docs/observability.md)     | Relay metrics, traces and logs, the observability stack and its configuration, the demo load profile                                                                                                                              |
| [docs/STATUS.md](docs/STATUS.md)                   | Phase and module overview and what each finished phase and module contains                                                                                                                                                        |
| [ADR 0001](docs/adr/0001-crdt-over-ot.md)          | Use a CRDT, not operational transformation                                                                                                                                                                                        |
| [ADR 0002](docs/adr/0002-custom-sync-provider.md)  | Write a custom sync provider and protocol                                                                                                                                                                                         |
| [ADR 0003](docs/adr/0003-single-relay-instance.md) | One relay instance per database                                                                                                                                                                                                   |
| [ADR 0004](docs/adr/0004-own-crdt-fugue.md)        | Own sequence CRDT: Fugue in Rust, compiled to WebAssembly                                                                                                                                                                         |
| [ADR 0005](docs/adr/0005-end-to-end-encryption.md) | End-to-end encrypted documents: keys, envelopes, the append-only ciphertext log, rotation, defaults, what still leaks                                                                                                             |

## Contributing

This is a personal portfolio project and is not open for outside contributions at the moment; issues and suggestions are welcome. The workflow is one branch per change, small focused commits, and green CI before merge.

## License

Released under the [MIT License](LICENSE).
