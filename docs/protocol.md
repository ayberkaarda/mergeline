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

End-to-end encrypted documents use five more types, described in
[End-to-end encrypted rooms](#end-to-end-encrypted-rooms):

| Type | Name           | Direction      | Fields                                                                                                                                                                                                                        |
| ---- | -------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 7    | SealedHello    | client → relay | `docId: string`, `token: string`, `proof: bytes`, `afterSeq: uint`                                                                                                                                                            |
| 8    | SealedDiff     | relay → client | `epoch: uint`, `lastSeq: uint`, `sinceSnapshot: uint`, `snapshotSeq: uint`, `baseDigest: bytes`, `snapshot: bytes`, `checkSeq: uint`, `check: bytes`, `count: uint`, `count × (seq: uint, bytes: bytes)`, `more: u8` (0 or 1) |
| 9    | SealedAck      | relay → client | `ref: uint`, `seq: uint`, `status: u8` (0 stored, 1 stale, 2 refused)                                                                                                                                                         |
| 10   | SealedSnapshot | client → relay | `ref: uint`, `uptoSeq: uint`, `baseSeq: uint`, `baseDigest: bytes`, `snapshot: bytes`                                                                                                                                         |
| 11   | Rotate         | client → relay | `ref: uint`, `epoch: uint`, `verifier: bytes`, `uptoSeq: uint`, `snapshot: bytes`                                                                                                                                             |

- **Hello** opens a session (and may be repeated to resynchronise or to renew the token). `docId`
  must match the URL; `token` is the room token; `stateVector` is `Y.encodeStateVector(doc)`.
- **Diff** answers every Hello: `update = Y.encodeStateAsUpdate(relayDoc, clientStateVector)`, i.e.
  only what the client is missing, plus the relay's own state vector so the client can send back
  exactly what the relay is missing. Both are computed from committed state only.
- **Update** carries a Yjs update. From a client, `ref` is a client-chosen id, unique per
  connection, echoed in the Ack. From the relay, `ref` is the sequence number the update was
  stored under.
- **Ack** confirms that the client update with exactly this `ref` is durably stored. Acks are not
  cumulative: on a lossy link update 1 can be lost while update 2 is acknowledged.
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
| 8    | KeyRequired        | The document is end-to-end encrypted; a plain Hello came     |
| 9    | KeyRejected        | Wrong or rotated key                                         |
| 10   | PlainRoom          | Sealed handshake refused because the room is plain           |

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
2. The relay checks the token (on every Hello), loads the room and replies with Diff and the room's
   awareness states. The session ends with `Unauthorized` when the token expires unless a newer
   Hello carried a fresh token; the provider then reconnects and asks its token source again.
3. The client applies the Diff and sends `Y.encodeStateAsUpdate(doc, relayStateVector)` as one
   Update, which covers every edit made offline, whether or not it is still in the outbound queue.
4. Afterwards each local Yjs update is written to the outbound queue first, then sent as an Update.
   It leaves the queue when the relay acknowledges that very update (or the handshake update that
   covered it).
5. The relay handles one update per room at a time. It first integrates the update into a
   staging copy of the committed room state: if that fails the update is refused and never
   reaches the log; if it changes nothing (a resend after a lost Ack, or a duplicate of an update
   still waiting for missing dependencies) it is acknowledged without growing the log. Otherwise
   the relay appends it to the log, and only after the append succeeded applies it to the room
   document, broadcasts it and acknowledges it. Updates whose dependencies are missing may hold
   at most 4 MiB per room; beyond that they are refused with `TooLarge`.

Clients send only Hello, Update and Awareness; a Diff, Ack or Error from a client closes the
connection before the message is queued. Queued messages count against the per-peer byte limit
with their real size.

The outbound queue is shared by every tab of a browser profile, so entries are keyed by writer
(one random id per provider) and id. A provider adopts entries left by other writers when it
starts, covers them with its handshake update and removes them by key once that is acknowledged.
When the queue grows past 100 entries it is merged into one row that remembers which updates it
contains; the row leaves the queue only when the row itself, or every one of those updates, has
been acknowledged. A failed queue write keeps the edit in memory (it is still sent), sets
`queueFailed` and is retried; a failed removal is retried with the next one. Version 1 of the
IndexedDB queue (rows keyed without a writer) is migrated on open, inside the upgrade transaction.

The client reports its state through `status` events: `connecting` → `online` (Hello sent) →
`syncing` (Diff pending or updates unacknowledged) ⇄ `synced`, and `offline` between attempts.

### Recovery

- **Lost connection**: reconnect with exponential backoff and full jitter
  (`delay = random(0, min(maxMs, baseMs · 2^attempt))`, defaults 250 ms and 30 s). The attempt
  counter resets after a successful Diff.
- **Lost Hello, Diff, Update or Ack** (possible on the simulated lossy link): if a Diff does not
  arrive, or the oldest unacknowledged Update stays unacknowledged, longer than the timeout (15 s
  by default) the client reconnects and the handshake repairs the gap. Acks for newer updates do
  not reset that clock.
- **Lost Update from the relay**: Yjs parks updates whose dependencies are missing. When that
  happens the client repeats Hello on the same connection to fetch the gap. An optional periodic
  resync (`resyncIntervalMs`) covers a lost final update.
- **Relay storage failure**: the relay closes every connection in the room with `Storage` and drops
  the room from memory; clients reconnect, the room is rebuilt from storage, and their unacknowledged
  updates fill in the rest. A stored update that cannot be read makes loading the room fail
  instead of being skipped, so it is never compacted away.
- **Browser offline**: the web app disconnects on the window `offline` event and reconnects on
  `online`, rather than waiting for a half-open socket to time out.

## Chunking

The relay accepts WebSocket frames up to 1 MiB. A message whose frame is larger, for example a long
offline session, is encoded once and split into Chunk frames of at most 256 KiB. Slices of one
transfer are sent in order with `index = 0 … total − 1`; the receiver concatenates them and
decodes the result as a regular frame. Rules enforced on receipt:

- slices of a transfer arrive in order and are never empty;
- a transfer has at most 4096 slices;
- the reassembled size, and the bytes held by all unfinished transfers of a connection together,
  stay under the limit (32 MiB at the relay, 64 MiB at the client);
- at most 4 transfers are in progress per connection, and one that sees no slice for 60 s is
  dropped by a timer;
- a reassembled frame is never itself a Chunk.

The relay sends large Diffs frame by frame, waiting while more than 1 MiB is buffered on the
socket. An offline delta larger than the relay's 32 MiB message limit cannot be delivered in one
handshake; that is a documented limit, far beyond what a text document produces.

## Awareness

The provider syncs a y-protocols `Awareness` instance (its own, or one passed in as `awareness`,
as the web app does so the editor can use it from the start). Local changes are sent as Awareness
messages; the relay keeps a room-level awareness, forwards changes to the other members and sends
the full set to new members after their Diff.

### Relay checks and limits

The relay reads a whole Awareness message before applying any of it, so a message is applied
completely or not at all:

| Check                                                         | Default           | On failure                                   |
| ------------------------------------------------------------- | ----------------- | -------------------------------------------- |
| Message size (entries at their largest plus framing)          | about 16 KiB      | `TooLarge`, connection closed before queuing |
| Entries per message (`maxAwarenessClients`)                   | 4                 | `TooLarge`                                   |
| State size, bytes of JSON (`maxAwarenessStateBytes`)          | 4 KiB             | `TooLarge`                                   |
| State is JSON (UTF-8) for an object or `null`, no extra bytes | -                 | `BadMessage`                                 |
| The same client id twice in one message                       | -                 | message ignored                              |
| Rate (`awarenessBurst`, `awarenessPerSecond`)                 | 30, then 15 per s | held back and coalesced (see below)          |

Each connection has a token bucket. Past its budget, messages are not dropped but held back: the
relay keeps the latest state per client id (never more ids than one message may carry) and
applies them in one go as soon as the bucket refills, so the final state always arrives while a
fast sender costs every member at most the sustained rate. Forwarding is bounded by the same
numbers: one forwarded message per accepted message, each at most the state limit per id.

**Ownership.** A connection owns the client ids it announced first (at most 4) and may only speak
for those, so nobody can overwrite or remove someone else's presence. An announcement for an id
another connection owns is discarded. A client that reconnects before the relay releases its
previous connection can claim its id with its next presence renewal after release. A withdrawal
(`null` state) only affects an id the sending connection owns.

**Departures.** When a connection closes the relay announces the removal of every client id that
connection controlled, without bumping their clocks, and forgets them. The clocks of clients that
withdrew or timed out are remembered for 60 s (`awarenessRetentionMs`), so a replay of an older
state is refused, and for at most 256 removed clients per room (`maxRetainedAwareness`, oldest
forgotten first), so client id churn cannot grow a room forever.

**Reconnects.** On reconnect the client re-announces its state with a bumped clock, so the other
members accept it again. While offline, a client drops every remote state, so the UI shows other
users as offline, and forgets every remote clock, including those of clients that left earlier,
so the states the relay sends after the next handshake are accepted even when their clocks are
the ones seen before or lower.

### Presence state

The relay checks the size and shape of a state but not its fields; what a state contains is a
convention between clients. The web app (and the lab) write:

| Field    | Written by    | Content                                                                 |
| -------- | ------------- | ----------------------------------------------------------------------- |
| `user`   | the app       | `{ name, color }`: display name and a palette colour (`#rrggbb`)        |
| `cursor` | cursor plugin | `{ anchor, head }` as Yjs relative positions while the editor has focus |

The cursor plugin is given a view of the awareness through which it can only set the `cursor`
field, which it clears on blur; it does not publish its `lastSelection` record, so nothing about
earlier selections, focus or timing outlives the cursor.

Receivers treat every field as untrusted. A name is a string with control, format and
default-ignorable characters (bidirectional controls, the Arabic letter mark, zero-width and
invisible characters, fillers, variation selectors, tags), the braille blank, private use
characters and lone surrogates removed, whitespace collapsed, runs of combining marks shortened
and a leading mark dropped, cut to 32 code points; a name with nothing visible left, or a
missing one, becomes `Guest NNNN` from the client id. A colour is only used to pick one of the
four replica slots (the palette value of either theme); anything else gets a slot derived from
the client id. Names reach the page as text or an attribute drawn by CSS, never as markup, and
colours only as one of four fixed class names; the editor's default caret and selection follow
the same rule (a `data-presence-slot` attribute, no inline style). A cursor is drawn only when
both ends are relative positions that resolve without error and name no root type the document
lacks; anything else is skipped.

A state whose last renewal is 30 s old is hidden: carets and faces go at that moment (a timer
set for it, not the awareness timeout, which a background tab can delay) and come back with the
next renewal, even when that renewal changes nothing but the clock.

A client withdraws its state (sets it to `null`, sent as a removal) on `pagehide` and when the
document closes, and announces it again when the page is restored from the back-forward cache.

## End-to-end encrypted rooms

The design and its trade-offs are in [ADR 0005](adr/0005-end-to-end-encryption.md); the code is
in `packages/sync/src/e2e.ts`. In short: the relay stores and forwards ciphertext only, never
holds the key, and still orders, stores, fans out and limits everything.

**Keys.** A document secret is 32 random bytes. The share link carries it as 43 base64url
characters in the fragment, `/d/<docId>#k=<secret>`, which browsers never send to a server. HKDF-
SHA-256 with the document id as salt derives the AES-GCM-256 content key (non-extractable), a
32-byte access proof and a 48-bit fingerprint (`3A9F 61C2 0B7E`). The relay stores the key epoch
and `SHA-256(proof)` in `room_key`.

**Envelopes.** Encrypted payloads are
`version (1) · kind (1: update, 2: snapshot, 3: presence) · epoch (varuint) · nonce (12) · ciphertext ‖ tag (16)`,
with a fresh random nonce each. The additional authenticated data is
`"mergeline-e2e" · envelope version · protocol version · docId · kind · epoch`, plus `uptoSeq` for
snapshots and `clientId · clock` for presence states. An update's plaintext is
`sender (bytes, 16 random bytes per session) · counter (uint) · Yjs update (bytes)`; a receiver
drops an update only if it has already seen the same sealed envelope, identified by its SHA-256 digest.

**Joining.** `SealedHello` replaces Hello. The first one for a document without any stored data
claims it (epoch 0, the proof's hash as verifier); later ones must carry a matching proof, else
`KeyRejected`. A sealed Hello to a document with plain data gets `PlainRoom`. A browser can
then discard an unverified link key and reconnect with a plain Hello. Existing trusted keys
stay in the browser. A plain Hello to a claimed document gets `KeyRequired`, and the relay closes
plain members with that error when a document is claimed. Each connection uses one kind of Hello.

**Stored state.** For an encrypted room the relay keeps a **recovery base** (`baseSeq`: a
snapshot sequence, or 0 at the start of the log), **every update after the base**, and the
**newest checkpoint** (a client snapshot newer than the base, if any). During ordinary
compaction, the relay keeps the current or previously checked base and the log after it.
A key rotation replaces that history with the rotation snapshot.

**Handshake.** Instead of a state vector, the client sends `afterSeq`, the highest sequence
number up to which it has applied every stored update. A client that is new (`afterSeq = 0`) or
behind the base **rebuilds**: `SealedDiff` carries the base (`snapshotSeq`, `snapshot`), every
update after it, and the newest checkpoint as `check` when one exists. Any other client gets the
updates after `afterSeq`. Every page reports the recovery base in `snapshotSeq` and the newest
checkpoint in `checkSeq`. When no newer checkpoint exists, both fields report the recovery base.
Each `SealedDiff` puts `baseDigest` immediately after `snapshotSeq`. It is a byte string containing
the SHA-256 digest of the recovery base envelope, or empty when the base is the start of the log.
A rebuilding client applies the base and the updates, then opens `check` and verifies that it
holds the whole history up to `checkSeq`. A checkpoint that passes is applied and may become
the next base. It can also carry its author's unsent edits. Updates are sent up to a byte budget per message
(`more = 1`: ask again with `afterSeq` = the last entry's `seq`), so a large history never has to
fit one message. The client then sends what the relay lacks: after a first download it knows the
relay's content and sends exactly the difference; otherwise it sends its unacknowledged queue as
one update. A gap in the sequence numbers it receives (a lost frame) triggers another
`SealedHello`; an envelope that does not open is reported, never counted as applied, and does not
trigger one.

**Updates.** `Update` frames carry envelopes of kind update in both directions. The relay checks
the header (version, kind, current epoch, length) and every usual limit, appends, broadcasts with
`ref = seq` and answers `SealedAck { ref, seq, status: stored }`. It cannot recognise a resend,
so duplicates are stored and ignored by clients. A room holding `maxSealedRoomBytes` of
ciphertext answers `status: refused` without storing; the client keeps the update queued,
compacts, and sends it again once a snapshot freed space.

**Compaction.** The relay never compacts an encrypted room. A client that has applied every
stored update (no gap, no envelope that failed to open) and sees at least 200 updates after the
newest checkpoint uploads `SealedSnapshot { uptoSeq = lastSeq, baseSeq, baseDigest }` with
the encrypted document as a snapshot envelope bound to `uptoSeq`. `baseSeq` names the checkpoint
used to check the client's document. A client can name a checkpoint it verified against the log or stored itself. It uses the
recovery base if it has neither. If the newest checkpoint fails verification, the client tries
to replace it without waiting for 200 updates. The relay answers `status: stale` unless the
envelope is of the current epoch, `baseSeq` is its base or newest checkpoint, `baseDigest`
matches that exact envelope, and `baseSeq < uptoSeq <= lastSeq`. The request puts the digest byte
string immediately after `baseSeq`, before the snapshot envelope. An empty digest names the
start of the log when there is no base envelope. These sealed frame layouts require peers to be
updated together. The relay answers `status: refused` when the snapshot covers fewer than
`minSnapshotUpdates` updates past its base, comes within `minSnapshotIntervalMs` of the last one,
or exceeds the room's snapshot byte budget (`snapshotBytesPerHour`). Otherwise, in one storage
transaction, it stores the snapshot, makes `baseSeq` the base, and deletes every other snapshot
and the updates up to the base: one generation of history stays recoverable behind every
snapshot. A client backs off after either a stale or refused answer. After a stale answer, it
also refreshes its view of the relay's checkpoints.

**Presence.** Awareness messages keep their format; in an encrypted room every state must be
`null` or `{"e": "<base64url envelope>"}`, else `BadMessage`. Ownership, rate limits, timeouts and
size limits work as for plain rooms.

**Rotation.** `Rotate` carries epoch + 1, the SHA-256 of the new proof and a snapshot under the
new key covering exactly `lastSeq`. In one storage transaction the relay replaces the key, stores
the snapshot and deletes older snapshots and covered updates; then it closes every other
connection with `KeyRejected` and answers `SealedAck { ref, seq: uptoSeq, status: stored }`; the
status, not the sequence number, says it happened (an empty room rotates at `uptoSeq = 0`).
`status: stale` means the document moved on and the client retries; `refused` that this relay
does not rotate. The snapshot becomes the new base. The client switches keys and sends a new
`SealedHello` with the new proof. If the connection drops after the Rotate left, the outcome is
unknown to the client: the web app keeps both keys and uses whichever the relay accepts next.

## Room tokens and origins

Tokens are `base64url(payload) "." base64url(HMAC-SHA256(secret, base64url(payload)))` with payload
`{"d": docId, "e": expiresAtUnixSeconds}`. A token is valid for one document until it expires
(1 hour by default). The token travels inside Hello rather than in the URL, so it does not end up in
proxy access logs.

`POST /token` with `{"docId": "..."}` issues a token. It is a demo endpoint, served only when
`DEMO_TOKENS` is on (the default outside `NODE_ENV=production`; the Compose demo stack turns it on):
any browser on an allowed origin gets a token for any document, and requests without an `Origin`
header get none. A real deployment turns it off and issues tokens after authenticating the user.

WebSocket upgrades must come from an origin in `ALLOWED_ORIGINS`. Upgrades without an `Origin`
header are allowed because only browsers send one reliably; they still need a valid token.

## Relay configuration

| Variable             | Default                                                   | Purpose                     |
| -------------------- | --------------------------------------------------------- | --------------------------- |
| `RELAY_TOKEN_SECRET` | random per process (warning logged)                       | HMAC secret, 32+ characters |
| `TOKEN_TTL_SECONDS`  | `3600`                                                    | Lifetime of issued tokens   |
| `ALLOWED_ORIGINS`    | `http://localhost:5173`, `:4173`, `:8080` (and 127.0.0.1) | Comma-separated, `*` = any  |
| `DEMO_TOKENS`        | on unless `NODE_ENV=production`                           | Serve `POST /token`         |

Other limits (constructor options of the relay and room host): 1 MiB WebSocket frames, 32 MiB
reassembled messages, 8 MiB outbound buffer per peer before a slow reader is dropped, 64 queued
inbound messages and 64 MiB of queued inbound bytes per peer (reading pauses above 8 MiB), 1000
resident rooms, 10 s Hello deadline, 30 s idle time before an empty room is evicted. A room whose
only joiner left while it was loading is evicted like any other empty room. Encrypted rooms: 256
MiB of stored ciphertext per room (`maxSealedRoomBytes`), 4 MiB of updates per `SealedDiff` page
(`sealedPageBytes`), and client snapshots at least 50 updates past their base
(`minSnapshotUpdates`), 10 s apart (`minSnapshotIntervalMs`) and within 512 MiB per hour and room
(`snapshotBytesPerHour`).

One relay owns a database: on Postgres the relay takes a session advisory lock at startup and a
second instance refuses to start ([ADR 0003](adr/0003-single-relay-instance.md)). If the
connection holding the lock fails, the relay refuses further writes and exits so its supervisor
can restart it.

## Documents in the web app

- **Title**: the title lives in the document's shared `meta` map as well as in the local document
  list, so a rename syncs like any other edit. A fresh local copy that still says "Untitled"
  adopts the shared title and never overwrites it.
- **Encrypted by default**: a new document gets a key, kept in IndexedDB (`mergeline-keys`), and
  its Share dialog gives the link with the key. Opening a link stores its key and removes the
  fragment from the address bar. Documents created before encryption stay plain. Deleting a
  document also deletes its key from this browser.
- **Sync is automatic**: every document opened in the editor connects to the relay when the
  browser is online. Room tokens come from the demo issuer, so anyone who can reach a demo relay
  and knows a document id can open a plain document. An encrypted one is served, even as ciphertext,
  only to clients that prove they hold its key.
- **Deletion is local**: deleting a document removes its content, its list entry and its unsent
  sync queue from this device. The relay keeps its copy; opening the same link again downloads
  the document. Deleting on the relay is not part of the protocol yet.

## Compaction

When an idle room is evicted and at least 200 updates follow the last snapshot, the relay writes a
snapshot (`Y.encodeStateAsUpdate` of the room document) covering every sequence number up to the
last one it applied and prunes the covered updates; older snapshots are deleted in the same
transaction as the new one is stored. Sequence numbers come from a per-document counter (seeded
from both the log and the snapshots), so pruning never causes a number to be reused. A document
that is reopened while its eviction is still compacting waits for the compaction to finish.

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
