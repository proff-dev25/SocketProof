/**
 * Contract builder — turns a recorded trace into the per-event payload contract:
 *   { events: { [name]: {count, schema, ack:{seen,timeouts}} }, raw: {count, schema} }
 * Ack tracking: an OUT frame carrying ackId is "seen" when the trace contains a
 * matching __ack reply; otherwise it counts as a recording-time timeout.
 */
import type { Contract, EventContract, Trace, TraceEvent } from "./types";
import { inferSchema } from "./schema";

export function buildContract(trace: Trace): Contract {
  const events: Record<string, EventContract & { samples: unknown[] }> = {};
  const rawSamples: unknown[] = [];

  const ackSeenIds = new Set<string>();
  for (const ev of trace.events) {
    if (ev.dir === "in" && ev.kind === "message" && ev.event === "__ack") {
      const ackId = (ev.data as { ackId?: unknown } | undefined)?.ackId;
      if (typeof ackId === "string") ackSeenIds.add(ackId);
    }
  }

  for (const ev of trace.events) {
    if (ev.kind !== "message") continue;
    if (ev.event === undefined) {
      rawSamples.push(ev.raw ?? ev.data);
      continue;
    }
    const slot = (events[ev.event] ??= { count: 0, schema: { type: "unknown" }, ack: { seen: 0, timeouts: 0 }, samples: [] });
    slot.count += 1;
    slot.samples.push(ev.data);
  }

  const outAckStats = new Map<string, { seen: number; timeouts: number }>();
  for (const ev of trace.events) {
    if (ev.dir !== "out" || ev.kind !== "message" || typeof ev.ackId !== "string") continue;
    const stats = outAckStats.get(ev.event!) ?? { seen: 0, timeouts: 0 };
    if (ackSeenIds.has(ev.ackId)) stats.seen += 1;
    else stats.timeouts += 1;
    outAckStats.set(ev.event!, stats);
  }

  const result: Contract = { events: {}, raw: { count: rawSamples.length, schema: inferSchema(rawSamples) } };
  for (const [name, slot] of Object.entries(events)) {
    const clean: EventContract = {
      count: slot.count,
      schema: inferSchema(slot.samples),
      ack: outAckStats.get(name) ?? { seen: 0, timeouts: 0 },
    };
    result.events[name] = clean;
  }
  return result;
}

export function contractEventNames(contract: Contract): string[] {
  return Object.keys(contract.events).sort();
}

/** Replayed OUT message events (dir==="out", kind==="message", named). */
export function outMessageEvents(trace: Trace): TraceEvent[] {
  return trace.events.filter((e) => e.dir === "out" && e.kind === "message" && typeof e.event === "string");
}
