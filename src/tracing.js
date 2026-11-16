/**
 * OpenTelemetry-shaped tracing: a trace id, spans with ids, parents, start and end times,
 * attributes and events. The export is plain JSON.
 */
import { createRng } from "./rng.js";

export class Span {
  constructor(tracer, name, parent, attributes) {
    this.tracer = tracer;
    this.traceId = tracer.traceId;
    this.spanId = tracer.rng.hex(16);
    this.parentSpanId = parent?.spanId ?? null;
    this.name = name;
    this.startTimeMs = tracer.clock.now();
    this.endTimeMs = null;
    this.status = { code: "UNSET", message: "" };
    this.attributes = { ...attributes };
    this.events = [];
  }

  setAttribute(key, value) { this.attributes[key] = value; return this; }

  addEvent(name, attributes = {}) { this.events.push({ name, timeMs: this.tracer.clock.now(), attributes }); return this; }

  end(code = "OK", message = "") {
    this.endTimeMs = this.tracer.clock.now();
    this.status = { code, message };
    return this;
  }

  toJSON() {
    return {
      traceId: this.traceId, spanId: this.spanId, parentSpanId: this.parentSpanId, name: this.name,
      startTimeMs: this.startTimeMs, endTimeMs: this.endTimeMs, durationMs: (this.endTimeMs ?? this.startTimeMs) - this.startTimeMs,
      status: this.status, attributes: this.attributes, events: this.events,
    };
  }
}

export class Tracer {
  /** @param {{clock: {now():number}, seed?: number, service?: string}} opts */
  constructor({ clock, seed = 1, service = "agent-runtime" }) {
    this.clock = clock;
    this.rng = createRng(seed);
    this.traceId = this.rng.hex(32);
    this.service = service;
    /** @type {Span[]} */ this.spans = [];
  }

  startSpan(name, { parent = null, attributes = {} } = {}) {
    const span = new Span(this, name, parent, attributes);
    this.spans.push(span);
    this.onStart?.(span);
    return span;
  }

  export() {
    return { traceId: this.traceId, resource: { "service.name": this.service }, spans: this.spans.map((s) => s.toJSON()) };
  }
}
