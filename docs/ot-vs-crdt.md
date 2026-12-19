# OT vs CRDT

[ADR 0001](adr/0001-crdt-over-ot.md) chose a CRDT over operational transformation (OT). This page
backs that decision with measurements: `packages/ot` contains a small, complete OT system for plain
text with a central server, and a scenario runner that plays the same scripted edits, network cuts
and outages against OT and against Mergeline's CRDT (Yjs) on the same simulated network.

The web app's **OT vs CRDT** page (`/compare`) runs the same comparison in the browser: pick a
built-in scenario or a random seed, read both runs side by side as numbered steps with op notation,
step through them by virtual time and compare the measurements in a table. Every value on the page
comes from `compareScenario`; a link with `?scenario=random&seed=N` reproduces a run.

![OT vs CRDT page stepped into the server outage](images/app/compare-dark.png)

## What `packages/ot` implements

- **Operations** (`operation.ts`): a text operation is a list of `retain n`, `insert s` and
  `delete n` components that walks the whole document once. `apply`, `compose`, `invert` and
  `transform` are implemented on a canonical form (adjacent components merged, insert before
  delete).
- **Transform** returns `[a', b']` with `apply(apply(s, a), b') === apply(apply(s, b), a')`
  (property TP1). When both sides insert at the same position the site with the smaller id goes
  first, on the server and on every client.
- **Server** (`server.ts`): one linear history. Revision `n` is the document after the first `n`
  operations. A client submits an operation with the revision it was based on; the server
  transforms it against every history entry since then, appends it, acks it and broadcasts the
  transformed op. The server keeps frozen copies of accepted ops, so callers cannot alter the
  history afterwards. Resubmissions are recognised by `(site, session, seq)` and ignored; a
  client recreated from saved state gets a new session, so its restarted sequence numbers are
  never mistaken for duplicates.
- **Client** (`client.ts`): the Jupiter / ot.js three-state machine. `synchronized` →
  `awaiting-confirm` (one op in flight) → `awaiting-with-buffer` (later edits composed into one
  buffer). An incoming op is transformed against the in-flight op and the buffer (two transforms at
  most); the ack sends the buffer. A remote op is applied atomically: if it does not fit, the
  client's revision, state and text stay unchanged.
- **Reconnect**: the client sends `Hello { site, session, revision }`; the server replies with every op the
  client missed and `Welcome`. The client's own op in that catch-up counts as its ack; otherwise
  it resends its in-flight op, already transformed against the catch-up.
- **Wire format** (`codec.ts`): binary, with the same varints as Mergeline's sync protocol, so
  byte counts are comparable. Strings travel as UTF-16 code units (one byte each for ASCII), which
  is lossless for every JavaScript string: a byte-order mark or a lone surrogate keeps its length,
  and OT positions count code units.

TP1, compose and invert are property-tested with fast-check (2,000 random cases each). The random
multi-client runs are, exactly: 300 lossless and 100 lossy (3% of frames lost on every link) OT
runs, and 100 lossless and 100 lossy CRDT runs. Every run has 2–4 clients, 30 edits, random
latency and jitter, offline periods, one server outage, a link-condition change and a peer link.
Each run must converge with no pending work left, and an independent oracle checks the result:
every character in these runs is unique (half of them surrogate pairs), so the final text must
contain exactly the initial and inserted characters minus the deleted ones, each once.

TP1 is all a central server needs: since the server fixes one order, no client ever has to
transform two operations that were transformed along different paths, so the much harder TP2
property (needed for peer-to-peer OT) is not required. The tests also show a subtle consequence:
transforming a composed operation can break a tie differently from transforming its parts one by
one. Clients must send exactly the operation they transformed, which is why the buffer is one
composed op.

## The simulated network

`network.ts` models the lab's `SimulatedLink` (one cable per client with an on/off switch, latency,
jitter, loss, frame and byte counters) on a virtual clock, so a scenario runs synchronously and
gives the same timeline for the same seed. Like a WebSocket, a connection is either reliable and
ordered or broken: a lost frame resets it, the link retries after 50 ms, and both protocols
recover through their reconnect handshake. Message counts include only frames that went out; lost
frames and frames sent on an already broken connection are counted separately.

Every link has its own random stream derived from the scenario seed, so extra traffic on one link
does not change another link's jitter and loss. The two engines still send different numbers of
frames on the same link, so under jitter or loss they see different delivery times and loss
points; timings under impairment are comparable in distribution, not frame for frame.

Both engines see the same scenario: the same clients, links, edit script (positions are clamped to
each replica's current text) and outages. The CRDT engine syncs Yjs documents with Mergeline's
handshake from [the sync protocol](protocol.md): `Hello` carries the state vector, `Diff` returns
exactly what the client is missing plus the relay's state vector, the client sends back what the
relay is missing, live changes travel as `Update` and the relay acks them. Room tokens, awareness,
chunking and persistence are not modelled, so CRDT `Hello` frames are a little smaller than real
ones. Like real Yjs, each document gets a random 32-bit client id (drawn from the seeded stream),
because ids are written into every update and state vector as varints and small sequential ids
would make CRDT frames unrealistically small.

**Peer links.** A scenario can declare direct client-to-client links. Only the CRDT uses them, with
the same handshake and no acks: a CRDT replica can merge updates from anyone. OT with a central
server has no peer path, because only the server may decide the order. Mergeline itself syncs
through the relay; peer-to-peer transport is a separate optional module (M7). The links show what
the data model allows, not what the app ships today.

## Measured results

Produced by `compareScenario` for the built-in scenarios (`scenario.ts`). Times are virtual
milliseconds; "transforms" counts operation pairs.

| Scenario              | Engine | Converged at | Messages | Bytes | Server transforms | Client transforms |
| --------------------- | ------ | -----------: | -------: | ----: | ----------------: | ----------------: |
| Concurrent insert     | OT     |          840 |       16 |   174 |                 3 |                 4 |
|                       | CRDT   |          600 |       10 |   188 |                 0 |                 0 |
| Insert inside delete  | OT     |          600 |       10 |   102 |                 1 |                 1 |
|                       | CRDT   |          600 |       10 |   150 |                 0 |                 0 |
| Offline burst         | OT     |        3,040 |       63 |   850 |                 0 |                24 |
|                       | CRDT   |        2,880 |       68 | 1,345 |                 0 |                 0 |
| Server outage         | OT     |        3,550 |       36 |   431 |                 9 |                12 |
|                       | CRDT   |        3,450 |       42 |   910 |                 0 |                 0 |
| Jitter and 5% loss \* | OT     |          960 |       19 |   222 |                 2 |                 4 |
|                       | CRDT   |          719 |       25 |   429 |                 0 |                 0 |

\* Two frames were lost on each engine (21 and 27 attempted); each loss reset a connection.
Because the engines send different frames, they lose different ones and end with different (but
internally consistent) interleavings.

Both engines converge in every scenario and agree on the result where timing does not matter:
`Meet at the old new cafe.` (the smaller site id wins the tie in OT, the smaller client id in
Yjs) and `The very fox jumps.` (the insert inside the deleted range survives).

### Server-authoritative ordering

In OT the server's history _is_ the document: every operation gets a revision number, and a
client's op only becomes real when the server has transformed and acked it. Typing at the same
spot (`concurrent-insert`) costs the server 3 transforms and the clients 4; each is cheap, but each
is a place where the server and clients must make the same choice. The CRDT relay never transforms
anything: it merges and forwards updates whose position is fixed by character ids.

### Transform cost and who pays it

OT's work grows with concurrency: an op is transformed against everything that happened since its
base revision. In the ot.js design the client does most of that work. In `offline-burst`, client C
writes a paragraph offline while A and B keep editing; on reconnect C receives the 12 operations it
missed and transforms each against its pending op and its buffer (24 client transforms), then
submits its work as composed ops that the server applies without any transform. A server that accepted long offline histories directly would
instead pay `pending × missed` transforms.

The CRDT pays differently: larger messages (every Yjs update carries ids and origins; 1,345 vs 850
bytes in `offline-burst`) and metadata that stays in the document, in exchange for no transform
step at all.

### Offline behaviour

OT clients can keep typing offline (edits pile up in the buffer), but nothing reaches anyone until
the server is back. In `server-outage` the checkpoint taken during the outage shows three different
documents for OT: `Agenda: budget, `, `Agenda: hiring, ` and `Agenda: roadmap, `. With the CRDT, A
and B share a direct link and already show the same `Agenda: budget, hiring, `; only C, who has no
path to anyone, still differs. After the server returns both engines converge on
`Agenda: budget, hiring, roadmap, `.

### What Mergeline's CRDT does instead

- No central order: every replica merges whatever arrives, in any order and any number of times.
  The relay stores and forwards; it is a convenience, not an authority.
- Reconnect is one state-vector exchange (`Hello`/`Diff` and at most one `Update` back), whatever
  the length of the offline session. In `offline-burst` the relay sent C one diff and C sent back
  its whole offline paragraph as one update.
- Convergence is a property of the data type, so it can be fuzzed without a server in the loop.

## Using the runner

```ts
import { compareScenario, randomScenario, runScenario, scenarios } from '@mergeline/ot';

const { ot, crdt } = compareScenario(scenarios[0]!);
ot.timeline; // TimelineEvent[]: edit, queued, send, receive, transform, ack, connect, ...
// edits carry `index`; OT transform and receive events carry `op`, `original` and `revision`;
// every event has an `id`, and send and queued events name the event that caused them in `cause`
ot.converged; // all clients and the server ended with the same text
crdt.checkpoints; // texts captured by `checkpoint` steps

runScenario(randomScenario(42), 'ot');
```

Scenarios are plain data (`Scenario`): clients with link conditions, optional peer links and timed
steps (`insert`, `delete`, `type`, `offline`, `online`, `conditions`, `server-down`, `server-up`,
`checkpoint`).
