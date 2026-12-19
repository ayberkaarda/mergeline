import { describe, expect, it } from 'vitest';
import { compareOpIds, formatOpId } from './index';

describe('op ids', () => {
  it('formats client and clock', () => {
    expect(formatOpId({ client: 1234, clock: 7 })).toBe('1234@7');
  });

  it('sorts by client, then clock', () => {
    const ids = [
      { client: 2, clock: 0 },
      { client: 1, clock: 5 },
      { client: 1, clock: 2 },
    ];
    expect(ids.sort(compareOpIds).map(formatOpId)).toEqual(['1@2', '1@5', '2@0']);
  });
});
