import { describe, expect, it } from 'vitest';
import { roomUrl } from './relay';

describe('relay helpers', () => {
  it('builds same-origin room URLs', () => {
    expect(roomUrl('doc-1', { protocol: 'http:', host: 'localhost:5173' })).toBe(
      'ws://localhost:5173/rooms/doc-1',
    );
    expect(roomUrl('a b', { protocol: 'https:', host: 'example.test' })).toBe(
      'wss://example.test/rooms/a%20b',
    );
  });
});
