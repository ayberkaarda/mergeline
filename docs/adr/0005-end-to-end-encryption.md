# ADR 0005: End-to-end encrypted documents

- Status: accepted
- Date: 2026-12-19

## Context

Until now the relay stored every document as plain Yjs updates: anyone with access to the relay or
its database could read every document, and presence carried display names in the clear. The
goal is that the relay stores and forwards only ciphertext for a document, never needs its key,
and still does its job: durable ordering, fan-out, late joins, compaction, presence and limits.

The relay currently relies on reading updates in three places: the state-vector handshake (it
computes the Diff a client is missing), duplicate detection (an update that changes nothing is
acknowledged without being stored) and compaction (it snapshots its in-memory document). None of
that works on ciphertext.

## Decision

### Keys

- Each encrypted document has a 256-bit random **document secret**. The share link carries it in
  the URL fragment: `https://host/d/<docId>#k=<43 base64url characters>`.
- Everything is derived from the secret with HKDF-SHA-256 (salt = the document id, so a secret
  pasted under another id yields unrelated keys):
  - the **content key**, AES-GCM-256, imported as a non-extractable `CryptoKey`;
  - the **access proof**, 32 bytes the client shows the relay to join; the relay stores only
    `SHA-256(proof)` (the **verifier**), so a copy of its database does not let anyone write;
  - the **fingerprint**, 48 bits shown as `3A9F 61C2 0B7E`, for comparing keys out of band.
- The secret itself is stored in the browser's IndexedDB (`mergeline-keys`), because the owner
  must be able to reopen the document and rebuild the share link. It is the only extractable
  form; the content key never is. Clearing site data deletes it, and nobody can recover it.

### Envelopes

Every encrypted payload is an envelope:
`version (1 byte) · kind (1 byte) · epoch (varuint) · nonce (12 random bytes) · ciphertext ‖ tag`.
The nonce is fresh from `crypto.getRandomValues` for every envelope (96-bit random nonces keep
the collision risk negligible far beyond any document's lifetime; a rotation starts a new key).
The additional authenticated data binds the envelope to its context:
`"mergeline-e2e" · envelope version · protocol version · docId · kind · epoch`, plus
`uptoSeq` for snapshots and `clientId · clock` for presence states. Updates carry a random
per-session sender id and a counter inside the authenticated plaintext. So:

- an envelope moved to another document, another kind or another key epoch fails to decrypt;
- a tampered byte fails to decrypt;
- an update replayed by the relay (same sender and counter) is dropped by the client; a presence
  state replayed under another client id or clock fails to decrypt, and one replayed unchanged is
  refused by the awareness clock.

Decryption failures are reported and skipped; nothing undecryptable is ever applied or shown.

### Relay: an append-only ciphertext log

A room becomes **sealed** when the first client claims it with a `SealedHello` while it holds no
data; the relay records `(epoch 0, verifier)` in a `room_key` table. From then on:

- A plain `Hello` is refused with `KeyRequired`; a `SealedHello` whose proof does not match the
  verifier is refused with `KeyRejected`. A `SealedHello` for a room that already holds plain
  data is refused too: existing documents are never converted in place.
- The handshake uses **sequence numbers instead of state vectors**: the client sends the last
  sequence number it has applied, the relay answers with the latest encrypted snapshot (if the
  client is behind it) and every ciphertext update after that point. The client knows which
  updates it has not delivered (its outbound queue) and re-sends them; after a full download it
  can also compute exactly what the relay lacks, as in the plain protocol.
- Updates are appended as opaque envelopes. The relay checks the envelope header (version, kind,
  current epoch, sizes) and every existing limit, but cannot detect duplicates: a resend after a
  lost Ack is stored twice. Yjs ignores the duplicate when it is applied.
- **Compaction moves to the clients.** A client that is fully caught up and sees more than 200
  updates after the last snapshot uploads an encrypted snapshot of its document covering the
  last sequence number; the relay stores it and prunes the covered log, exactly as its own
  compaction does for plain rooms. The relay cannot check that a snapshot is faithful; only key
  holders can upload one, and a key holder can already delete the whole document by editing it.
- Presence stays in the y-protocols awareness format, so ownership, rate limits and timeouts work
  unchanged, but in a sealed room every state must be `{"e": "<envelope>"}` or `null`; the relay
  refuses anything else, so a buggy client cannot leak a name in the clear.

The alternative, relay-side compaction of ciphertext, is impossible without the key; keeping the
log forever was rejected because a long-lived document would grow without bound and every late
joiner would download its whole history.

### Rotation

"Rotate key" generates a new secret and sends a `Rotate` message: the new epoch, the new
verifier and a snapshot encrypted under the new key that covers the relay's last sequence number.
The relay applies it atomically (new verifier, new snapshot, older snapshots and covered updates
deleted) and only if nothing was appended in between; otherwise the client catches up and
retries. Every other connection is closed with `KeyRejected`. Consequences, also stated in the
Share dialog:

- old links stop working at once; collaborators need the new link;
- their unsent edits stay in their browsers (the outbound queue holds plaintext locally) and are
  sent, encrypted with the new key, when they open the new link;
- rotation is not retroactive: anyone who kept the old key and a copy of old ciphertext can still
  read the document as it was. The relay itself deletes all ciphertext of older epochs.

The new secret is written to IndexedDB as pending before the rotation is sent and promoted when
the relay confirms it, so a crash in between does not lose the key.

### Defaults

New documents are encrypted by default: there is no setup step, the Share dialog explains it, and
a plain document is the exception rather than the rule. Existing documents stay plain and keep
working. A document opened from a link without a key is treated as plain unless the relay says
the room is sealed, in which case the editor shows a locked state (never ciphertext or an empty
document pretending to be the real one).

### Fragment hygiene

The app reads `#k=` before anything else renders, stores the secret, and removes the fragment
with `history.replaceState`, so it does not stay in the address bar or the session history.
Browsers never send fragments in HTTP requests, `Referer` headers or service-worker fetch events;
the app also sets `Referrer-Policy: no-referrer` (nginx and a meta tag). The relay therefore
never sees the key, and nothing it logs can contain it.

## What still leaks

End-to-end encryption hides content and names, not metadata. The relay (and anyone who can read
its database or traffic) still learns: the document id and that it is encrypted; the number,
sizes and timing of updates and snapshots (and so roughly how much was typed and when); how many
people are present and when they connect, with their random client ids and IP addresses; token
requests; the key epoch and when it was rotated. A malicious relay can drop, delay or withhold
updates, or serve an old snapshot (a rollback is not detected); it cannot read, forge or splice
them.

The device is trusted: the document, its outbound queue and the secret are stored unencrypted in
the browser profile, like any local-first app.

## Consequences

- The protocol gains five message types (`SealedHello`, `SealedDiff`, `SealedAck`,
  `SealedSnapshot`, `Rotate`) and two error codes (`KeyRequired`, `KeyRejected`); plain rooms and
  the lab are unchanged.
- The relay cannot deduplicate or compact encrypted rooms itself; storage of an encrypted room is
  bounded by client compaction.
- Encryption runs on WebCrypto, which is asynchronous: the provider processes messages of a
  sealed room in order through a promise chain.
