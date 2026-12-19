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
  /** True when at least one signal is exported. */
  enabled: boolean;
  /** Spans are exported (an endpoint for traces is set and the traces exporter is not `none`). */
  traces: boolean;
  /** Metrics are exported (an endpoint for metrics is set and the exporter is not `none`). */
  metrics: boolean;
  serviceName: string;
  /** Fraction of traces kept (parent-based), from `OTEL_TRACES_SAMPLER_ARG`. */
  sampleRatio: number;
  /** How often metrics are pushed, from `OTEL_METRIC_EXPORT_INTERVAL`. */
  metricIntervalMs: number;
}

/** Share of traces kept when `OTEL_TRACES_SAMPLER_ARG` is not set. */
export const DEFAULT_SAMPLE_RATIO = 0.1;

export interface Telemetry {
  readonly config: TelemetryConfig;
  /** Flushes and stops the exporters. */
  shutdown(): Promise<void>;
}

/**
 * Reads the standard OpenTelemetry variables. Each signal is exported on its own: traces when
 * `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or the shared `OTEL_EXPORTER_OTLP_ENDPOINT` is set and
 * `OTEL_TRACES_EXPORTER` is not `none`, metrics likewise with the `METRICS` variables. Setting
 * only a metrics endpoint therefore never starts a trace exporter that would fall back to the
 * SDK's localhost default. `OTEL_SDK_DISABLED=true` turns everything off.
 */
export function telemetryConfig(env: NodeJS.ProcessEnv = process.env): TelemetryConfig {
  const disabled = env.OTEL_SDK_DISABLED?.trim().toLowerCase() === 'true';
  const signal = (endpoint: string | undefined, exporter: string | undefined) =>
    !disabled &&
    Boolean(endpoint?.trim() || env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) &&
    (exporter?.trim().toLowerCase() || 'otlp') !== 'none';
  const traces = signal(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, env.OTEL_TRACES_EXPORTER);
  const metrics = signal(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, env.OTEL_METRICS_EXPORTER);
  const ratio = Number(env.OTEL_TRACES_SAMPLER_ARG || DEFAULT_SAMPLE_RATIO);
  const interval = Number(env.OTEL_METRIC_EXPORT_INTERVAL ?? 10_000);
  return {
    enabled: traces || metrics,
    traces,
    metrics,
    serviceName: env.OTEL_SERVICE_NAME || 'mergeline-relay',
    sampleRatio: Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : DEFAULT_SAMPLE_RATIO,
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

  const providers: Array<{ shutdown(): Promise<void> }> = [];
  if (config.traces) {
    const tracerProvider = new TracerProvider({
      resource,
      sampler: new ParentBasedSampler({
        root: new TraceIdRatioBasedSampler(config.sampleRatio),
      }),
      spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })],
    });
    trace.setGlobalTracerProvider(tracerProvider);
    providers.push(tracerProvider);
  }
  if (config.metrics) {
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
    providers.push(meterProvider);
  }

  return {
    config,
    async shutdown() {
      await Promise.allSettled(providers.map((provider) => provider.shutdown()));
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
