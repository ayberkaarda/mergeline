import { SpanStatusCode, type Meter, type Tracer } from '@opentelemetry/api';
import type { HostObserver } from '@mergeline/sync/server';

/**
 * The relay's golden signals as OpenTelemetry instruments. Names follow OpenTelemetry
 * conventions; through the collector's Prometheus exporter they become, for example,
 * `mergeline_relay_update_bytes_total` and `mergeline_relay_handshake_duration_milliseconds`.
 * docs/observability.md lists every metric.
 */
export interface RelayInstrumentation {
  /** Hooks for the room host: handshakes, commits, storage, compaction, rejections, spans. */
  observer: HostObserver;
  /** A WebSocket frame arrived from a client. */
  frameIn(bytes: number): void;
  /** A WebSocket frame was handed to a client socket. */
  frameOut(bytes: number): void;
  /** A connection or message was refused before reaching the room host. */
  rejected(reason: string): void;
}

export interface InstrumentationOptions {
  meter: Meter;
  tracer: Tracer;
  /** Rooms resident in memory. */
  rooms(): number;
  /** Open WebSocket connections. */
  clients(): number;
}

/** Bucket bounds in milliseconds for latencies that are usually well under a second. */
const LATENCY_BUCKETS_MS = [0.5, 1, 2, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000];

export function createRelayInstrumentation({
  meter,
  tracer,
  rooms,
  clients,
}: InstrumentationOptions): RelayInstrumentation {
  meter
    .createObservableGauge('mergeline.relay.rooms.active', {
      description: 'Documents resident in relay memory',
      unit: '{room}',
    })
    .addCallback((result) => result.observe(rooms()));
  meter
    .createObservableGauge('mergeline.relay.clients.connected', {
      description: 'Open client connections',
      unit: '{client}',
    })
    .addCallback((result) => result.observe(clients()));

  const updateBytes = meter.createCounter('mergeline.relay.update.bytes', {
    description: 'Yjs update bytes received from clients (in) and sent to clients (out)',
    unit: 'By',
  });
  const updates = meter.createCounter('mergeline.relay.updates', {
    description: 'Client updates processed, by result (committed or duplicate)',
    unit: '{update}',
  });
  const networkBytes = meter.createCounter('mergeline.relay.network.bytes', {
    description: 'WebSocket frame bytes, by direction',
    unit: 'By',
  });
  const handshake = meter.createHistogram('mergeline.relay.handshake.duration', {
    description: 'From receiving Hello to handing the whole Diff to the socket',
    unit: 'ms',
    advice: { explicitBucketBoundaries: LATENCY_BUCKETS_MS },
  });
  const append = meter.createHistogram('mergeline.relay.storage.append.duration', {
    description: 'Latency of appending one update to the update log',
    unit: 'ms',
    advice: { explicitBucketBoundaries: LATENCY_BUCKETS_MS },
  });
  const roomLoad = meter.createHistogram('mergeline.relay.room.load.duration', {
    description: 'Latency of hydrating a room from snapshot and update log',
    unit: 'ms',
    advice: { explicitBucketBoundaries: LATENCY_BUCKETS_MS },
  });
  const compaction = meter.createHistogram('mergeline.relay.compaction.duration', {
    description: 'Duration of compacting a room into a snapshot',
    unit: 'ms',
    advice: { explicitBucketBoundaries: LATENCY_BUCKETS_MS },
  });
  const compactionSaved = meter.createCounter('mergeline.relay.compaction.saved.bytes', {
    description:
      'Stored bytes removed by compaction (replaced log and snapshot minus new snapshot)',
    unit: 'By',
  });
  const rejections = meter.createCounter('mergeline.relay.rejections', {
    description: 'Refused messages and connections, by reason',
    unit: '{rejection}',
  });

  const IN = { direction: 'in' } as const;
  const OUT = { direction: 'out' } as const;

  const observer: HostObserver = {
    handshake({ ms, diffBytes, rejoin }) {
      handshake.record(ms, { rejoin });
      updateBytes.add(diffBytes, OUT);
    },
    updateCommitted({ bytes, recipients }) {
      updates.add(1, { result: 'committed' });
      updateBytes.add(bytes, IN);
      if (recipients > 0) updateBytes.add(bytes * recipients, OUT);
    },
    updateDuplicate({ bytes }) {
      updates.add(1, { result: 'duplicate' });
      updateBytes.add(bytes, IN);
    },
    append({ ms, ok }) {
      append.record(ms, { result: ok ? 'ok' : 'error' });
    },
    roomLoaded({ ms }) {
      roomLoad.record(ms);
    },
    compaction({ ms, ok, bytesBefore, bytesAfter }) {
      compaction.record(ms, { result: ok ? 'ok' : 'error' });
      if (ok && bytesBefore > bytesAfter) compactionSaved.add(bytesBefore - bytesAfter);
    },
    rejected(reason) {
      rejections.add(1, { reason });
    },
    span(name, attributes, work) {
      return tracer.startActiveSpan(name, { attributes }, async (span) => {
        try {
          return await work();
        } catch (error) {
          span.recordException(error instanceof Error ? error : String(error));
          span.setStatus({ code: SpanStatusCode.ERROR });
          throw error;
        } finally {
          span.end();
        }
      });
    },
  };

  return {
    observer,
    frameIn: (bytes) => networkBytes.add(bytes, IN),
    frameOut: (bytes) => networkBytes.add(bytes, OUT),
    rejected: (reason) => rejections.add(1, { reason }),
  };
}
