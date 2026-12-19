import { describe, expect, it } from 'vitest';
import { Node, Scheduler, seededRandom, VirtualLink, type Port } from './network.js';

function pair(conditions = {}) {
  const scheduler = new Scheduler();
  const a = new Node('a');
  const b = new Node('b');
  const link = new VirtualLink(scheduler, a, b, seededRandom(1), conditions);
  const log: string[] = [];
  const ports: { a?: Port; b?: Port } = {};
  for (const side of ['a', 'b'] as const) {
    link.attach(side, {
      open: (port) => {
        ports[side] = port;
        log.push(`${scheduler.now} ${side} open`);
      },
      message: (data) => log.push(`${scheduler.now} ${side} got ${data[0]}`),
      close: () => log.push(`${scheduler.now} ${side} close`),
    });
  }
  return { scheduler, a, b, link, log, ports };
}

describe('Scheduler', () => {
  it('runs tasks in time order and keeps insertion order for ties', () => {
    const s = new Scheduler();
    const order: string[] = [];
    s.at(20, () => order.push('c'));
    s.at(10, () => order.push('a'));
    s.at(10, () => order.push('b'));
    s.run();
    expect(order).toEqual(['a', 'b', 'c']);
    expect(s.now).toBe(20);
  });
});

describe('VirtualLink', () => {
  it('opens after the latency and delivers frames in order despite jitter', () => {
    const { scheduler, link, log, ports } = pair({ latencyMs: 10, jitterMs: 50 });
    scheduler.run();
    for (let i = 0; i < 20; i++) ports.a!.send(Uint8Array.of(i));
    scheduler.run();
    const received = log.filter((l) => l.includes('b got')).map((l) => Number(l.split(' ')[3]));
    expect(received).toEqual([...Array(20).keys()]);
    expect(log[0]).toBe('10 a open');
    expect(link.stats).toMatchObject({ framesUp: 20, bytesUp: 20, connections: 1 });
  });

  it('closes both ends when a node goes down and reconnects when it is back', () => {
    const { scheduler, b, link, log, ports } = pair({ latencyMs: 5 });
    scheduler.run();
    ports.a!.send(Uint8Array.of(1));
    b.setUp(false);
    scheduler.run();
    expect(log).toEqual(['5 a open', '5 b open', '5 a close', '5 b close']);
    b.setUp(true);
    scheduler.run();
    expect(link.open).toBe(true);
    expect(link.stats.connections).toBe(2);
  });

  it('resets the connection when a frame is lost', () => {
    const { scheduler, link, log, ports } = pair({ dropRate: 1 });
    scheduler.run();
    link.set({ dropRate: 1 });
    ports.a!.send(Uint8Array.of(1));
    link.set({ dropRate: 0 });
    scheduler.run();
    expect(link.stats.dropped).toBe(1);
    expect(log.filter((l) => l.includes('close'))).toHaveLength(2);
    expect(link.stats.connections).toBe(2);
  });
});
