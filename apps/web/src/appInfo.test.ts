import { describe, expect, it } from 'vitest';
import { appInfo } from './appInfo';

describe('appInfo', () => {
  it('names the app', () => {
    expect(appInfo.name).toBe('Mergeline');
  });
});
