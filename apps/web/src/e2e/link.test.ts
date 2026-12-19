import { encodeSecret, generateSecret } from '@mergeline/sync';
import { describe, expect, it, vi } from 'vitest';
import { captureKeyFromLocation, secretFromInput, shareLink } from './link';

describe('share links', () => {
  const secret = generateSecret();
  const key = encodeSecret(secret);

  it('puts the key in the fragment only', () => {
    const link = shareLink('https://app.test', 'doc-1', secret);
    expect(link.base).toBe('https://app.test/d/doc-1');
    expect(link.key).toBe(`#k=${key}`);
    expect(new URL(link.full).hash).toBe(`#k=${key}`);
  });

  it('takes the key out of the address bar and keeps it', () => {
    const history = { state: { a: 1 }, replaceState: vi.fn() };
    const captured = captureKeyFromLocation(
      { pathname: '/d/doc-1', search: '?x=1', hash: `#k=${key}` },
      history,
    );
    expect(captured?.docId).toBe('doc-1');
    expect(captured?.secret).toEqual(secret);
    expect(history.replaceState).toHaveBeenCalledWith({ a: 1 }, '', '/d/doc-1?x=1');
  });

  it('removes a malformed key without keeping it, and leaves other fragments alone', () => {
    const history = { state: null, replaceState: vi.fn() };
    expect(
      captureKeyFromLocation({ pathname: '/d/doc-1', search: '', hash: '#k=short' }, history),
    ).toBeUndefined();
    expect(history.replaceState).toHaveBeenCalledTimes(1);
    expect(
      captureKeyFromLocation({ pathname: '/lab', search: '', hash: `#k=${key}` }, history),
    ).toBeUndefined();
    expect(history.replaceState).toHaveBeenCalledTimes(2);
    expect(
      captureKeyFromLocation({ pathname: '/d/doc-1', search: '', hash: '#top' }, history),
    ).toBeUndefined();
    expect(history.replaceState).toHaveBeenCalledTimes(2);
  });

  it('reads a pasted link or key for the right document only', () => {
    expect(secretFromInput(`  ${key} `, 'doc-1')).toEqual(secret);
    expect(secretFromInput(`#k=${key}`, 'doc-1')).toEqual(secret);
    expect(secretFromInput(`https://x.test/d/doc-1#k=${key}`, 'doc-1')).toEqual(secret);
    expect(secretFromInput(`https://x.test/d/other#k=${key}`, 'doc-1')).toBeUndefined();
    expect(secretFromInput('https://x.test/d/doc-1', 'doc-1')).toBeUndefined();
    expect(secretFromInput('nonsense', 'doc-1')).toBeUndefined();
  });
});
