import { SyncProvider, webSocketTransport } from '@mergeline/sync';
import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type MetricData,
} from '@opentelemetry/sdk-metrics';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { issueRoomToken } from './auth.js';
import { createRelayServer, type RelayServer } from './server.js';
import { SqliteStorage } from './storage/index.js';
import { telemetryConfig } from './telemetry.js';

const SECRET = 'instrumentation-secret-'.padEnd(48, 'x');

describe('relay instrumentation', () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function start() {
    // Parent/child links between spans need a context manager, as in the relay process.
    const contextManager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(contextManager);
    cleanups.push(async () => {
      contextManager.disable();
      context.disable();
    });
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
    const meterProvider = new MeterProvider({ readers: [reader] });
    const spans = new InMemorySpanExporter();
    const tracerProvider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    });
    const storage = new SqliteStorage(':memory:');
    await storage.migrate();
    const server: RelayServer = createRelayServer({
      storage,
      tokenSecret: SECRET,
      allowedOrigins: ['http://app.test'],
      rooms: { idleRoomMs: 20, compactAfterUpdates: 1 },
      meter: meterProvider.getMeter('test'),
      tracer: tracerProvider.getTracer('test'),
    });
    const port = await server.listen(0, '127.0.0.1');
    cleanups.push(() => storage.close());
    cleanups.push(() => meterProvider.shutdown());
    cleanups.push(() => tracerProvider.shutdown());
    cleanups.push(() => server.close());

    const collect = async (): Promise<Map<string, MetricData>> => {
      await reader.forceFlush();
      const byName = new Map<string, MetricData>();
      for (const batch of exporter.getMetrics()) {
        for (const scope of batch.scopeMetrics) {
          for (const metric of scope.metrics) byName.set(metric.descriptor.name, metric);
        }
      }
      exporter.reset();
      return byName;
    };
    return { port, collect, spans };
  }

  function client(port: number, docId: string) {
    const doc = new Y.Doc();
    const provider = new SyncProvider(
      doc,
      docId,
      webSocketTransport(`ws://127.0.0.1:${port}/rooms/${docId}`),
      { token: issueRoomToken(SECRET, docId, 60).token },
    );
    cleanups.push(() => provider.destroyAsync());
    return { doc, provider };
  }

  const sum = (metric: MetricData | undefined, attributes: Record<string, unknown> = {}) =>
    (metric?.dataPoints ?? [])
      .filter((point) =>
        Object.entries(attributes).every(([key, value]) => point.attributes[key] === value),
      )
      .reduce((total, point) => {
        const value = point.value as number | { count: number };
        return total + (typeof value === 'number' ? value : value.count);
      }, 0);

  it('records the golden metrics and spans of a sync session', async () => {
    const { port, collect, spans } = await start();
    const a = client(port, 'metrics-doc');
    const b = client(port, 'metrics-doc');
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    a.doc.getText('t').insert(0, 'hello');
    await a.provider.whenSynced();
    await new Promise((resolve) => setTimeout(resolve, 50));

    let metrics = await collect();
    expect(sum(metrics.get('mergeline.relay.rooms.active'))).toBe(1);
    expect(sum(metrics.get('mergeline.relay.clients.connected'))).toBe(2);
    expect(sum(metrics.get('mergeline.relay.handshake.duration'))).toBe(2);
    expect(sum(metrics.get('mergeline.relay.updates'), { result: 'committed' })).toBe(1);
    expect(sum(metrics.get('mergeline.relay.update.bytes'), { direction: 'in' })).toBeGreaterThan(
      0,
    );
    expect(sum(metrics.get('mergeline.relay.update.bytes'), { direction: 'out' })).toBeGreaterThan(
      0,
    );
    expect(sum(metrics.get('mergeline.relay.network.bytes'), { direction: 'in' })).toBeGreaterThan(
      0,
    );
    expect(sum(metrics.get('mergeline.relay.storage.append.duration'))).toBe(1);

    // Leaving empties the room: it is evicted and compacted.
    await a.provider.destroyAsync();
    await b.provider.destroyAsync();
    await expect
      .poll(async () => sum((await collect()).get('mergeline.relay.compaction.duration')))
      .toBe(1);
    metrics = await collect();
    expect(sum(metrics.get('mergeline.relay.rooms.active'))).toBe(0);

    const names = spans.getFinishedSpans().map((span) => span.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'room.load',
        'sync.handshake',
        'sync.update',
        'storage.append',
        'room.compact',
      ]),
    );
    const append = spans.getFinishedSpans().find((span) => span.name === 'storage.append')!;
    const update = spans.getFinishedSpans().find((span) => span.name === 'sync.update')!;
    expect(append.parentSpanContext?.spanId).toBe(update.spanContext().spanId);
  });

  it('counts refused messages by reason', async () => {
    const { port, collect } = await start();
    const socket = new WebSocket(`ws://127.0.0.1:${port}/rooms/doc`);
    await new Promise((resolve) => (socket.onopen = resolve));
    socket.send('not binary');
    await new Promise((resolve) => (socket.onclose = resolve));
    const metrics = await collect();
    const rejections = metrics.get('mergeline.relay.rejections');
    expect(sum(rejections, { reason: 'text_frame' })).toBe(1);
  });
});

describe('telemetryConfig', () => {
  it('is off without an OTLP endpoint', () => {
    expect(telemetryConfig({}).enabled).toBe(false);
    expect(telemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' })).toEqual({
      enabled: true,
      traces: true,
      metrics: true,
      serviceName: 'mergeline-relay',
      sampleRatio: 0.1,
      metricIntervalMs: 10_000,
    });
    expect(
      telemetryConfig({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
        OTEL_SDK_DISABLED: 'true',
      }).enabled,
    ).toBe(false);
    expect(
      telemetryConfig({ OTEL_TRACES_SAMPLER_ARG: '0.25', OTEL_METRIC_EXPORT_INTERVAL: '5000' }),
    ).toMatchObject({ sampleRatio: 0.25, metricIntervalMs: 5_000 });
  });

  it('enables each signal on its own', () => {
    expect(
      telemetryConfig({ OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://collector:4318/v1/metrics' }),
    ).toMatchObject({ enabled: true, traces: false, metrics: true });
    expect(
      telemetryConfig({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://collector:4318/v1/traces' }),
    ).toMatchObject({ enabled: true, traces: true, metrics: false });
    expect(
      telemetryConfig({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
        OTEL_TRACES_EXPORTER: 'none',
      }),
    ).toMatchObject({ enabled: true, traces: false, metrics: true });
    expect(
      telemetryConfig({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
        OTEL_TRACES_EXPORTER: 'none',
        OTEL_METRICS_EXPORTER: 'none',
      }).enabled,
    ).toBe(false);
  });
});
