/**
 * Lightweight OpenTelemetry-compatible observability for BeanAlis.
 * - Spans + counters + histograms
 * - Console exporter (dev)
 * - OTLP/HTTP JSON exporter (BEANALIS_OTEL_ENDPOINT)
 * No heavy OTEL SDK dependency — pure fetch + structured events.
 */

export type AttributeValue = string | number | boolean | undefined;
export type Attributes = Record<string, AttributeValue>;

export interface Span {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startTime: number;
  endTime?: number;
  status: "ok" | "error" | "unset";
  attributes: Attributes;
  events: Array<{ name: string; time: number; attributes?: Attributes }>;
  setAttribute(key: string, value: AttributeValue): void;
  addEvent(name: string, attributes?: Attributes): void;
  recordException(err: unknown): void;
  end(status?: "ok" | "error"): void;
}

export interface MeterCounter {
  add(value: number, attributes?: Attributes): void;
}

export interface MeterHistogram {
  record(value: number, attributes?: Attributes): void;
}

export interface TelemetryConfig {
  serviceName?: string;
  serviceVersion?: string;
  /** e.g. http://localhost:4318/v1/traces */
  otlpEndpoint?: string;
  /** Enable console JSON lines */
  console?: boolean;
  /** Sample rate 0..1 (default 1) */
  sampleRate?: number;
  enabled?: boolean;
}

interface FinishedSpan {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startTime: number;
  endTime: number;
  status: "ok" | "error" | "unset";
  attributes: Attributes;
  events: Array<{ name: string; time: number; attributes?: Attributes }>;
}

interface MetricPoint {
  kind: "counter" | "histogram";
  name: string;
  value: number;
  attributes: Attributes;
  time: number;
}

function hexId(bytes: number): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

class SpanImpl implements Span {
  endTime?: number;
  status: "ok" | "error" | "unset" = "unset";
  attributes: Attributes = {};
  events: Array<{ name: string; time: number; attributes?: Attributes }> = [];

  constructor(
    public name: string,
    public traceId: string,
    public spanId: string,
    public parentSpanId: string | undefined,
    public startTime: number,
    private onEnd: (s: FinishedSpan) => void
  ) {}

  setAttribute(key: string, value: AttributeValue): void {
    if (value !== undefined) this.attributes[key] = value;
  }

  addEvent(name: string, attributes?: Attributes): void {
    this.events.push({ name, time: Date.now(), attributes });
  }

  recordException(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    this.status = "error";
    this.addEvent("exception", {
      "exception.message": message,
      "exception.type": err instanceof Error ? err.name : "Error",
    });
  }

  end(status?: "ok" | "error"): void {
    if (this.endTime) return;
    this.endTime = Date.now();
    if (status) this.status = status;
    else if (this.status === "unset") this.status = "ok";
    this.onEnd({
      name: this.name,
      traceId: this.traceId,
      spanId: this.spanId,
      parentSpanId: this.parentSpanId,
      startTime: this.startTime,
      endTime: this.endTime,
      status: this.status,
      attributes: { ...this.attributes },
      events: [...this.events],
    });
  }
}

class Telemetry {
  private config: Required<TelemetryConfig>;
  private finished: FinishedSpan[] = [];
  private metrics: MetricPoint[] = [];
  private active = new Map<string, SpanImpl>();
  private flushTimer?: ReturnType<typeof setInterval>;

  constructor(config: TelemetryConfig = {}) {
    this.config = {
      serviceName: config.serviceName ?? "beanalis",
      serviceVersion: config.serviceVersion ?? "0.0.1",
      otlpEndpoint:
        config.otlpEndpoint ??
        process.env.BEANALIS_OTEL_ENDPOINT ??
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT ??
        "",
      console:
        config.console ??
        (process.env.BEANALIS_OTEL_CONSOLE === "1" ||
          process.env.OTEL_LOGS_EXPORTER === "console"),
      sampleRate: config.sampleRate ?? Number(process.env.BEANALIS_OTEL_SAMPLE ?? "1"),
      enabled:
        config.enabled ??
        (process.env.BEANALIS_OTEL !== "0" &&
          (process.env.BEANALIS_OTEL === "1" ||
            !!process.env.BEANALIS_OTEL_ENDPOINT ||
            !!process.env.OTEL_EXPORTER_OTLP_ENDPOINT ||
            process.env.BEANALIS_OTEL_CONSOLE === "1")),
    };
    if (this.config.enabled && this.config.otlpEndpoint) {
      this.flushTimer = setInterval(() => void this.flush(), 5000);
      this.flushTimer.unref?.();
    }
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  configure(partial: TelemetryConfig): void {
    Object.assign(this.config, partial);
    if (partial.enabled !== undefined) this.config.enabled = partial.enabled;
  }

  startSpan(name: string, attributes?: Attributes, parent?: Span): Span {
    if (!this.config.enabled || Math.random() > this.config.sampleRate) {
      return noopSpan(name);
    }
    const traceId = parent?.traceId ?? hexId(16);
    const spanId = hexId(8);
    const span = new SpanImpl(
      name,
      traceId,
      spanId,
      parent?.spanId,
      Date.now(),
      (finished) => this.recordSpan(finished)
    );
    if (attributes) {
      for (const [k, v] of Object.entries(attributes)) span.setAttribute(k, v);
    }
    this.active.set(spanId, span);
    return span;
  }

  async withSpan<T>(
    name: string,
    fn: (span: Span) => Promise<T> | T,
    attributes?: Attributes,
    parent?: Span
  ): Promise<T> {
    const span = this.startSpan(name, attributes, parent);
    try {
      const result = await fn(span);
      span.end("ok");
      return result;
    } catch (err) {
      span.recordException(err);
      span.end("error");
      throw err;
    }
  }

  counter(name: string): MeterCounter {
    return {
      add: (value, attributes = {}) => {
        if (!this.config.enabled) return;
        this.metrics.push({
          kind: "counter",
          name,
          value,
          attributes,
          time: Date.now(),
        });
      },
    };
  }

  histogram(name: string): MeterHistogram {
    return {
      record: (value, attributes = {}) => {
        if (!this.config.enabled) return;
        this.metrics.push({
          kind: "histogram",
          name,
          value,
          attributes,
          time: Date.now(),
        });
      },
    };
  }

  /** Convenience: record model call latency + tokens */
  recordModelCall(info: {
    model: string;
    latencyMs: number;
    promptTokens?: number;
    completionTokens?: number;
    ok: boolean;
    operation?: string;
  }): void {
    if (!this.config.enabled) return;
    this.histogram("beanalis.model.latency_ms").record(info.latencyMs, {
      model: info.model,
      operation: info.operation ?? "chat",
      ok: info.ok,
    });
    this.counter("beanalis.model.calls").add(1, {
      model: info.model,
      ok: info.ok,
    });
    if (info.promptTokens != null) {
      this.counter("beanalis.tokens.prompt").add(info.promptTokens, { model: info.model });
    }
    if (info.completionTokens != null) {
      this.counter("beanalis.tokens.completion").add(info.completionTokens, {
        model: info.model,
      });
    }
  }

  recordAgentStep(info: {
    step: number;
    model: string;
    latencyMs: number;
    toolCount: number;
  }): void {
    if (!this.config.enabled) return;
    this.histogram("beanalis.agent.step_latency_ms").record(info.latencyMs, {
      model: info.model,
    });
    this.counter("beanalis.agent.steps").add(1, { model: info.model });
    this.counter("beanalis.agent.tools").add(info.toolCount, { model: info.model });
  }

  private recordSpan(span: FinishedSpan): void {
    this.active.delete(span.spanId);
    this.finished.push(span);
    if (this.config.console) {
      const dur = span.endTime - span.startTime;
      console.error(
        JSON.stringify({
          otel: "span",
          name: span.name,
          traceId: span.traceId,
          spanId: span.spanId,
          durationMs: dur,
          status: span.status,
          attributes: span.attributes,
        })
      );
    }
    if (this.finished.length >= 32) void this.flush();
  }

  async flush(): Promise<void> {
    if (!this.config.enabled) return;
    const spans = this.finished.splice(0, this.finished.length);
    const metrics = this.metrics.splice(0, this.metrics.length);
    if (!spans.length && !metrics.length) return;

    if (this.config.console && metrics.length) {
      for (const m of metrics) {
        console.error(JSON.stringify({ otel: "metric", ...m }));
      }
    }

    const endpoint = this.config.otlpEndpoint.replace(/\/$/, "");
    if (!endpoint) return;

    try {
      if (spans.length) {
        const tracesUrl = endpoint.endsWith("/v1/traces")
          ? endpoint
          : `${endpoint}/v1/traces`;
        await fetch(tracesUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(toOtlpTraces(spans, this.config)),
        });
      }
      if (metrics.length) {
        const metricsUrl = endpoint.includes("/v1/")
          ? endpoint.replace(/\/v1\/traces$/, "/v1/metrics")
          : `${endpoint}/v1/metrics`;
        await fetch(metricsUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(toOtlpMetrics(metrics, this.config)),
        });
      }
    } catch {
      // never break the app for telemetry
    }
  }

  async shutdown(): Promise<void> {
    if (this.flushTimer) clearInterval(this.flushTimer);
    await this.flush();
  }
}

function noopSpan(name: string): Span {
  return {
    name,
    traceId: "0",
    spanId: "0",
    startTime: Date.now(),
    status: "unset",
    attributes: {},
    events: [],
    setAttribute() {},
    addEvent() {},
    recordException() {},
    end() {},
  };
}

function toOtlpTraces(
  spans: FinishedSpan[],
  config: Required<TelemetryConfig>
): unknown {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: config.serviceName } },
            {
              key: "service.version",
              value: { stringValue: config.serviceVersion },
            },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "beanalis", version: config.serviceVersion },
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              parentSpanId: s.parentSpanId,
              name: s.name,
              kind: 1,
              startTimeUnixNano: String(s.startTime * 1_000_000),
              endTimeUnixNano: String(s.endTime * 1_000_000),
              attributes: Object.entries(s.attributes)
                .filter(([, v]) => v !== undefined)
                .map(([key, value]) => attrKv(key, value!)),
              status: {
                code: s.status === "error" ? 2 : s.status === "ok" ? 1 : 0,
              },
              events: s.events.map((e) => ({
                timeUnixNano: String(e.time * 1_000_000),
                name: e.name,
                attributes: Object.entries(e.attributes ?? {})
                  .filter(([, v]) => v !== undefined)
                  .map(([key, value]) => attrKv(key, value!)),
              })),
            })),
          },
        ],
      },
    ],
  };
}

function toOtlpMetrics(
  metrics: MetricPoint[],
  config: Required<TelemetryConfig>
): unknown {
  const byName = new Map<string, MetricPoint[]>();
  for (const m of metrics) {
    const list = byName.get(m.name) ?? [];
    list.push(m);
    byName.set(m.name, list);
  }
  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: config.serviceName } },
          ],
        },
        scopeMetrics: [
          {
            scope: { name: "beanalis" },
            metrics: [...byName.entries()].map(([name, points]) => {
              const isHist = points[0]?.kind === "histogram";
              if (isHist) {
                return {
                  name,
                  histogram: {
                    dataPoints: points.map((p) => ({
                      timeUnixNano: String(p.time * 1_000_000),
                      count: 1,
                      sum: p.value,
                      bucketCounts: [0, 1],
                      explicitBounds: [p.value],
                      attributes: Object.entries(p.attributes)
                        .filter(([, v]) => v !== undefined)
                        .map(([k, v]) => attrKv(k, v!)),
                    })),
                    aggregationTemporality: 2,
                  },
                };
              }
              return {
                name,
                sum: {
                  dataPoints: points.map((p) => ({
                    timeUnixNano: String(p.time * 1_000_000),
                    asDouble: p.value,
                    attributes: Object.entries(p.attributes)
                      .filter(([, v]) => v !== undefined)
                      .map(([k, v]) => attrKv(k, v!)),
                  })),
                  aggregationTemporality: 2,
                  isMonotonic: true,
                },
              };
            }),
          },
        ],
      },
    ],
  };
}

function attrKv(key: string, value: string | number | boolean) {
  if (typeof value === "string") return { key, value: { stringValue: value } };
  if (typeof value === "boolean") return { key, value: { boolValue: value } };
  return { key, value: { doubleValue: value } };
}

/** Process-wide singleton */
export const telemetry = new Telemetry();

export function initTelemetry(config?: TelemetryConfig): Telemetry {
  if (config) telemetry.configure({ ...config, enabled: config.enabled ?? true });
  return telemetry;
}

export type { Telemetry };
