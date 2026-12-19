# Benchmarks

The own CRDT (`crates/mergeline-crdt`, compiled to WebAssembly through
`packages/crdt-wasm`) against [Yjs](https://github.com/yjs/yjs) on two editing traces.

## Results

Machine: AMD Ryzen 5 7600 (6 cores), 31 GiB RAM, Windows 11; Node v22.23.2;
rustc 1.99.1 (release profile, LTO); wasm-bindgen 0.2.130; Yjs 13.6.33.

| Trace           | Implementation        |     Ops | Local ops/s | Remote ops/s | Load state | Encoded state | Sum of per-op updates |                       Memory |
| --------------- | --------------------- | ------: | ----------: | -----------: | ---------: | ------------: | --------------------: | ---------------------------: |
| synthetic       | mergeline-crdt (Wasm) | 100,000 |   1,419,499 |    1,886,365 |    12.2 ms |     371.5 KiB |           1,541.7 KiB |  6.4 MiB linear + 0.1 MiB JS |
| synthetic       | Yjs                   | 100,000 |     175,890 |      266,513 |    10.7 ms |     242.7 KiB |           1,540.7 KiB |                   5.7 MiB JS |
| automerge-paper | mergeline-crdt (Wasm) | 259,778 |   1,514,775 |    1,969,671 |     9.5 ms |     266.6 KiB |           3,655.6 KiB | 12.4 MiB linear + 0.1 MiB JS |
| automerge-paper | Yjs                   | 259,778 |     159,226 |      231,748 |     4.9 ms |     218.2 KiB |           3,739.1 KiB |                   3.7 MiB JS |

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
  JavaScript heap after a forced garbage collection.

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

- Throughput is where the WebAssembly CRDT wins: about 9x on local edits and 7 to 8.5x when
  applying remote updates. An edit is a chunk lookup and a short array insert in linear memory,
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
pnpm --filter @mergeline/crdt-wasm bench
```

The harness (`packages/crdt-wasm/bench/run.mjs`) builds the WebAssembly module, runs every
combination and prints the table above with a description of the machine it ran on.
