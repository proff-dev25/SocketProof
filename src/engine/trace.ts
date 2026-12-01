/**
 * Trace store — build, append, save and load SocketProof traces.
 * Layout: { meta: {url, recordedAt, durationMs, frameCount, seed?, mode?}, events: [...] }
 * Traces live under <root>/data/traces/ (created on demand).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TRACES_DIR, resolveUserPath } from "./paths";
import type { Trace, TraceEvent, TraceKind, TraceDir } from "./types";

export function emptyTrace(url: string, mode: "live" | "scripted"): Trace {
  return {
    meta: {
      url,
      recordedAt: new Date().toISOString(),
      durationMs: 0,
      frameCount: 0,
      mode,
    },
    events: [],
  };
}

export function appendEvent(trace: Trace, ev: Omit<TraceEvent, "seq">): TraceEvent {
  const full: TraceEvent = { ...ev, seq: trace.events.length + 1 };
  trace.events.push(full);
  trace.meta.frameCount = trace.events.length;
  trace.meta.durationMs = full.tMs;
  return full;
}

export function eventOf(
  trace: Trace,
  tMs: number,
  dir: TraceDir,
  kind: TraceKind,
  rest: Partial<TraceEvent> = {},
): TraceEvent {
  return appendEvent(trace, { tMs, dir, kind, ...rest });
}

/** Save a trace under <root>/data/traces/; returns the stored name + absolute path. */
export function saveTrace(trace: Trace, name?: string): { name: string; path: string } {
  mkdirSync(TRACES_DIR, { recursive: true });
  const safe =
    (name && name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^\.+/, "")) ||
    `trace-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}.json`;
  const final = safe.endsWith(".json") ? safe : `${safe}.json`;
  const path = join(TRACES_DIR, final);
  writeFileSync(path, `${JSON.stringify(trace, null, 2)}\n`);
  return { name: final, path };
}

export interface TraceSummary {
  name: string;
  sizeBytes: number;
  savedAt: string;
  url: string;
  mode: string;
  frameCount: number;
  durationMs: number;
}

export function tracePathOf(nameOrPath: string): string {
  if (!nameOrPath) throw new Error("trace name or path required");
  if (nameOrPath.includes("/") || nameOrPath.includes("\\")) {
    const abs = resolveUserPath(nameOrPath);
    if (!existsSync(abs)) throw new Error(`trace not found: ${nameOrPath}`);
    return abs;
  }
  if (nameOrPath.includes("..")) throw new Error(`invalid trace name: ${nameOrPath}`);
  const p = join(TRACES_DIR, nameOrPath.endsWith(".json") ? nameOrPath : `${nameOrPath}.json`);
  if (!existsSync(p)) throw new Error(`trace not found in data/traces: ${nameOrPath}`);
  return p;
}

export function loadTrace(nameOrPath: string): Trace {
  const p = tracePathOf(nameOrPath);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(p, "utf8"));
  } catch (err) {
    throw new Error(`cannot parse trace JSON (${p}): ${err instanceof Error ? err.message : String(err)}`);
  }
  const t = raw as Trace;
  if (!t || typeof t !== "object" || !Array.isArray(t.events) || !t.meta) {
    throw new Error(`not a SocketProof trace (expected {meta, events[]}): ${p}`);
  }
  return t;
}

export function listTraces(): TraceSummary[] {
  if (!existsSync(TRACES_DIR)) return [];
  const out: TraceSummary[] = [];
  for (const f of readdirSync(TRACES_DIR).sort()) {
    if (!f.endsWith(".json")) continue;
    const p = join(TRACES_DIR, f);
    try {
      const s = statSync(p);
      const t = JSON.parse(readFileSync(p, "utf8")) as Trace;
      out.push({
        name: f,
        sizeBytes: s.size,
        savedAt: t.meta?.recordedAt ?? s.mtime.toISOString(),
        url: t.meta?.url ?? "?",
        mode: t.meta?.mode ?? "live",
        frameCount: t.meta?.frameCount ?? t.events?.length ?? 0,
        durationMs: t.meta?.durationMs ?? 0,
      });
    } catch {
      /* skip unreadable files */
    }
  }
  return out;
}
