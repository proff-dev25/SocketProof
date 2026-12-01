/**
 * Recorder — connects to a WebSocket target and records every frame with
 * tMs measured from connect into a replayable trace.
 *
 *  - live mode (--url): passive listen for `seconds`; the trace captures
 *    whatever the server pushes (server→client traffic).
 *  - demo mode (--demo): spawns the bundled chat fixture on an ephemeral port
 *    and drives a SCRIPTED, deterministic client conversation
 *    (join → messages → backlog requests → duplicate join quirk → leave),
 *    so the recorded trace — and everything derived from it — is byte-stable.
 *
 * Hard timeouts everywhere: connect 5s, ack waits 2s, overall watchdog
 * seconds + 3s. Long operations always terminate.
 */
import { ensureFixture } from "./fixture-manager";
import { sleep } from "./prng";
import { emptyTrace, eventOf, saveTrace } from "./trace";
import { WsSession } from "./ws";
import type { RecordRun, Trace, TraceEvent } from "./types";

export interface ScriptStep {
  waitMs: number;
  event: string;
  data: Record<string, unknown>;
  ackId: string;
}

/**
 * The deterministic demo conversation. Timing margins are wide on purpose:
 *  - step 5 re-joins `lobby` ~250ms after step 2 → inside the fixture's 1s
 *    duplicate-join window → the planted quirk fires exactly once (extra
 *    backlog frame, deliberately exercised).
 *  - step 10 waits 1100ms first → outside the window → no quirk.
 */
export const DEMO_SCRIPT: ScriptStep[] = [
  { waitMs: 60, event: "join", data: { room: "lobby", user: "u1" }, ackId: "a1" },
  { waitMs: 60, event: "message", data: { room: "lobby", user: "u1", text: "m1" }, ackId: "a2" },
  { waitMs: 60, event: "message", data: { room: "lobby", user: "u1", text: "m2" }, ackId: "a3" },
  { waitMs: 60, event: "join", data: { room: "lobby", user: "u1", since: 0 }, ackId: "a4" },
  { waitMs: 60, event: "message", data: { room: "lobby", user: "u1", text: "m3" }, ackId: "a5" },
  { waitMs: 60, event: "message", data: { room: "dev", user: "u1", text: "d1" }, ackId: "a6" },
  { waitMs: 60, event: "join", data: { room: "dev", user: "u1", since: 0 }, ackId: "a7" },
  { waitMs: 60, event: "message", data: { room: "dev", user: "u1", text: "d2" }, ackId: "a8" },
  { waitMs: 1100, event: "join", data: { room: "lobby", user: "u1", since: 2 }, ackId: "a9" },
];

function withWatchdog<T>(p: Promise<T>, capMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), capMs);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

export interface RecordOptions {
  url?: string;
  demo?: boolean;
  seconds?: number;
  /** save to <root>/data/traces (true) or keep in memory (false) */
  save?: boolean;
  name?: string;
  onEvent?: (ev: TraceEvent) => void;
}

export interface RecordOutcome {
  trace: Trace;
  run: RecordRun;
}

function toRun(trace: Trace, name: string | null, path: string | null): RecordRun {
  let out = 0;
  let inN = 0;
  let info = 0;
  for (const ev of trace.events) {
    if (ev.dir === "out") out += 1;
    else if (ev.dir === "in") inN += 1;
    else info += 1;
  }
  return {
    name,
    path,
    url: trace.meta.url,
    mode: trace.meta.mode ?? "live",
    frames: trace.events.length,
    out,
    in: inN,
    info,
    durationMs: trace.meta.durationMs,
    events: trace.events,
  };
}

export async function recordSession(opts: RecordOptions): Promise<RecordOutcome> {
  let url: string;
  let mode: "live" | "scripted";
  if (opts.demo) {
    const fx = await ensureFixture();
    url = fx.url;
    mode = "scripted";
  } else if (opts.url) {
    if (!/^wss?:\/\//.test(opts.url)) throw new Error(`--url must be a ws:// or wss:// URL (got "${opts.url}")`);
    url = opts.url;
    mode = "live";
  } else {
    throw new Error("record requires --url <ws://host:port> or --demo");
  }

  const seconds = opts.demo ? 10 : Math.max(1, Math.min(opts.seconds ?? 10, 120));
  const trace = emptyTrace(url, mode);

  const session = await WsSession.connect(url, 5000);
  eventOf(trace, 0, "info", "open", { data: { url } });

  try {
    if (mode === "scripted") {
      await runScriptedConversation(session, trace, opts.onEvent);
    } else {
      session.onFrame = (f) => {
        const ev = eventOf(trace, f.tMs, "in", "message", f.envelope
          ? { event: f.envelope.event, data: f.envelope.data, ackId: f.envelope.ackId }
          : { raw: f.raw });
        opts.onEvent?.(ev);
      };
      await withWatchdog(sleep(seconds * 1000), seconds * 1000 + 3000, `recording watchdog fired (${seconds + 3}s cap)`);
    }
  } finally {
    const closeT = session.elapsedMs();
    await session.close();
    eventOf(trace, closeT, "info", "close", { data: { code: session.closeCode ?? 1000 } });
  }

  if (opts.save) {
    const saved = saveTrace(trace, opts.name);
    return { trace, run: toRun(trace, saved.name, saved.path) };
  }
  return { trace, run: toRun(trace, null, null) };
}

/** Drive the deterministic conversation; every send waits for its __ack (2s hard). */
export async function runScriptedConversation(
  session: WsSession,
  trace: Trace,
  onEvent?: (ev: TraceEvent) => void,
): Promise<void> {
  session.onFrame = (f) => {
    const ev = eventOf(trace, f.tMs, "in", "message", f.envelope
      ? { event: f.envelope.event, data: f.envelope.data, ackId: f.envelope.ackId }
      : { raw: f.raw });
    onEvent?.(ev);
  };
  for (const step of DEMO_SCRIPT) {
    await sleep(step.waitMs);
    session.sendEnvelope(step.event, step.data, step.ackId);
    eventOf(trace, session.elapsedMs(), "out", "message", { event: step.event, data: step.data, ackId: step.ackId });
    const ack = await session.waitForAck(step.ackId, 2000);
    if (!ack) {
      eventOf(trace, session.elapsedMs(), "info", "error", { raw: `no __ack for ${step.ackId} within 2000ms` });
    }
  }
  // Settle window: the last join's `joined` + `backlog` replies race the socket
  // close (waitForAck resolves on the __ack, before the async replies flush).
  // A fixed drain makes the demo recording byte-stable (golden: 33 frames).
  await sleep(250);
}
