# Observability

The relay reports metrics and traces through OpenTelemetry and writes structured JSON logs that
carry the trace id. Compose ships a ready stack: an OpenTelemetry Collector, Prometheus, Tempo and
Grafana with a provisioned dashboard.

```sh
docker compose -f deploy/docker-compose.yml --profile observability --profile demo up --build
```

| Service    | URL                                            | Notes                                           |
| ---------- | ---------------------------------------------- | ----------------------------------------------- |
| Grafana    | http://localhost:3000                          | Opens on the "Mergeline relay" dashboard        |
| Prometheus | http://localhost:9090                          | Loopback only                                   |
| Tempo      | via Grafana (Explore, data source "Tempo")     | No host port                                    |
| Collector  | `otel-collector:4318` (OTLP/HTTP), inside only | Metrics for Prometheus on `otel-collector:8889` |

Grafana allows anonymous viewing; the admin password is `GRAFANA_ADMIN_PASSWORD` (change the
default outside a demo). Host ports move with `GRAFANA_PORT` and `PROMETHEUS_PORT`.

The `demo` profile adds `loadgen`: bot clients (real sync providers over WebSockets) typing into
three shared rooms, going offline now and then and catching up on reconnect; a solo room whose
only visitor leaves for longer than the idle timeout, so the room is evicted and compacted; and a
client with a forged token that is refused. That keeps every panel of the dashboard busy. Open
`http://localhost:8080/d/demo-room-1` in the web app to watch the bots type.

![Mergeline relay dashboard](images/grafana-relay.png)

## Data flow

```mermaid
flowchart LR
  R["relay<br/>OpenTelemetry SDK"] -- "OTLP/HTTP :4318<br/>metrics every 5 s, spans in batches" --> C["otel-collector"]
  C -- "OTLP gRPC" --> T[("Tempo")]
  C -- ":8889 /metrics" --> P[("Prometheus<br/>scrape every 5 s")]
  P --> G["Grafana"]
  T --> G
  R -- "JSON logs with trace_id" --> L["docker logs"]
```

Metrics go through the collector rather than a `/metrics` endpoint on the relay: one OTLP
connection carries both signals, the relay opens no second port, and swapping the backend
(another Prometheus, a hosted service) is a collector change only.

## Configuration

Telemetry is off unless an OTLP endpoint is set; then the OpenTelemetry API stays a no-op and
costs next to nothing. The relay reads the standard variables:

| Variable                      | Default (Compose)            | Meaning                                    |
| ----------------------------- | ---------------------------- | ------------------------------------------ |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://otel-collector:4318` | OTLP/HTTP endpoint; empty turns export off |
| `OTEL_SDK_DISABLED`           | `false`                      | `true` turns export off                    |
| `OTEL_SERVICE_NAME`           | `mergeline-relay`            | `service.name`, the Prometheus `job` label |
| `OTEL_METRIC_EXPORT_INTERVAL` | `5000` (SDK default 10000)   | Milliseconds between metric pushes         |
| `OTEL_TRACES_SAMPLER_ARG`     | `1`                          | Share of traces kept (parent-based ratio)  |
| `OTEL_RESOURCE_ATTRIBUTES`    | (unset)                      | Extra resource attributes                  |

Without the `observability` profile the default endpoint does not resolve and exports fail
quietly; set `OTEL_SDK_DISABLED=true` to skip them. Outside Compose (`pnpm dev:relay`) nothing is
exported unless you set the endpoint.

## Golden metrics

Prometheus names, as produced by the collector's Prometheus exporter (`_total` for counters, the
unit as a suffix):

| Metric                                                 | Type      | Labels      | Meaning                                                                 |
| ------------------------------------------------------ | --------- | ----------- | ----------------------------------------------------------------------- |
| `mergeline_relay_rooms_active`                         | gauge     |             | Documents resident in memory                                            |
| `mergeline_relay_clients_connected`                    | gauge     |             | Open WebSocket connections                                              |
| `mergeline_relay_updates_total`                        | counter   | `result`    | Client updates: `committed`, or `duplicate` (acknowledged, not stored)  |
| `mergeline_relay_update_bytes_total`                   | counter   | `direction` | Yjs update bytes in from clients; out as broadcasts and handshake Diffs |
| `mergeline_relay_network_bytes_total`                  | counter   | `direction` | All WebSocket frame bytes                                               |
| `mergeline_relay_handshake_duration_milliseconds`      | histogram | `rejoin`    | Hello received until the whole Diff is handed to the socket             |
| `mergeline_relay_storage_append_duration_milliseconds` | histogram | `result`    | Appending one update to the log                                         |
| `mergeline_relay_room_load_duration_milliseconds`      | histogram |             | Hydrating a room from snapshot and log                                  |
| `mergeline_relay_compaction_duration_milliseconds`     | histogram | `result`    | Writing a snapshot and pruning the log it covers                        |
| `mergeline_relay_compaction_saved_bytes_total`         | counter   |             | Old snapshot plus replaced updates, minus the new snapshot              |
| `mergeline_relay_rejections_total`                     | counter   | `reason`    | Refused messages and connections                                        |

`reason` is one of the protocol error names (`bad_message`, `unauthorized`,
`unsupported_version`, `too_large`, `storage`, `overloaded`, `handshake_timeout`), or a
transport-level refusal: `origin_not_allowed`, `unknown_room_path`, `bad_request`, `text_frame`,
`slow_consumer`, `socket_error`, and `awareness_not_owned` for presence updates that speak for
another connection's client id (dropped, not disconnected).

Handshake latency is measured on the relay, so it covers token check, room load on first join,
Diff encoding and pacing, but not the network. The client-side view, connect until both replicas
match, is in [benchmarks.md](benchmarks.md#sync-protocol).

Useful queries:

```promql
# updates per second
sum(rate(mergeline_relay_updates_total{result="committed"}[1m]))
# p95 handshake latency
histogram_quantile(0.95, sum by (le) (rate(mergeline_relay_handshake_duration_milliseconds_bucket[5m])))
# rejected messages by reason
sum by (reason) (rate(mergeline_relay_rejections_total[5m]))
```

## Traces

| Span             | Parent           | Attributes                                   |
| ---------------- | ---------------- | -------------------------------------------- |
| `sync.handshake` | (root)           | `mergeline.doc_id`                           |
| `room.load`      | `sync.handshake` | `mergeline.doc_id`                           |
| `sync.update`    | (root)           | `mergeline.doc_id`, `mergeline.update_bytes` |
| `storage.append` | `sync.update`    | `mergeline.doc_id`                           |
| `room.compact`   | (root)           | `mergeline.doc_id`                           |

A failed span records the exception and has status `ERROR`. In Grafana, the "Recent traces" panel
lists them; Explore with TraceQL, for example `{name="sync.update" && duration > 20ms}`, finds
slow appends.

## Logs

One JSON object per line on stdout. Entries written while a sampled span is active carry its
`trace_id`, which can be pasted into Tempo:

```json
{
  "time": "2026-12-19T02:39:01.573Z",
  "level": "info",
  "msg": "compacted document",
  "trace_id": "f5c2faa52df3f2d1950b90beb32f8db6",
  "docId": "demo-room-1",
  "uptoSeq": 3344,
  "pruned": 2218,
  "bytesBefore": 52434,
  "bytesAfter": 18157,
  "ms": 9
}
```

## Files

- `apps/relay/src/telemetry.ts`: reads the environment, installs the tracer and meter providers.
- `apps/relay/src/instrumentation.ts`: the instruments, fed by the room host's observer hooks
  (`HostObserver` in `packages/sync/src/server.ts`) and the WebSocket layer.
- `apps/relay/src/loadgen.ts`: the demo load generator.
- `deploy/observability/`: collector, Prometheus and Tempo configuration, Grafana provisioning and
  the dashboard JSON.
