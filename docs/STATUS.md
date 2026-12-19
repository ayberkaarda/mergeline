# Status

| Field          | Value                                  |
| -------------- | -------------------------------------- |
| Current phase  | Done: every phase and module is merged |
| Open PR        | None                                   |
| Last CI result | Green on `main`                        |
| Next step      | None; maintenance only                 |

## Phases

| Phase | Scope                                  | State |
| ----- | -------------------------------------- | ----- |
| P0    | Workspace, web app, relay, Compose, CI | Done  |
| P1    | Local-only editor                      | Done  |
| P2    | Sync protocol and relay                | Done  |
| P3    | Lab page                               | Done  |
| P4    | Inspector                              | Done  |
| P5    | Hardening and observability            | Done  |

## Modules

| Module | Scope                                                | State |
| ------ | ---------------------------------------------------- | ----- |
| M1     | Own FugueMax CRDT in Rust, compiled to WebAssembly   | Done  |
| M6     | OT engine, scenario runner and OT vs CRDT comparison | Done  |
| M2     | Timeline scrubber                                    | Done  |
| M3     | Presence: names, colours, carets and selections      | Done  |
| M6b    | OT vs CRDT page in the web app                       | Done  |
| M1b    | Mergeline CRDT as a lab engine, benchmark page       | Done  |
| M4     | End-to-end encryption                                | Done  |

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

## P4 — Inspector

- Docked under the lab: tabs Op log · Items · Clocks · Delete set, and a Follow control (a radio
  group: A, B, … or Relay) that picks whose state is shown. With three or four clients it starts
  as a 40 px bar that expands.
- Everything is read from the documents, never mocked. Each client's updates are decoded as they
  are made or received, and the relay's as it commits them, into a bounded op log (newest 500
  rows per party, runs of typing folded into one row, content previews cut at 160 characters with
  the full clock range kept): client, clock range, insert or delete, content, left and right
  origins, and whether the relay's state holds it yet (`on relay`, not a protocol Ack: another
  client may have brought the same deletion there first).
- Relay rows list what each update changed in the relay's state, read in the transaction before
  Yjs collects deleted content, so a reconnecting client's replayed delete set adds only the
  ranges that are new. Delete sets do not name the deleter: a deletion row names its author only
  for a client's own deletions; at the relay it names the sending client as `from`.
- Recording goes on while the dock is collapsed, because rows (times, senders, cable events)
  cannot be rebuilt later; the cost is one decode per update into the bounded log. A reset bumps
  a generation, so an append that finishes after a reset (or a StrictMode remount) is ignored.
- Items: the struct store walked in document order, tombstones included, with each run's id,
  origins and author. Lab clients keep deleted content (no garbage collection) so tombstones show
  their text; the relay collects it and keeps only ids and lengths.
- Decisive item: two text items with the same parent, the same left origin and the same right
  origin, made by different clients, compete for one position, and only the client id ordered
  them (`1873 < 4120 → A left of B`). The origins belong to a run's first unit, so the card claims
  only the first units (`A:110`, `B:0`) were concurrent; the rest of each run was typed after its
  own first unit, possibly after the other side had arrived. Only text items shown in the Items
  tab are considered. A deleted decisive item keeps its tombstone look and label next to the
  decisive ring.
- Clocks: every party's state vector with deficits against the union, and a two-way comparison
  with the followed party (`lacks A:110–116`, `has B:0–9 that Client A lacks`). Equal vectors are
  `same state` only when the delete sets match too; otherwise `same clocks` with the deletions
  one side lacks. Delete set: the followed party's deleted ranges with their content where it is
  kept.
- The dock redraws at most once per animation frame and does nothing while collapsed. Derived
  state (item walk and ties, state vector, delete ranges, tombstones) is cached per document until
  that party changes; the item walk runs only for the Op log and Items tabs (other tabs count
  items without building the list), and the tie detector looks origins up through an index. After
  expanding or collapsing, focus moves to the selected tab or to Expand. New op-log rows fade from
  the accent tint over 900 ms (instant with reduced motion).
- Code: `packages/inspector` (op-log decoding and ring buffer, item walker, tie detector, clock
  and delete-set helpers), `apps/web/src/lab/inspector/recorder.ts` (per-party recording and the
  relay mirror), `apps/web/src/lab/Inspector.tsx` (the dock).
- Tests: item walker, tie detector (the same-sentence scenario with ids 1873 and 4120, three-way
  ties, inserts that had seen each other, split runs, a run that grew after the other side
  arrived, element ties left out), op-log decoding, folding and preview cap, stored text with
  escapes, transaction deltas, ring buffer, clock and delete-set deltas, code-point clipping,
  recorder (relay replay attribution, stale append after reset, derived-state cache), lab session
  (seed logged once after a remount, reconnecting client not credited with earlier deletions);
  Playwright: the decisive card after the same-sentence scenario, after B types on at the end of
  its run and after the decisive run is deleted, Follow changing the clock comparison, an offline
  deletion (same clocks, not same state), the four-client bar expanding with focus restored.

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

## M1 — Own CRDT in Rust and WebAssembly

- `crates/mergeline-crdt`: FugueMax sequence CRDT with no dependencies and
  `unsafe_code = "forbid"` ([ADR 0004](adr/0004-own-crdt-fugue.md)). One item per UTF-16 code
  unit, ids `(replica, counter)` with dense counters, left and right origins, tombstones.
- Causal delivery: an insert run waits for its predecessor and both origins, a delete for its
  target; a waiting run is filed under the one item it still needs, so out-of-order delivery
  costs `O(n log n)`. Applying an update twice changes nothing. Updates that reference themselves
  or reuse known ids with different content are refused before anything changes; the buffer of
  waiting parts is capped.
- Sync through state vectors; encoding with LEB128 varints, a replica table, runs of inserts as
  one entry and delete sets as ranges; the decoder bounds every count and rejects malformed data
  without panicking. Document order in chunks of at most 512 items with a cursor.
- `crates/mergeline-crdt-wasm` (`wasm-bindgen` bindings) and `packages/crdt-wasm` (`WasmTextDoc`,
  random 32-bit replica ids, the benchmark harness). The module is built in CI and by `pnpm test`
  when the toolchain is present; it is not committed.
- Benchmark against Yjs 13.6.33 on a synthetic and the automerge-paper trace: 7 to 8x the
  throughput for local edits and remote updates, slower whole-document loads and more memory
  ([benchmarks.md](benchmarks.md)).
- Tests: property tests with up to five replicas, random delivery order with duplicates or sync
  through state vectors only, checked item for item against a naive FugueMax reference;
  robustness tests for hostile and malformed updates; Vitest for the wrapper on the WebAssembly
  build. CI runs `cargo fmt`, `clippy` (also for `wasm32-unknown-unknown`), `cargo test` and the
  WebAssembly tests with the build required.

## M6 — OT engine and OT vs CRDT comparison

- `packages/ot`: text operations (`retain`, `insert`, `delete`) with `apply`, `compose`,
  `invert` and `transform` on a canonical form; a server with one linear history that transforms
  each submission against what it missed, deduplicates resubmissions per session and keeps frozen
  copies of accepted operations; the three-state Jupiter / ot.js client; reconnect with catch-up;
  a binary codec with the sync protocol's varints.
- A simulated network on a virtual clock (cables, latency, jitter, loss, outages, peer links for
  the CRDT) and a scenario runner that plays the same clients, links, edit script and outages
  against OT and against Yjs with Mergeline's handshake. `compareScenario` reports convergence
  time, messages, bytes, transforms, connections and dropped frames; five built-in scenarios
  ([ot-vs-crdt.md](ot-vs-crdt.md)).
- Tests: TP1, compose and invert with fast-check (2,000 cases each); 300 lossless and 100 lossy
  OT runs and 100 lossless and 100 lossy CRDT runs with offline periods, a server outage and a
  peer link, each converging with an oracle that checks every inserted character survives
  exactly once; determinism per seed.

## M2 — Timeline scrubber

- The lab records every client's own updates whole, in the order they were made, with time and
  author, cable cuts per client id, clients leaving, and when each update reached the relay from
  that client; "Open in timeline" hands the recording to `/timeline`. The handed-over copy is a
  versioned, validated format in session storage; a recording too large for it is kept in memory
  only (the page says so) and the stale stored one is removed.
- The replay applies the recorded updates one by one at their own times, so no position has
  pending structs; runs of typing or erasing are grouped into operations only for stepping and
  the side card. Checkpoints every 64 updates sit in a byte budget and are rebuilt when dropped.
  Text is underlined in its author's colour with bold and italic kept, deleted text is struck
  through with its deleter (units that went with a deleted block are credited to whoever deleted
  the block), and the operation at the playhead is flagged and named in a side card with its id
  range, content, origins, how much of it is replayed and when it reached the relay.
- Scrubber: one lane per client with a tick per operation, hatched offline spans, dashed sync
  lines, lime playhead, later ticks at 35 % opacity; play and pause at 1×, 4× or 16×, step by
  operation or by sync; the lanes are a `slider` over the recording's time (arrow keys, Page
  Up/Down, Home, End, Space) and take pointer scrubbing. Playback is disabled for an empty
  recording. A point can be saved as a new document; a failed save leaves no document behind.
- Tests: every position of four lab scenarios and a fuzzed lossy run equal to the states a union
  of the clients' documents went through live (witnessed apart from the recorder), with recorded
  times matching and no pending structs, under a small checkpoint budget; same for a 400-update
  random history; keystroke-by-keystroke replay of a typing run; updates of one millisecond in
  recording order; delivery of an offline deletion someone else already made; offline spans per
  client closed when the client leaves; grouping; cascaded deletions both ways; bold and italic;
  stored-format validation and quota handling; a 200,000-update history and a 200,000-unit
  deletion; a 5,000-update performance check. Playwright: keyboard and pointer scrubbing, hiding
  deleted text, saving a point, play and pause, stepping to one sync and through two syncs at
  their times, the empty state.

## M3 — Presence

- Each browser has a stored identity (name and one of the four replica colours), created as
  `Guest NNNN` on first use and changed from its own face in the doc toolbar. A name is sent when
  it is committed (Enter, leaving the field, closing the form) and Escape discards it; the form
  says the name shows on every document opened in this browser. Tabs of the profile re-read the
  stored identity on every change, storage event and resubscription, so they agree on the last
  write. It travels in the awareness `user` field as `{ name, color }`.
- Received states are validated before they reach the page: names lose control, format and
  invisible characters and are cut to 32 code points (blank names fall back to the guest name),
  colours only select one of the four palette slots, remote cursors must be well-formed relative
  positions, and nothing remote is written as markup or style. The editor's default caret and
  selection builders follow the same rule; the cursor plugin publishes only `cursor`.
- Remote carets with a name flag and selections in the collaborator's colour; the flag fades
  after 3 s without movement (instantly with reduced motion) and is updated in place on a
  rename. Carets are `aria-hidden` decorations and nothing is announced while people type.
- Presence faces in the doc toolbar: collaborators by name, `+N` past three, and "you" last;
  the collaborators' faces are a button that opens a list of full names (keyboard and touch).
  The group's accessible name and the "others online" pill count the same validated list.
- The local state is withdrawn on `pagehide` and when the document closes; offline, remote
  states and clocks are dropped; a state not renewed for 30 s loses its face and caret at that
  moment and gets them back with the next renewal. The lab panes draw carets through the same
  renderer, in the lab colours.
- Relay: awareness messages are validated whole before anything is applied, states are limited
  to 4 KiB, each connection has a rate budget past which updates are coalesced, clocks of removed
  clients are kept for 60 s and at most 256 per room, and a reconnecting client's claim on an id
  its half-open previous connection still owns is applied once that id is released (see
  [protocol.md](protocol.md#awareness)).
- Tests: Vitest for name cleaning (invisible-only names), colour mapping, cursor validation,
  safe default builders, the outbound state, expiry and renewal under a simulated clock, editor
  autofocus, identity storage (cross-tab races, late events, resubscription), caret idle and
  in-place updates, faces, the people list and the identity form; relay tests for size limits,
  partial payloads, rate budget, metadata retention and ownership recovery (close, withdrawal and
  timeout). Playwright with two browser profiles for names, carets, selection, rename and colour
  change, departure on close and on going offline, plus two tabs of one profile renaming at once,
  document switches, `pagehide`/`pageshow` and expiry under a controlled clock.

## M6b — OT vs CRDT page

- `/compare` (nav "OT vs CRDT") runs a scenario through `@mergeline/ot`'s OT engine and through
  Yjs on the same simulated network, in the browser, with `compareScenario`. Nothing on the page
  is typed in by hand: the steps, texts and table come from that run. A run takes a few
  milliseconds, so it happens on the main thread.
- Scenario picker: the five built-in scenarios and "Random" with a seed (a radio group: one tab
  stop, arrow keys, Home and End). The choice and the seed are kept in the query string, so a
  link reproduces the run.
- Two columns, one per engine, list the run as numbered steps with op notation (`ins(10,"very ")`,
  `del(4,12)`, `T(ins(10,"very "), r1) = ins(4,"very ") → r2` for a server transform), the frames
  each step sent, and the virtual time. Each column ends with a result box: the text on every
  replica, or each client's and the server's text when they differ, and when the run converged.
- A step control (previous, next, a slider over the moments of both runs, Replay) reveals both
  columns up to the same virtual time; the result boxes then show the texts at that moment.
- The table below lists messages, bytes, server transforms and operations, client transforms,
  connections, dropped frames, when each run converged and whether the final texts match.
- The OT engine now records the operation it applied (and the one it received, when it had to be
  transformed) and the revision on its timeline events; edit events carry their position.
- Tests: Vitest for op notation, step building (every event and every frame accounted for once,
  in time order), replica texts at any moment against the run's final texts and checkpoints, the
  table against `RunResult`, seed parsing and determinism per seed. Playwright: the table against
  `compareScenario` for every scenario and for a seed before and after a reload, keyboard use of
  the picker, stepping both columns in sync.

## M1b — Mergeline CRDT in the lab, benchmark page

- The lab has an engine switch, **Yjs | Mergeline CRDT** (kept in the address as
  `/lab?engine=mergeline`). On the Mergeline engine every client is its own WebAssembly replica
  (`WasmTextDoc`) in a plain text field; the same scenarios, simulated links (latency, jitter,
  loss, cable cuts), fuzzer and convergence badge run on it. A note under the toolbar says what
  the engine leaves out: formatting, blocks, undo, presence carets and the timeline. The main
  editor stays on Yjs.
- Sync goes through an in-page relay for the CRDT's own update and state-vector bytes, carried in
  the same Hello, Diff, Update and Ack frames as the Yjs relay, so the relay lane and packet
  counts read the same. Edits made offline go out as one catch-up update after the next
  handshake; a periodic handshake repairs lost frames, deletions included; an acknowledgement
  clears only the update it names. Diffs and updates that cannot be read or applied leave the
  client unsynced until a later handshake succeeds.
- Convergence compares a canonical state of each replica (its state vector and every item in
  document order with its id, origins, deleted flag and content) across the clients and the
  relay's copy, and needs no buffered update part anywhere.
- The inspector reads the WebAssembly document: Items lists runs with ids, left and right origins
  and tombstones per client or the relay, Clocks lists every party's state vector with deficits.
  Op log and Delete set read Yjs internals and are not offered on this engine, which the panel
  says.
- `/benchmark` (nav "Benchmark") shows the published run of the Node harness from
  `packages/crdt-wasm/bench/results.json` (written by `bench:publish` with machine and date):
  throughput and encoded size cards with Mergeline against Yjs bars and a one-line verdict, a
  memory card that names each engine's measurement method and draws no verdict, a cumulative
  replay-time chart with a data table, every run, and all measurements. **Run in this browser**
  replays a 20,000-edit synthetic trace against both engines in a Web Worker, the engines taking
  turns in alternating order, and shows those numbers separately, labelled with the browser and
  time; a run too short for the browser's clock gets no rate.
- The web image builds the WebAssembly module in its own stage (pinned Rust and a checksummed
  `wasm-bindgen` release); CI builds it for the Playwright job and runs the lab engine and
  benchmark unit tests on it in the Rust job. A checkout without the Rust toolchain still builds
  and runs; the engine switch then says the module is not included.
- Tests: Vitest for the engine adapter (every lab scenario converges with every client equal to
  the relay's copy, ten fuzz seeds with cuts and packet loss, a late joiner, an offline catch-up,
  a quiet relay lane when nothing changes, a deletion only the relay holds, the canonical state),
  the sync client and relay driven frame by frame (a dropped deletion followed by an acknowledged
  insertion, a deletion without a queue entry, duplicated and reordered frames, a lost
  dependency, clients buffering different parts after their author left, malformed Diffs and
  updates), the text field binding, the update and state-vector decoders and plain-text helpers,
  results parsing and derived numbers, worker messages and the in-browser runner, and the lab
  and benchmark pages in a build without the module. Playwright: the same-sentence scenario to
  Converged on both engines, typing across a cut on the Mergeline engine, the benchmark page's
  published numbers and a finished run in the browser (the module-dependent tests require it
  when `MERGELINE_REQUIRE_WASM=1`, as in CI), and the not-included messages in a build without
  the module.

## M4 — End-to-end encryption

- Design: [ADR 0005](adr/0005-end-to-end-encryption.md); wire format in
  [protocol.md](protocol.md#end-to-end-encrypted-rooms).
- Per-document 256-bit secret in the share link's fragment (`#k=`); HKDF-SHA-256 (salt = document
  id) derives a non-extractable AES-GCM-256 key, an access proof (the relay stores its SHA-256)
  and a fingerprint. Envelopes with random 96-bit nonces and AAD binding document id, protocol
  version, kind, key epoch and the snapshot sequence or presence client id and clock; updates
  carry a sender id and counter inside the ciphertext, and replays are dropped.
- Relay: encrypted rooms are claimed by the first `SealedHello` on an empty document; plain
  Hellos get `KeyRequired`, wrong keys `KeyRejected`. It stores an append-only ciphertext log,
  checks envelope headers and every existing limit, and refuses presence states that are not
  sealed. Compaction moves to the clients (`SealedSnapshot`); rotation (`Rotate`) replaces key,
  snapshot and log in one transaction and closes every other connection. New `room_key` table
  (SQLite and Postgres).
- Provider: sequence-number handshake instead of state vectors, ordered asynchronous decryption,
  gap detection, client-side compaction, `rotateKey`, a `locked` state that stops reconnecting.
- Web app: new documents are encrypted by default, existing ones stay plain. Keys live in
  IndexedDB (`mergeline-keys`), the fragment is removed from the address bar at startup,
  `Referrer-Policy: no-referrer`. Lock badge in the doc toolbar and lock icons in the list; Share
  dialog with the link (base dimmed, key in `ink-1`), Copy link, fingerprint, Rotate key with a
  confirmation and its consequences, and the lost-key footer; a locked state for links without a
  key or with a rotated one, where a full link or key can be pasted.
- Tests: Vitest for envelopes (round trip, nonce uniqueness over 500 seals, every tampered byte,
  other document, kind, epoch, sequence, client id or clock, wrong key), the codec, the room host
  (malformed frames, claiming, snapshots, rotations), providers over simulated links (convergence
  with no plaintext in any frame or stored byte, late join from a client snapshot, relay restart,
  locks, rotation, replay), the convergence fuzz over encrypted rooms (8 seeds in CI), storage
  and WebSocket integration against SQLite and Postgres (no plaintext in stored bytes).
  Playwright: two browsers share a link and converge with no plaintext or name in any relay
  frame, a link without its key shows the locked state and unlocks with the full link, rotating
  locks out the connected collaborator and the old link while the new link opens everything.
