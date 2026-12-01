/**
 * Scenario runner — scripted step lists (JSON) executed against a live target.
 *
 * Supported steps:
 *   connect                         open a socket (5s hard cap) — SF003 on refusal
 *   send {event, data}              send an envelope; if offline it is QUEUED
 *                                   and flushed right after the next reconnect
 *                                   ("reconnecting client sends later")
 *   expect {event, withinMs}        wait for an event frame (extra frames in
 *                                   between are tolerated and recorded) — SF001 on timeout
 *   waitFor {event, withinMs}       like expect, but a timeout is NOT fatal
 *   disconnect                      close the socket (frames stay buffered)
 *   reconnect                       fresh socket, then flush queued sends
 *   assertNoGaps {field, origin?}   collect the numeric values at a field path
 *                                   (arrays expand, e.g. data.messages.seq)
 *                                   across every frame of the scenario; fails on
 *                                   internal gaps or when the sequence starts
 *                                   above its origin (default 1 — the fixture
 *                                   chat server's documented per-room seq origin)
 *   sleep {ms}                      pause (≤5s)
 *
 * Findings: SF001 step failed · SF002 scenario timeout · SF003 connection refused.
 * Per-step hard timeouts + an overall watchdog; scenarios always terminate.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sortFindings } from "./catalog";
import { ensureFixture } from "./fixture-manager";
import { sleep } from "./prng";
import { SCENARIOS_DIR, resolveUserPath } from "./paths";
import { WsSession, type WsFrame } from "./ws";
import type { Finding, ScenarioResult, ScenarioStepResult, ScenariosResult } from "./types";

export interface ScenarioStep {
  do: string;
  event?: string;
  data?: unknown;
  withinMs?: number;
  field?: string;
  origin?: number;
  ms?: number;
}

export interface Scenario {
  name: string;
  description?: string;
  steps: ScenarioStep[];
}

export function loadScenarios(dir?: string): { scenarios: Scenario[]; dir: string } {
  const d = dir ? resolveUserPath(dir) : SCENARIOS_DIR;
  let files: string[];
  try {
    files = readdirSync(d).filter((f) => f.endsWith(".json")).sort();
  } catch (err) {
    throw new Error(`cannot read scenario directory ${d}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const scenarios: Scenario[] = [];
  for (const f of files) {
    try {
      const parsed = JSON.parse(readFileSync(join(d, f), "utf8")) as Scenario;
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.steps)) {
        throw new Error("expected {name, steps[]}");
      }
      scenarios.push({ name: parsed.name ?? f.replace(/\.json$/, ""), description: parsed.description, steps: parsed.steps });
    } catch (err) {
      throw new Error(`invalid scenario file ${join(d, f)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { scenarios, dir: d };
}

export interface RunScenariosOptions {
  dir?: string;
  url?: string;
  demo?: boolean;
}

export async function runScenarioPack(opts: RunScenariosOptions): Promise<ScenariosResult> {
  const t0 = Date.now();
  let url: string;
  if (opts.demo || opts.url === "demo") url = (await ensureFixture()).url;
  else if (opts.url) {
    if (!/^wss?:\/\//.test(opts.url)) throw new Error(`--url must be a ws:// or wss:// URL (got "${opts.url}")`);
    url = opts.url;
  } else url = (await ensureFixture()).url;

  const { scenarios, dir } = loadScenarios(opts.dir);
  const results: ScenarioResult[] = [];
  for (const sc of scenarios) results.push(await runScenario(sc, url));

  return {
    dir,
    results,
    passed: results.filter((r) => r.verdict === "pass").length,
    failed: results.filter((r) => r.verdict === "fail").length,
    durationMs: Date.now() - t0,
  };
}

const CONNECT_TIMEOUT_MS = 5000;

function collectFieldValues(frames: WsFrame[], field: string): number[] {
  const parts = field.replace(/^data\.?/, "").split(".").filter(Boolean);
  const values: number[] = [];
  for (const f of frames) {
    if (!f.envelope) continue;
    let current: unknown[] = [f.envelope.data];
    for (const part of parts) {
      const next: unknown[] = [];
      for (const c of current) {
        if (c === null || typeof c !== "object") continue;
        if (Array.isArray(c)) {
          for (const item of c) {
            if (item !== null && typeof item === "object") next.push((item as Record<string, unknown>)[part]);
          }
        } else {
          next.push((c as Record<string, unknown>)[part]);
        }
      }
      current = next;
    }
    for (const v of current) if (typeof v === "number" && Number.isFinite(v)) values.push(v);
  }
  return values;
}

async function waitForFrame(
  frames: WsFrame[],
  session: WsSession | null,
  pred: (f: WsFrame) => boolean,
  withinMs: number,
): Promise<WsFrame | null> {
  const buffered = frames.find(pred);
  if (buffered) return buffered;
  if (!session) return null;
  return session.waitFor(pred, withinMs);
}

async function closeQuietly(s: WsSession | null): Promise<void> {
  if (s) await s.close();
}

export async function runScenario(sc: Scenario, url: string): Promise<ScenarioResult> {
  const t0 = Date.now();
  const findings: Finding[] = [];
  const steps: ScenarioStepResult[] = [];
  const frames: WsFrame[] = [];
  const pending: ScenarioStep[] = [];
  let session: WsSession | null = null;
  let failed = false;

  const hook = (s: WsSession): void => {
    s.onFrame = (f) => frames.push(f);
  };

  const runSteps = async (): Promise<void> => {
    for (let i = 0; i < sc.steps.length; i += 1) {
      const step = sc.steps[i]!;
      const st: ScenarioStepResult = { index: i + 1, do: step.do, event: step.event, status: "pass", ms: 0 };
      if (failed) {
        steps.push({ ...st, status: "skipped" });
        continue;
      }
      const stepT0 = Date.now();
      try {
        switch (step.do) {
          case "connect": {
            if (session) await session.close();
            session = await WsSession.connect(url, CONNECT_TIMEOUT_MS);
            hook(session);
            break;
          }
          case "send": {
            if (!step.event) throw new Error(`send requires "event"`);
            if (session && session.isOpen) {
              session.sendEnvelope(step.event, step.data);
              st.detail = "sent";
            } else {
              pending.push(step);
              st.status = "queued";
              st.detail = "offline — queued for delivery after reconnect";
            }
            break;
          }
          case "expect": {
            if (!step.event) throw new Error(`expect requires "event"`);
            const within = step.withinMs ?? 5000;
            const f = await waitForFrame(frames, session, (fr) => fr.envelope?.event === step.event, within);
            if (!f) throw new Error(`expected event "${step.event}" within ${within}ms`);
            st.detail = `${step.event} observed`;
            break;
          }
          case "waitFor": {
            if (!step.event) throw new Error(`waitFor requires "event"`);
            const within = step.withinMs ?? 5000;
            const f = await waitForFrame(frames, session, (fr) => fr.envelope?.event === step.event, within);
            st.detail = f ? `${step.event} observed` : `${step.event} not observed (non-fatal)`;
            break;
          }
          case "disconnect": {
            if (session) {
              await session.close();
              session = null;
            }
            break;
          }
          case "reconnect": {
            if (session) await session.close();
            session = await WsSession.connect(url, CONNECT_TIMEOUT_MS);
            hook(session);
            const flushed = pending.length;
            for (const q of pending.splice(0)) {
              if (q.event) session.sendEnvelope(q.event, q.data);
              await sleep(30);
            }
            st.detail = flushed > 0 ? `reconnected; flushed ${flushed} queued send(s)` : "reconnected";
            break;
          }
          case "assertNoGaps": {
            const field = step.field ?? "data.seq";
            const origin = step.origin ?? 1;
            const values = collectFieldValues(frames, field);
            if (values.length === 0) throw new Error(`no numeric values collected at ${field}`);
            const sorted = [...new Set(values)].sort((a, b) => a - b);
            for (let k = 1; k < sorted.length; k += 1) {
              const prev = sorted[k - 1]!;
              const cur = sorted[k]!;
              if (cur - prev > 1) throw new Error(`gap in ${field}: ${prev} → ${cur}`);
            }
            if (sorted[0]! > origin) {
              throw new Error(
                `${field} starts at ${sorted[0]} (origin ${origin}): ${sorted[0]! - origin} message(s) missing from the reconnect window`,
              );
            }
            st.detail = `${sorted.length} seq value(s) contiguous from ${sorted[0]}`;
            break;
          }
          case "sleep": {
            await sleep(Math.max(0, Math.min(step.ms ?? 100, 5000)));
            break;
          }
          default:
            throw new Error(`unknown step "${step.do}"`);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const refused = /connect failed|connect timed out|ECONNREFUSED|socket not open/i.test(message);
        const code = refused && (step.do === "connect" || step.do === "reconnect") ? "SF003" : "SF001";
        failed = true;
        st.status = "fail";
        st.detail = message;
        steps.push(st);
        findings.push({
          id: `${code}:${sc.name}:${step.do}`,
          code,
          severity: code === "SF003" ? "critical" : "high",
          title: code === "SF003" ? "Connection refused" : "Scenario step failed",
          detail: `step ${i + 1} (${step.do}${step.event ? ` ${step.event}` : ""}) — ${message}`,
          fix:
            code === "SF003"
              ? "Verify the target URL/port; if the server died, check its logs for a crasher."
              : "Read the failing step: expectation mismatch usually means a server behavior bug, not a flake.",
        });
        continue;
      }
      st.ms = Date.now() - stepT0;
      steps.push(st);
    }
  };

  // Overall watchdog: sum of per-step caps + 5s — the scenario always terminates.
  const capMs = sc.steps.reduce((acc, s) => acc + (s.withinMs ?? 5000) + 3000, 5000);
  const outcome = await Promise.race([
    runSteps().then(() => "done" as const),
    sleep(capMs).then(() => "timeout" as const),
  ]);
  if (outcome === "timeout") {
    failed = true;
    for (let i = steps.length; i < sc.steps.length; i += 1) {
      steps.push({ index: i + 1, do: sc.steps[i]!.do, event: sc.steps[i]!.event, status: "skipped", ms: 0 });
    }
    findings.push({
      id: `SF002:${sc.name}`,
      code: "SF002",
      severity: "high",
      title: "Scenario timeout",
      detail: `scenario exceeded its ${capMs}ms watchdog; remaining steps were skipped`,
      fix: "Split the scenario or fix the stall it exposed.",
    });
  }

  await closeQuietly(session);

  return {
    name: sc.name,
    verdict: failed ? "fail" : "pass",
    steps,
    findings: sortFindings(findings),
    durationMs: Date.now() - t0,
  };
}
