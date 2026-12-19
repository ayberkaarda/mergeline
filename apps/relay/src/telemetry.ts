import { context, metrics, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import {
  defaultResource,
  detectResources,
  envDetector,
  resourceFromAttributes,
} from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';

export interface TelemetryConfig {
  /** True when an OTLP endpoint is configured; without one nothing is exported. */
  enabled: boolean;
  serviceName: string;
  /** Fraction of traces kept (parent-based), from `OTEL_TRACES_SAMPLER_ARG`. */
  sampleRatio: number;
  /** How often metrics are pushed, from `OTEL_METRIC_EXPORT_INTERVAL`. */
  metricIntervalMs: number;
}

export interface Telemetry {
  readonly config: TelemetryConfig;
  /** Flushes and stops the exporters. */
  shutdown(): Promise<void>;
}

/**
 * Reads the standard OpenTelemetry variables. Export is on when `OTEL_EXPORTER_OTLP_ENDPOINT`
 * (or a signal-specific endpoint) is set and `OTEL_SDK_DISABLED` is not `true`.
 */
export function telemetryConfig(env: NodeJS.ProcessEnv = process.env): TelemetryConfig {
  const endpoint =
    env.OTEL_EXPORTER_OTLP_ENDPOINT ||
    env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
    env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT;
  const ratio = Number(env.OTEL_TRACES_SAMPLER_ARG ?? 1);
  const interval = Number(env.OTEL_METRIC_EXPORT_INTERVAL ?? 10_000);
  return {
    enabled: Boolean(endpoint) && env.OTEL_SDK_DISABLED?.toLowerCase() !== 'true',
    serviceName: env.OTEL_SERVICE_NAME || 'mergeline-relay',
    sampleRatio: Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 1,
    metricIntervalMs: Number.isFinite(interval) && interval >= 1_000 ? interval : 10_000,
  };
}

/**
 * Installs the global tracer and meter providers with OTLP/HTTP exporters. When telemetry is off
 * nothing is installed and the OpenTelemetry API stays a no-op, so instrumented code costs next
 * to nothing.
 */
export function startTelemetry(config: TelemetryConfig, version = '0.0.0'): Telemetry {
  if (!config.enabled) return { config, shutdown: () => Promise.resolve() };

  const resource = defaultResource()
    .merge(
      resourceFromAttributes({
        [ATTR_SERVICE_NAME]: config.serviceName,
        [ATTR_SERVICE_VERSION]: version,
      }),
    )
    // OTEL_RESOURCE_ATTRIBUTES and OTEL_SERVICE_NAME still win.
    .merge(detectResources({ detectors: [envDetector] }));

  const contextManager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(contextManager);

  const tracerProvider = new TracerProvider({
    resource,
    sampler: new ParentBasedSampler({
      root: new TraceIdRatioBasedSampler(config.sampleRatio),
    }),
    spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })],
  });
  trace.setGlobalTracerProvider(tracerProvider);

  const meterProvider = new MeterProvider({
    resource,
    readers: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter(),
        exportIntervalMillis: config.metricIntervalMs,
      }),
    ],
  });
  metrics.setGlobalMeterProvider(meterProvider);

  return {
    config,
    async shutdown() {
      await Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown()]);
      contextManager.disable();
    },
  };
}

/** Trace id of the active span, for log correlation; `undefined` outside a sampled span. */
export function activeTraceId(): string | undefined {
  const span = trace.getActiveSpan();
  if (!span) return undefined;
  const { traceId, traceFlags } = span.spanContext();
  // Bit 0 = sampled: an unsampled trace id would point at nothing in Tempo.
  return traceFlags & 1 ? traceId : undefined;
}
