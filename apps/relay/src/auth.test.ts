import { describe, expect, it } from 'vitest';
import { isOriginAllowed, issueRoomToken, verifyRoomToken } from './auth.js';
import { DEFAULT_ALLOWED_ORIGINS, loadConfig } from './config.js';

const SECRET = 's'.repeat(32);
const NOW = Date.UTC(2026, 0, 1);

describe('room tokens', () => {
  it('verifies a fresh token for its document only', () => {
    const { token, expiresAt } = issueRoomToken(SECRET, 'doc-1', 60, NOW);
    expect(expiresAt).toBe(NOW + 60_000);
    expect(verifyRoomToken(SECRET, token, 'doc-1', NOW)).toBe(NOW + 60_000);
    expect(verifyRoomToken(SECRET, token, 'doc-2', NOW)).toBeUndefined();
  });

  it('rejects expired tokens', () => {
    const { token } = issueRoomToken(SECRET, 'doc-1', 60, NOW);
    expect(verifyRoomToken(SECRET, token, 'doc-1', NOW + 59_000)).toBe(NOW + 60_000);
    expect(verifyRoomToken(SECRET, token, 'doc-1', NOW + 60_000)).toBeUndefined();
  });

  it('rejects tokens signed with another secret or tampered with', () => {
    const { token } = issueRoomToken(SECRET, 'doc-1', 60, NOW);
    expect(verifyRoomToken('x'.repeat(32), token, 'doc-1', NOW)).toBeUndefined();
    const [payload, signature] = token.split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify({ d: 'doc-1', e: 9e9 })).toString('base64url');
    expect(verifyRoomToken(SECRET, `${forged}.${signature}`, 'doc-1', NOW)).toBeUndefined();
    expect(verifyRoomToken(SECRET, `${payload}.${signature}x`, 'doc-1', NOW)).toBeUndefined();
    expect(verifyRoomToken(SECRET, `${token}.extra`, 'doc-1', NOW)).toBeUndefined();
  });

  it('rejects malformed input without throwing', () => {
    for (const token of ['', '.', 'abc', 'a.b', '..', 'x'.repeat(5_000)]) {
      expect(verifyRoomToken(SECRET, token, 'doc-1', NOW)).toBeUndefined();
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
  it('creates a secret and uses local origins by default', () => {
    const config = loadConfig({});
    expect(config.tokenSecretConfigured).toBe(false);
    expect(config.tokenSecret.length).toBeGreaterThanOrEqual(32);
    expect(config.allowedOrigins).toEqual(DEFAULT_ALLOWED_ORIGINS);
    expect(config.demoTokens).toBe(true);
  });

  it('turns demo token issuance off in production unless asked for', () => {
    expect(loadConfig({ NODE_ENV: 'production' }).demoTokens).toBe(false);
    expect(loadConfig({ NODE_ENV: 'production', DEMO_TOKENS: 'true' }).demoTokens).toBe(true);
    expect(loadConfig({ DEMO_TOKENS: '0' }).demoTokens).toBe(false);
    expect(() => loadConfig({ DEMO_TOKENS: 'maybe' })).toThrow(/DEMO_TOKENS/);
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
