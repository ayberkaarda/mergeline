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
The nonce is fresh from `crypto.getRandomValues` for every envelope. With random 96-bit nonces,
NIST SP 800-38D (section 8.3) allows at most 2^32 encryptions under one key, which keeps the
chance of a repeated nonce below 2^-32. Each `DocumentCipher` refuses to seal more than 2^32
envelopes; the bound that matters is the aggregate over every client of one key epoch, which no
single client can see. Stored updates are bounded by their sequence numbers (a room would need
billions of updates); presence states are not stored and are the larger share: one connection
sends at most 15 per second, so 100 people typing without pause for about a month would reach
2^32. Long-lived, busy documents should rotate their key (which starts a new key) well before
that; the relay does not count presence envelopes per epoch. The unit tests sample nonces for
uniqueness, which shows the generator is used, not the bound.
The additional authenticated data binds the envelope to its context:
`"mergeline-e2e" · envelope version · protocol version · docId · kind · epoch`, plus
`uptoSeq` for snapshots and `clientId · clock` for presence states. Updates carry a random
per-session sender id and a counter inside the authenticated plaintext. So:

- an envelope moved to another document, another kind or another key epoch fails to decrypt;
- a tampered byte fails to decrypt;
- the provider uses the sealed update's SHA-256 digest to skip duplicate envelopes during its
  lifetime. Yjs ignores updates it already holds after a reload. A presence state replayed
  under another client id or clock fails to decrypt, and one replayed unchanged is refused by the
  awareness clock.

Decryption failures are reported and skipped; nothing undecryptable is ever applied or shown.
They also stop sync progress: an envelope that did not open is never counted as applied, so the
client's cursor stays below it, and it neither uploads a snapshot nor rotates the key (either
would replace the update it could not read). It does not keep asking the relay for it either.

### Relay: an append-only ciphertext log

A room becomes **sealed** when the first client claims it with a `SealedHello` while it holds no
data; the relay records `(epoch 0, verifier)` in a `room_key` table. From then on:

- A plain `Hello` is refused with `KeyRequired`; a `SealedHello` whose proof does not match the
  verifier is refused with `KeyRejected`. A `SealedHello` for a room that already holds plain
  data is refused with `PlainRoom`. The browser can remove an unverified link key and reopen the
  document over a plain connection.
- The handshake uses **sequence numbers instead of state vectors**: the client sends the last
  sequence number it has applied, the relay answers with the latest encrypted snapshot (if the
  client is behind it) and every ciphertext update after that point. The client knows which
  updates it has not delivered (its outbound queue) and re-sends them; after a full download it
  can also compute exactly what the relay lacks, as in the plain protocol.
- Updates are appended as opaque envelopes. The relay checks the envelope header (version, kind,
  current epoch, sizes) and every existing limit, but cannot detect duplicates: a resend after a
  lost Ack is stored twice. Yjs ignores the duplicate when it is applied.
- **Compaction moves to the clients, and never destroys history the relay cannot rebuild.** A
  client that has applied every stored update and sees more than 200 updates after the newest
  checkpoint uploads an encrypted snapshot of its document covering the last sequence number,
  naming the checkpoint it was checked against as its **base**. The relay keeps that base and
  every update after it, plus the new snapshot, and deletes only what is older than the base: one
  generation of history stays recoverable behind every snapshot. Joining clients rebuild from the
  base and the log, never from a snapshot alone, and check the newest checkpoint against that
  history before they apply it or name it as a base; one that lacks something is reported and
  replaced by their next snapshot, which keeps the older base. The relay also limits how often a
  room stores a snapshot (at least 50 updates past its base, 10 s apart, 512 MiB per hour) and
  how much ciphertext a room holds (256 MiB; further updates are refused until a snapshot frees
  space, and stay queued on the client), and sends long histories in pages of 4 MiB.
- **What is trusted.** The relay cannot read a snapshot, so it cannot tell a faithful one from
  an incomplete one. A key holder is trusted not to destroy the document on purpose: one who
  uploads a deliberately incomplete snapshot and then another one naming it as the base (at least
  50 updates and 10 s later) can push the old history out of the recovery window,
  just as a key holder can delete everything by editing, though without the deletion appearing
  as an edit. What the design protects against is a faulty or interrupted client: its snapshot
  never replaces the base, the next joiner detects it, and the history it lacked is still stored.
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

The relay's answer carries an explicit status (stored, stale or refused), never a sequence
number standing in for one: rotating an empty room covers sequence number 0 and still succeeds.

The web app never loses the only working key, and never lets two tabs rotate at once:

- A rotation holds a per-document Web Lock shared by every tab of the browser, and records the
  new secret in IndexedDB as **pending** in a single transaction that also checks that the tab's
  key is still the stored key (a tab that missed another tab's rotation is refused).
- If the relay confirms, the pending key is promoted (again in one transaction). If the rotation
  certainly did not happen (refused, stale after retries, never sent), the pending key is
  dropped. If the connection is lost after the Rotate left, the outcome is unknown and **both
  keys are kept**: the next connection tries the old key, and if the relay refuses it, the
  pending ones. The accepted key becomes current. A reconnect that accepts the current key
  clears the pending rotations that preceded its handshake.
- Keys from a share link (at startup, on a fragment change or on history navigation) or pasted
  into the locked page are **staged**: they are tried first, but replace the stored key only once
  the relay accepts them. An outdated or wrong link is refused, dropped, and the stored key keeps
  working; only a key the relay never accepted (and that this browser did not create) may be
  replaced by a link directly.

### Defaults

New documents are encrypted by default: there is no setup step, the Share dialog explains it, and
a plain document is the exception rather than the rule. Every way the app creates a document (the
document list, and saving a Timeline version as a document) goes through one function that stores
the key **before** the document exists, and removes it again if the document cannot be created,
so no document is ever listed, opened or synced without its key. Existing documents stay plain
and keep working. A document opened from a link without a key is treated as plain unless the
relay says the room is sealed, in which case the editor shows a locked state.

The editor opens only once the relay accepted the document in this session (and, encrypted, its
key), or offline when this browser trusts it: it created the document, or the relay accepted the
same key (or the document as plain) before. A key from a link that was never accepted shows
"Checking the key" until the relay answers, never cached content or an empty editable document.

The first key presented for an id without data claims the room. The app opens and connects a new
document right after creating it, so when online the claim happens at creation. Two limits
remain: a document created offline is claimed at its first connection, and with demo token
issuance anyone can get a token for any id. Ids are 122-bit random UUIDs that leave the browser
only in its own connection or in a share link, which carries the key anyway, so claiming someone
else's document first needs its id before its creator ever connected. A deployment with real
tokens can bind claims to authenticated users.

### Fragment hygiene

The app reads `#k=` before anything else renders, and again on every `hashchange` and `popstate`
(a link pasted into an open tab, the back button), stages the secret, and removes the fragment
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
updates, or serve an old state (a rollback is not detected); it cannot read, forge or splice
them. These properties are what the unit and integration tests exercise (tampering, moved
envelopes, wrong keys, replays within a session, no plaintext in relay frames or storage, a
lost rotation answer, an incomplete snapshot); they are not a formal proof or an audit.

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
