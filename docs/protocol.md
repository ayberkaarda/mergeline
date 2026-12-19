# Sync protocol

Mergeline clients keep a full Yjs document locally and exchange binary deltas with the relay over
one WebSocket per document: `ws(s)://<relay>/rooms/<docId>`. This page describes the wire format
and the session rules. The codec lives in `packages/sync/src/protocol.ts`, the client in
`packages/sync/src/provider.ts` and the relay side in `packages/sync/src/server.ts` (used by
`apps/relay`).

## Framing

Every WebSocket message is one binary frame:

| Offset | Size     | Field                                   |
| ------ | -------- | --------------------------------------- |
| 0      | 1 byte   | Protocol version, currently `1`         |
| 1      | 1 byte   | Message type                            |
| 2      | variable | Fields of that type, in the order below |

Fields use lib0 encodings:

- `uint`: unsigned LEB128 varint (7 bits per byte, high bit = continue). Values up to
  `Number.MAX_SAFE_INTEGER`.
- `string`: `uint` byte length followed by UTF-8 bytes.
- `bytes`: `uint` length followed by raw bytes.

A frame must contain exactly one message: unknown versions or types, truncated fields and trailing
bytes are rejected. Text frames are not part of the protocol; the relay closes the connection with
`1003`.

## Messages

| Type | Name      | Direction      | Fields                                                           |
| ---- | --------- | -------------- | ---------------------------------------------------------------- |
| 0    | Hello     | client → relay | `docId: string`, `token: string`, `stateVector: bytes`           |
| 1    | Diff      | relay → client | `update: bytes`, `stateVector: bytes`                            |
| 2    | Update    | both           | `ref: uint`, `update: bytes`                                     |
| 3    | Ack       | relay → client | `ref: uint`                                                      |
| 4    | Awareness | both           | `update: bytes`                                                  |
| 5    | Error     | relay → client | `code: uint`, `message: string`                                  |
| 6    | Chunk     | both           | `transferId: uint`, `index: uint`, `total: uint`, `bytes: bytes` |

- **Hello** opens a session (and may be repeated to resynchronise). `docId` must match the URL;
  `token` is the room token; `stateVector` is `Y.encodeStateVector(doc)`.
- **Diff** answers every Hello: `update = Y.encodeStateAsUpdate(relayDoc, clientStateVector)`, i.e.
  only what the client is missing, plus the relay's own state vector so the client can send back
  exactly what the relay is missing.
- **Update** carries a Yjs update. From a client, `ref` is a client-chosen, increasing id echoed in
  the Ack. From the relay, `ref` is the sequence number the update was stored under.
- **Ack** confirms that every client update up to `ref` is durably stored.
- **Awareness** carries a y-protocols awareness update (presence, cursors, online status).
- **Error** precedes a close initiated by the relay. The close code is `4000 + code`.
- **Chunk** carries one slice of a frame too large to send at once (see below).

Example: `Ack { ref: 5 }` is the three bytes `01 03 05`.

### Error codes

| Code | Name               | Meaning                                                      |
| ---- | ------------------ | ------------------------------------------------------------ |
| 1    | BadMessage         | Undecodable frame, malformed update, or message out of order |
| 2    | Unauthorized       | Missing, invalid, expired or foreign room token              |
| 3    | UnsupportedVersion | Unknown protocol version                                     |
| 4    | TooLarge           | Reassembled message over the size limit                      |
| 5    | Storage            | The relay could not load or persist the document             |
| 6    | Overloaded         | Too many messages or chunk transfers in flight               |
| 7    | HandshakeTimeout   | No Hello within the deadline (10 s by default)               |

## Session

```mermaid
sequenceDiagram
  participant C as Client
  participant R as Relay
  C->>R: Hello { docId, token, SV_c }
  Note over R: verify token, load room (snapshot + update log)
  R-->>C: Diff { update = state − SV_c, SV_r }
  R-->>C: Awareness { current room presence }
  C->>R: Update { ref: n, update = local − SV_r }
  Note over R: persist (seq s), apply, broadcast
  R-->>C: Ack { ref: n }
  R-->>Others: Update { ref: s, update }
```

1. The client connects and sends Hello. Nothing else is accepted before it.
2. The relay checks the token, loads the room and replies with Diff and the room's awareness states.
3. The client applies the Diff and sends `Y.encodeStateAsUpdate(doc, relayStateVector)` as one
   Update, which covers every edit made offline, whether or not it is still in the outbound queue.
4. Afterwards each local Yjs update is written to the outbound queue first, then sent as an Update.
   It leaves the queue when the relay acknowledges it.
5. The relay validates each Update (`Y.decodeUpdate`), applies it to the room document and only
   persists and broadcasts it if it changed something. A resent update that the relay already has
   is acknowledged without growing the log.

The client reports its state through `status` events: `connecting` → `online` (Hello sent) →
`syncing` (Diff pending or updates unacknowledged) ⇄ `synced`, and `offline` between attempts.

### Recovery

- **Lost connection**: reconnect with exponential backoff and full jitter
  (`delay = random(0, min(maxMs, baseMs · 2^attempt))`, defaults 250 ms and 30 s). The attempt
  counter resets after a successful Diff.
- **Lost Hello, Diff or Ack** (possible on the simulated lossy link): if a Diff or Ack does not
  arrive within the acknowledgement timeout (15 s by default) the client reconnects and the
  handshake repairs the gap.
- **Lost Update from the relay**: Yjs parks updates whose dependencies are missing. When that
  happens the client repeats Hello on the same connection to fetch the gap. An optional periodic
  resync (`resyncIntervalMs`) covers a lost final update.
- **Relay storage failure**: the relay closes every connection in the room with `Storage` and drops
  the room from memory; clients reconnect, the room is rebuilt from storage, and their unacknowledged
  updates fill in the rest.

## Chunking

The relay accepts WebSocket frames up to 1 MiB. A message whose frame is larger, for example a long
offline session, is encoded once and split into Chunk frames of at most 256 KiB. Slices of one
transfer are sent in order with `index = 0 … total − 1`; the receiver concatenates them and
decodes the result as a regular frame. Rules enforced on receipt:

- slices of a transfer arrive in order and are never empty;
- the reassembled size stays under the limit (32 MiB at the relay, 64 MiB at the client);
- at most 4 transfers are in progress per connection;
- a reassembled frame is never itself a Chunk.

## Awareness

The provider owns a y-protocols `Awareness` instance. Local changes are sent as Awareness messages;
the relay keeps a room-level awareness, forwards changes to the other members and sends the full
set to new members after their Diff. When a connection closes the relay announces the removal of
every client id that connection controlled, without bumping their clocks, and forgets them. On
reconnect the client re-announces its state with a bumped clock, so the other members accept it
again. While offline, a client drops every remote state, so the UI shows other users as offline.

## Room tokens and origins

Tokens are `base64url(payload) "." base64url(HMAC-SHA256(secret, base64url(payload)))` with payload
`{"d": docId, "e": expiresAtUnixSeconds}`. A token is valid for one document until it expires
(1 hour by default). The token travels inside Hello rather than in the URL, so it does not end up in
proxy access logs.

`POST /token` with `{"docId": "..."}` issues a token. It is a demo endpoint: anyone whose browser
origin is allowed gets a token for any document. A real deployment would issue tokens after
authenticating the user.

Browser requests (WebSocket upgrades and `/token`) must come from an origin in `ALLOWED_ORIGINS`.
Requests without an `Origin` header are allowed because only browsers send one reliably; they still
need a valid token.

## Relay configuration

| Variable             | Default                                                   | Purpose                     |
| -------------------- | --------------------------------------------------------- | --------------------------- |
| `RELAY_TOKEN_SECRET` | random per process (warning logged)                       | HMAC secret, 32+ characters |
| `TOKEN_TTL_SECONDS`  | `3600`                                                    | Lifetime of issued tokens   |
| `ALLOWED_ORIGINS`    | `http://localhost:5173`, `:4173`, `:8080` (and 127.0.0.1) | Comma-separated, `*` = any  |

Other limits (constructor options of the relay and room host): 1 MiB WebSocket frames, 32 MiB
reassembled messages, 8 MiB outbound buffer per peer before a slow reader is dropped, 64 queued
inbound messages per peer, 10 s Hello deadline, 30 s idle time before an empty room is evicted.

## Compaction

When an idle room is evicted and at least 200 updates follow the last snapshot, the relay writes a
snapshot (`Y.encodeStateAsUpdate` of the room document) covering every sequence number up to the
last one it applied and prunes the covered updates. Sequence numbers come from a per-document
counter, so pruning never causes a number to be reused.

## Using the provider

```ts
import { SyncProvider, webSocketTransport } from '@mergeline/sync';
import { IndexedDbQueueStore } from '@mergeline/sync/idb';
import * as Y from 'yjs';

const doc = new Y.Doc();
const provider = new SyncProvider(doc, docId, webSocketTransport(`${wsBase}/rooms/${docId}`), {
  token: async () =>
    (await (await fetch('/token', { method: 'POST', body: JSON.stringify({ docId }) })).json())
      .token,
  queue: new IndexedDbQueueStore(docId),
});
provider.on('status', (status) => render(status));
provider.awareness.setLocalStateField('user', { name: 'Ada', color: '#c33' });
```

For the lab, `SimulatedLink` replaces the WebSocket with an in-memory cable to a `RoomHost` backed
by `MemoryUpdateLog`, with `setOnline`, latency, jitter and packet loss.
