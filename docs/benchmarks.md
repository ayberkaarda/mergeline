# Benchmarks

The own CRDT (`crates/mergeline-crdt`, compiled to WebAssembly through
`packages/crdt-wasm`) against [Yjs](https://github.com/yjs/yjs) on two editing traces.

The app's **Benchmark** page (`/benchmark`) shows this run as cards, a cumulative replay-time
chart and every run, read from [`packages/crdt-wasm/bench/results.json`](../packages/crdt-wasm/bench/results.json),
the harness output with machine and date. It can also run a smaller synthetic trace (20,000
edits) against both engines in a Web Worker of the visitor's browser; those numbers are shown
separately and labelled as that browser's run.

## Results

Run on 2026-12-19. Machine: AMD Ryzen 5 7600 (6 cores, 12 threads), 31 GiB RAM, Windows 11 Pro;
Node v22.23.2; rustc 1.99.1 (release profile, LTO); wasm-bindgen 0.2.130; Yjs 13.6.33.

| Trace           | Implementation        |     Ops | Local ops/s | Remote ops/s | Load state | Encoded state | Sum of per-op updates |                       Memory |
| --------------- | --------------------- | ------: | ----------: | -----------: | ---------: | ------------: | --------------------: | ---------------------------: |
| synthetic       | mergeline-crdt (Wasm) | 100,000 |   1,378,379 |    1,948,786 |    12.1 ms |     371.5 KiB |           1,541.7 KiB |  6.4 MiB linear + 0.1 MiB JS |
| synthetic       | Yjs                   | 100,000 |     175,785 |      266,420 |    11.1 ms |     242.7 KiB |           1,540.7 KiB |                   5.1 MiB JS |
| automerge-paper | mergeline-crdt (Wasm) | 259,778 |   1,468,137 |    2,005,543 |     9.3 ms |     266.6 KiB |           3,655.6 KiB | 12.4 MiB linear + 0.1 MiB JS |
| automerge-paper | Yjs                   | 259,778 |     179,014 |      277,919 |     4.8 ms |     218.2 KiB |           3,739.1 KiB |                   3.4 MiB JS |

## What is measured

- **Local ops/s**: replaying every patch of the trace into one replica. Each edit produces an
  encoded update, as it would in a synced editor: the Wasm document returns one from every edit,
  and the Yjs document has an `update` listener attached, which makes it encode one update per
  transaction.
- **Remote ops/s**: applying every per-edit update, in order, to a second replica. Receivers only
  integrate: the Yjs receiver has no listener and the Wasm receiver uses `applyUpdateQuiet`, so
  neither re-encodes what it accepted. The Wasm receiver still validates every update (origins,
  conflicting payloads) before changing anything.
- **Load state**: applying the whole document, encoded as one update, to an empty replica.
- **Encoded state**: size of that whole-document update.
- **Sum of per-op updates**: total bytes a peer receives when it gets every edit live.
- **Memory**: growth after one replay in a fresh process, with only the document kept alive. For
  the WebAssembly CRDT this is the growth of linear memory, which is a high-water mark (it includes
  the slack left behind by vector reallocations) plus the JavaScript heap; for Yjs it is the
  JavaScript heap after a forced garbage collection. The two methods differ, so the figures are
  not a like-for-like comparison; the benchmark page shows each with its method and no ratio.

Times are the median of 5 runs (synthetic) or 3 runs (automerge-paper); each implementation and
trace runs in its own Node process. Both implementations reproduce the trace's final text on the
editing replica, on the remote replica and on the loaded replica, which the harness checks.

## Traces

- **synthetic**: 100,000 seeded edits from a cursor that mostly types single letters (sometimes
  whole words), backspaces, occasionally jumps to a random place, and sometimes deletes a range
  of up to 20 characters.
- **automerge-paper**: the character-by-character editing trace of writing a LaTeX paper,
  182,315 inserts and 77,463 deletes. Recorded by Martin Kleppmann for
  [automerge-perf](https://github.com/automerge/automerge-perf) and taken from
  [josephg/editing-traces](https://github.com/josephg/editing-traces), licensed under
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The harness downloads it on first use,
  pinned to a commit and checked against a SHA-256 hash; it is not stored in this repository.

## Reading the numbers

- Throughput is where the WebAssembly CRDT wins: about 8x on local edits and 7x when applying
  remote updates. An edit is a chunk lookup and a short array insert in linear memory,
  with no per-item JavaScript objects.
- Loading a whole document in one update is not faster: Yjs integrates a run of characters as one
  item, while this CRDT integrates and validates each code unit, so Yjs loads the paper trace in
  about half the time.
- Yjs stores runs of consecutive characters as one item; this CRDT stores one item per UTF-16
  code unit (24 bytes each, plus the per-replica index). On the long paper trace that costs
  memory. Run-length items are the obvious next step.
- Yjs drops the content of deleted characters from encoded state; this CRDT keeps it, so the
  encoded state is larger when many characters were deleted. Per-edit updates are the same size.

## Reproduce

Requirements: Node 22, pnpm, the Rust toolchain from `rust-toolchain.toml` (it pulls in the
`wasm32-unknown-unknown` target) and `wasm-bindgen-cli` at the version of the `wasm-bindgen`
crate in `Cargo.lock`:

```sh
cargo install wasm-bindgen-cli --version 0.2.130 --locked
pnpm install
pnpm --filter @mergeline/crdt-wasm bench           # prints the table
pnpm --filter @mergeline/crdt-wasm bench:publish   # also rewrites bench/results.json
```

The harness (`packages/crdt-wasm/bench/run.mjs`) builds the WebAssembly module, runs every
combination and prints the table above with a description of the machine it ran on. With
`bench:publish` it also writes every run, the cumulative replay time of each median run and the
machine and date to `bench/results.json`, which the Benchmark page reads; the table above is the
same run.

## Sync protocol

Measured with `pnpm --filter @mergeline/relay bench` (`apps/relay/bench/sync-bench.ts`) on the
machine above, Node v22.23.2, Yjs 13.6.33. Documents are built by simulated typing into the same
rich-text structure the editor uses (paragraphs of `Y.XmlText`), one keystroke per transaction
with occasional typos.

### Sync payload versus full state

Bytes the provider puts on the wire for one edit (the Update frames, protocol header included)
against the frame that would carry the whole document state. Every row starts from its own copy of
the same document, so the full-state column is the state the edit was made on. Client ids are
fixed 32-bit numbers, the size real Yjs clients use.

| Document      | Edit                 | Sync payload | Full state | Ratio |
| ------------- | -------------------- | -----------: | ---------: | ----: |
| 1,000 chars   | one keystroke        |         24 B |    1.9 KiB |   80x |
| 1,000 chars   | a word, 6 keystrokes |        144 B |    1.9 KiB |   13x |
| 1,000 chars   | paste 1 KiB          |       1056 B |    1.9 KiB |    2x |
| 1,000 chars   | delete 200 chars     |         39 B |    1.9 KiB |   49x |
| 1,000 chars   | bold a word          |         64 B |    1.9 KiB |   30x |
| 10,000 chars  | one keystroke        |         24 B |   17.6 KiB |  752x |
| 10,000 chars  | a word, 6 keystrokes |        144 B |   17.6 KiB |  125x |
| 10,000 chars  | paste 1 KiB          |       1049 B |   17.6 KiB |   17x |
| 10,000 chars  | delete 200 chars     |         25 B |   17.6 KiB |  722x |
| 10,000 chars  | bold a word          |         57 B |   17.6 KiB |  317x |
| 100,000 chars | one keystroke        |         26 B |  187.6 KiB | 7389x |
| 100,000 chars | a word, 6 keystrokes |        156 B |  187.6 KiB | 1231x |
| 100,000 chars | paste 1 KiB          |       1051 B |  187.6 KiB |  183x |
| 100,000 chars | delete 200 chars     |         56 B |  187.6 KiB | 3430x |
| 100,000 chars | bold a word          |         61 B |  187.6 KiB | 3149x |

A keystroke costs about 25 bytes whatever the document size, and a word typed key by key six
times that; sending the state instead grows linearly with the document. A paste costs roughly its
own length. A deletion is encoded as ranges of deleted ids, so its size depends on how many
separate items the deleted span covers, not on how many characters it removes.

### Time to converge after reconnect

Two clients share a document of about 10,000 characters. Client A goes offline, both type, A
reconnects; the clock runs from `connect()` until A is synced, nothing is left unacknowledged
and both documents are identical. 200 reconnects per row; the document keeps the offline edits,
so it grows over the run. "Handshake bytes" are all frames A sent and received during the
reconnect (Hello, Diff, the catch-up Update, Acks); "full state both ways" is what sending each
replica's whole document, as it was just before the reconnect, would have cost.

| Transport                     | Offline edits (A + B) |      p50 |      p95 | Handshake bytes | Full state both ways |
| ----------------------------- | --------------------- | -------: | -------: | --------------: | -------------------: |
| WebSocket + SQLite (loopback) | 20 + 20 keystrokes    |   2.2 ms |   3.0 ms |         3.3 KiB |             52.9 KiB |
| WebSocket + SQLite (loopback) | 200 + 200 keystrokes  |   3.2 ms |   5.1 ms |        13.2 KiB |            185.2 KiB |
| in-memory link, 20 ms one way | 20 + 20 keystrokes    | 119.8 ms | 120.4 ms |         3.3 KiB |             52.9 KiB |
| in-memory link, 20 ms one way | 200 + 200 keystrokes  | 120.9 ms | 123.1 ms |        13.2 KiB |            185.2 KiB |

Over loopback the reconnect is a few milliseconds of CPU: token check, Diff encoding, one SQLite
append and the broadcast. With a 40 ms round trip it settles at three round trips (connect,
Hello to Diff, catch-up Update to Ack), about 120 ms, independent of how much was edited offline.

### Convergence fuzzing

`packages/sync/src/convergence.fuzz.test.ts` runs 2 to 4 replicas (each a `SyncProvider` on its
own `SimulatedLink` to one `RoomHost` over a `MemoryUpdateLog`) through seeded random scenarios:
inserts and deletes in a `Y.Text` and in a rich-text `Y.XmlFragment` (paragraphs, formatting,
emoji), single-replica cuts and heals, latency and jitter changes, 2 to 10 % packet loss on half
the seeds, everyone dropping off so the room is evicted and compacted, and relay restarts on the
same storage. After healing, every replica must reach the same state: equal state vectors,
equal normalized delete sets and equal content, with no structs or deletions left pending. Equal
content alone would miss two replicas that deleted different copies of the same character. Then
every replica edits once more and they must converge again, a late joiner served from the relay
must match, and the stored snapshot plus log must replay to exactly the state saved before
teardown. `packages/sync/src/convergence-oracle.test.ts` shows that this check rejects divergent
delete sets, truncated replays and pending buffers.

The first seeds (8 by default, `FUZZ_SEALED_SEEDS`) also run against end-to-end encrypted rooms:
the relay then stores ciphertext only and the clients compact the log with encrypted snapshots.
WebCrypto finishes outside the simulated clock and nonces are random, so those runs do not replay
bit for bit, but they must converge under the same checks.

The test runs on a simulated clock (Vitest fake timers), and every random choice comes from the
seed: edits, network conditions, Yjs client ids and reconnect jitter. A seed therefore replays
exactly, which a test checks by running one seed twice. Convergence times below are simulated
milliseconds; wall time is the whole run.

| Run                         | Seeds |    Ops | Partitions | Evictions (compactions) | Relay restarts | Frames dropped | Converge after heal p50 / p95 / max (simulated) | Wall time |
| --------------------------- | ----: | -----: | ---------: | ----------------------: | -------------: | -------------: | ----------------------------------------------- | --------: |
| Pull requests (`pnpm test`) |    24 |  1,678 |        108 |                 25 (44) |             17 |             69 | 120 / 460 / 560 ms                              |     0.3 s |
| Sweep (seeds 1000-1999)     | 1,000 | 68,829 |      4,578 |             794 (1,501) |            679 |          1,896 | 105 / 425 / 580 ms                              |     4.5 s |

Evictions count rooms that were resident when everyone dropped off; compactions are the snapshots
actually written, on eviction and on relay shutdown. Convergence time is dominated by the
reconnect backoff (5 to 60 ms in the test) and the periodic resync (300 ms) that repairs a final
update lost on the link. The nightly workflow (`.github/workflows/fuzz.yml`) runs 1,000 new seeds
per night.

The fuzzer found one real defect on its first sweep: when the room document held updates whose
dependencies were missing, the relay rebuilt its staging copy by decoding Yjs's pending buffers
as V1 updates, while Yjs keeps them in the V2 encoding. Depending on the shape this dropped the
pending data or threw, and a throw while loading a room made the document unloadable until the
relay was restarted. The staging copy now decodes them as V2, with a regression test in
`packages/sync/src/server.test.ts`.

```sh
pnpm --filter @mergeline/sync test:fuzz                        # 24 seeds
FUZZ_SEEDS=1000 FUZZ_SEED_START=5000 pnpm --filter @mergeline/sync test:fuzz
FUZZ_SEEDS=1 FUZZ_SEED_START=1234 pnpm --filter @mergeline/sync test:fuzz   # replay one seed
```
