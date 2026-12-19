import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Room tokens: `base64url(payload).base64url(HMAC-SHA256(secret, payload))`, where the payload is
 * `{"d": docId, "e": expiresAtSeconds}`. A token grants read and write access to one document
 * until it expires. Deliberately small: enough to keep strangers out of a room, not a full
 * identity system.
 */

/** Room and document ids: URL-safe, bounded length. */
export const DOC_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

const MAX_TOKEN_LENGTH = 1024;

export interface IssuedToken {
  token: string;
  /** Milliseconds since the Unix epoch. */
  expiresAt: number;
}

export function issueRoomToken(
  secret: string,
  docId: string,
  ttlSeconds: number,
  now = Date.now(),
): IssuedToken {
  if (!DOC_ID_PATTERN.test(docId)) throw new RangeError('invalid document id');
  const expires = Math.floor(now / 1000) + ttlSeconds;
  const payload = Buffer.from(JSON.stringify({ d: docId, e: expires })).toString('base64url');
  return { token: `${payload}.${sign(secret, payload)}`, expiresAt: expires * 1000 };
}

/** True when `token` is a valid, unexpired token for exactly `docId`. */
export function verifyRoomToken(
  secret: string,
  token: string,
  docId: string,
  now = Date.now(),
): boolean {
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return false;
  const [payload, signature, ...rest] = token.split('.');
  if (!payload || !signature || rest.length > 0) return false;
  const expected = Buffer.from(sign(secret, payload));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return false;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return false;
  }
  if (typeof claims !== 'object' || claims === null) return false;
  const { d, e } = claims as { d?: unknown; e?: unknown };
  return d === docId && typeof e === 'number' && e * 1000 > now;
}

function sign(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

/**
 * Browser requests carry an Origin header; only listed origins may open rooms or get tokens.
 * Requests without one (native clients, tests, curl) are allowed: they could forge it anyway,
 * and they are still bound by the room token.
 */
export function isOriginAllowed(origin: string | undefined, allowed: readonly string[]): boolean {
  if (origin === undefined) return true;
  return allowed.includes('*') || allowed.includes(origin);
}
