import { describe, expect, it } from 'vitest';
import { isOriginAllowed, issueRoomToken, verifyRoomToken } from './auth.js';
import { DEFAULT_ALLOWED_ORIGINS, loadConfig } from './config.js';

const SECRET = 's'.repeat(32);
const NOW = Date.UTC(2026, 0, 1);

describe('room tokens', () => {
  it('verifies a fresh token for its document only', () => {
    const { token, expiresAt } = issueRoomToken(SECRET, 'doc-1', 60, NOW);
    expect(expiresAt).toBe(NOW + 60_000);
    expect(verifyRoomToken(SECRET, token, 'doc-1', NOW)).toBe(true);
    expect(verifyRoomToken(SECRET, token, 'doc-2', NOW)).toBe(false);
  });

  it('rejects expired tokens', () => {
    const { token } = issueRoomToken(SECRET, 'doc-1', 60, NOW);
    expect(verifyRoomToken(SECRET, token, 'doc-1', NOW + 59_000)).toBe(true);
    expect(verifyRoomToken(SECRET, token, 'doc-1', NOW + 60_000)).toBe(false);
  });

  it('rejects tokens signed with another secret or tampered with', () => {
    const { token } = issueRoomToken(SECRET, 'doc-1', 60, NOW);
    expect(verifyRoomToken('x'.repeat(32), token, 'doc-1', NOW)).toBe(false);
    const [payload, signature] = token.split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify({ d: 'doc-1', e: 9e9 })).toString('base64url');
    expect(verifyRoomToken(SECRET, `${forged}.${signature}`, 'doc-1', NOW)).toBe(false);
    expect(verifyRoomToken(SECRET, `${payload}.${signature}x`, 'doc-1', NOW)).toBe(false);
    expect(verifyRoomToken(SECRET, `${token}.extra`, 'doc-1', NOW)).toBe(false);
  });

  it('rejects malformed input without throwing', () => {
    for (const token of ['', '.', 'abc', 'a.b', '..', 'x'.repeat(5_000)]) {
      expect(verifyRoomToken(SECRET, token, 'doc-1', NOW)).toBe(false);
    }
  });

  it('refuses to issue tokens for invalid document ids', () => {
    expect(() => issueRoomToken(SECRET, '../etc', 60, NOW)).toThrow(RangeError);
  });
});

describe('origin allow-list', () => {
  it('allows listed origins, wildcards and requests without an origin', () => {
    expect(isOriginAllowed('http://a.test', ['http://a.test'])).toBe(true);
    expect(isOriginAllowed('http://b.test', ['http://a.test'])).toBe(false);
    expect(isOriginAllowed('http://b.test', ['*'])).toBe(true);
    expect(isOriginAllowed(undefined, [])).toBe(true);
  });
});

describe('config', () => {
  it('generates a secret and uses local origins by default', () => {
    const config = loadConfig({});
    expect(config.tokenSecretConfigured).toBe(false);
    expect(config.tokenSecret.length).toBeGreaterThanOrEqual(32);
    expect(config.allowedOrigins).toEqual(DEFAULT_ALLOWED_ORIGINS);
  });

  it('reads secret, ttl and origins from the environment', () => {
    const config = loadConfig({
      RELAY_TOKEN_SECRET: SECRET,
      TOKEN_TTL_SECONDS: '120',
      ALLOWED_ORIGINS: 'https://a.test, https://b.test',
    });
    expect(config).toMatchObject({
      tokenSecret: SECRET,
      tokenSecretConfigured: true,
      tokenTtlSeconds: 120,
      allowedOrigins: ['https://a.test', 'https://b.test'],
    });
  });

  it('rejects short secrets and bad numbers', () => {
    expect(() => loadConfig({ RELAY_TOKEN_SECRET: 'short' })).toThrow(/32/);
    expect(() => loadConfig({ TOKEN_TTL_SECONDS: '0' })).toThrow(/TTL/);
  });
});
