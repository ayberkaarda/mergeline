import { describe, expect, it } from 'vitest';
import { parseRoute, routePath } from './router';

describe('parseRoute', () => {
  it('maps the root to the document list', () => {
    expect(parseRoute('/')).toEqual({ name: 'documents' });
  });

  it('maps document paths to the editor', () => {
    expect(parseRoute('/d/3f2a-11')).toEqual({ name: 'editor', id: '3f2a-11' });
    expect(parseRoute('/d/abc/')).toEqual({ name: 'editor', id: 'abc' });
  });

  it('maps the lab', () => {
    expect(parseRoute('/lab')).toEqual({ name: 'lab' });
    expect(parseRoute('/lab/')).toEqual({ name: 'lab' });
    expect(routePath({ name: 'lab' })).toBe('/lab');
  });

  it('maps the timeline', () => {
    expect(parseRoute('/timeline')).toEqual({ name: 'timeline' });
    expect(parseRoute('/timeline/')).toEqual({ name: 'timeline' });
    expect(routePath({ name: 'timeline' })).toBe('/timeline');
  });

  it('maps the OT vs CRDT comparison', () => {
    expect(parseRoute('/benchmark')).toEqual({ name: 'benchmark' });
    expect(parseRoute('/benchmark/')).toEqual({ name: 'benchmark' });
    expect(routePath({ name: 'benchmark' })).toBe('/benchmark');
    expect(parseRoute('/compare')).toEqual({ name: 'compare' });
    expect(parseRoute('/compare/')).toEqual({ name: 'compare' });
    expect(routePath({ name: 'compare' })).toBe('/compare');
  });

  it('rejects unexpected paths and ids', () => {
    expect(parseRoute('/d/')).toEqual({ name: 'not-found', path: '/d/' });
    expect(parseRoute('/d/a%2Fb')).toEqual({ name: 'not-found', path: '/d/a%2Fb' });
    expect(parseRoute('/elsewhere')).toEqual({ name: 'not-found', path: '/elsewhere' });
  });

  it('round-trips editor routes', () => {
    const route = { name: 'editor', id: 'abc-123' } as const;
    expect(parseRoute(routePath(route))).toEqual(route);
  });
});
