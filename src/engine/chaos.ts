/**
 * Chaos replay — replays the trace's OUT events against a live target while
 * injecting failures, then probes coherence.
 *
 * Profiles (each a separate fresh-connection replay pass; deterministic under
 * the seeded mulberry32 PRNG, default seed 42):
 *   dupes        — send each event 2–3× (seeded multiplier)
 *   disconnects  — close the socket at seeded points, reconnect, continue
 *   reorder      — shuffle each window of 3 consecutive sends
 *   slow         — 150–400ms seeded delays between sends
 *   flood        — all events back-to-back, then wait for drain
 *
 * Findings:
 *   SC001 unrecoverable drop      — reconnect never accepted (3s hard cap)
 *   SC002 server stopped responding — no frames for 5s during a pass
 *   SC003 contract broken after chaos — coherence probe violated the contract
 *   SC004 duplicate double-apply  — a duplicated send yielded TWO distinct seq echoes
 *   SC005 slow-consumer timeout   — send buffer did not drain after flood
 *
 * Coherence probe (after all passes): fresh connect → join → message → expect
 * echo → request backlog → validate every payload against the contract
 * inferred from the trace. SP-style violations here are reported as SC003.
 */
import { sortFindings, stableStringify } from "./catalog";
import { buildContract, outMessageEvents } from "./contract";
import { ensureFixture } from "./fixture-manager";
import { mulberry32, rngInt, shuffle, sleep, type Rng } from "./prng";
import { validateSchema } from "./schema";
import { loadTrace } from "./trace";
import { WsSession, type WsFrame } from "./ws";
import type { ChaosPass, ChaosResult, CoherenceProbe, Contract, Finding, Trace, TraceEvent } from "./types";

export type ChaosProfile = "dupes" | "disconnects" | "reorder" | "slow" | "flood" | "all";

export interface ChaosOptions {
  trace: string;
  url?: string;
  demo?: boolean;
  profile?: ChaosProfile;
  seed?: number;
  /** pre-loaded trace (demo uses the in-memory scripted recording) */
  traceData?: Trace;
}

const ALL_PROFILES: ChaosProfile[] = ["dupes", "disconnects", "reorder", "slow", "flood"];

interface SendItem {
  ev: TraceEvent;
  copies: number;
}

function buildPlan(profile: ChaosProfile, events: TraceEvent[], rand: Rng): SendItem[] {
  if (profile === "dupes") {
    return events.map((ev) => ({ ev, copies: rngInt(rand, 2, 3) }));
  }
  if (profile === "reorder") {
    const out: SendItem[] = [];
    for (let i = 0; i < events.length; i += 3) {
      for (const ev of shuffle(events.slice(i, i + 3), rand)) out.push({ ev, copies: 1 });
    }
    return out;
  }
  return events.map((ev) => ({ ev, copies: 1 }));
}

function dataSuperset(sent: unknown, echo: unknown): boolean {
  if (sent === null || typeof sent !== "object" || echo === null || typeof echo !== "object") return false;
  const s = sent as Record<string, unknown>;
  const e = echo as Record<string, unknown>;
  for (const [k, v] of Object.entries(s)) {
    if (!(k in e)) return false;
    if (stableStringify(e[k]) !== stableStringify(v)) return false;
  }
  return true;
}

export async function runChaos(opts: ChaosOptions): Promise<ChaosResult> {
  const t0 = Date.now();
  const trace = opts.traceData ?? loadTrace(opts.trace);
  const contract = buildContract(trace);

  let url: string;
  if (opts.demo || opts.url === "demo") url = (await ensureFixture()).url;
  else if (opts.url) {
    if (!/^wss?:\/\//.test(opts.url)) throw new Error(`--url must be a ws:// or wss:// URL (got "${opts.url}")`);
    url = opts.url;
  } else throw new Error("chaos requires --url <ws://host:port|demo> or --demo");

  const seed = opts.seed ?? 42;
  const profile = opts.profile ?? "dupes";
  const profiles: ChaosProfile[] = profile === "all" ? ALL_PROFILES : [profile];

  const findings: Finding[] = [];
  const passes: ChaosPass[] = [];
  const sc004 = new Map<string, { tuple: string; sends: number; distinctSeqs: number }>();

  for (let p = 0; p < profiles.length; p += 1) {
    const prof = profiles[p]!;
    const rand = mulberry32((seed + p * 1013904223) >>> 0);
    const pass = await runPass(prof, outMessageEvents(trace), url, rand, sc004, findings);
    passes.push(pass);
  }

  if (sc004.size > 0) {
    const entries = [...sc004.values()].sort((a, b) => a.tuple.localeCompare(b.tuple));
    const first = entries
      .slice(0, 3)
      .map((e) => `${e.tuple} sent ×${e.sends} → ${e.distinctSeqs} distinct seq echoes`)
      .join("; ");
    findings.push({
      id: `SC004:${entries[0]!.tuple}`,
      code: "SC004",
      severity: "high",
      title: "Duplicate delivery double-applied",
      detail: `${entries.length} duplicated message send(s) were applied more than once — byte-identical retries (same ackId) each produced a NEW seq echo. ${first}${entries.length > 3 ? `; +${entries.length - 3} more` : ""}`,
      fix: "Deduplicate by ackId (or a client message id) so retries are idempotent.",
    });
  }

  const probe = await coherenceProbe(url, contract);
  if (!probe.ok) {
    findings.push({
      id: "SC003:probe",
      code: "SC003",
      severity: "high",
      title: "Contract broken after chaos",
      detail: `coherence probe (${probe.room}) failed: ${probe.violations.join(" · ")}`,
      fix: "Chaos left the server in a state where payloads no longer match the recorded contract — inspect the flagged paths.",
    });
  }

  return {
    trace: opts.trace,
    url,
    profile,
    seed,
    passes,
    findings: sortFindings(findings),
    probe,
    durationMs: Date.now() - t0,
  };
}

async function runPass(
  profile: ChaosProfile,
  events: TraceEvent[],
  url: string,
  rand: Rng,
  sc004: Map<string, { tuple: string; sends: number; distinctSeqs: number }>,
  findings: Finding[],
): Promise<ChaosPass> {
  const pass: ChaosPass = { profile, sent: 0, disconnects: 0, reconnected: false };

  let session: WsSession;
  try {
    session = await WsSession.connect(url, 5000);
  } catch (err) {
    findings.push({
      id: `SC001:${profile}:initial`,
      code: "SC001",
      severity: "critical",
      title: "Unrecoverable drop",
      detail: `${profile} pass could not open the initial connection: ${err instanceof Error ? err.message : String(err)}`,
      fix: "Verify the target URL/port; if the server died, check its logs for a crasher.",
    });
    return pass;
  }

  const plan = buildPlan(profile, events, rand);
  const frames: WsFrame[] = [];
  let lastFrameAt = Date.now();
  const hook = (s: WsSession): void => {
    s.onFrame = (f) => {
      frames.push(f);
      lastFrameAt = Date.now();
    };
  };
  hook(session);

  // Seeded disconnect points for the disconnects profile.
  const dropPoints = new Set<number>();
  if (profile === "disconnects" && plan.length > 1) {
    const k = rngInt(rand, 1, Math.min(3, plan.length - 1));
    while (dropPoints.size < k) dropPoints.add(rngInt(rand, 1, plan.length - 1));
  }

  let aborted: string | null = null;
  const sentGroups = new Map<string, { event: string; data: unknown; sends: number }>();

  for (let i = 0; i < plan.length && !aborted; i += 1) {
    const item = plan[i]!;

    if (dropPoints.has(i)) {
      session.terminate();
      pass.disconnects += 1;
      try {
        session = await WsSession.connect(url, 3000);
        hook(session);
        pass.reconnected = true;
      } catch (err) {
        findings.push({
          id: `SC001:${profile}:${i}`,
          code: "SC001",
          severity: "critical",
          title: "Unrecoverable drop",
          detail: `server never accepted a reconnect within 3s after chaos disconnect #${pass.disconnects}: ${err instanceof Error ? err.message : String(err)}`,
          fix: "Check accept-queue/backlog limits and crash-on-disconnect handlers.",
        });
        aborted = "unrecoverable drop";
        break;
      }
    }

    for (let c = 0; c < item.copies && !aborted; c += 1) {
      if (profile === "slow") await sleep(rngInt(rand, 150, 400));
      try {
        session.sendEnvelope(item.ev.event!, item.ev.data, item.ev.ackId);
      } catch (err) {
        aborted = `send failed: ${err instanceof Error ? err.message : String(err)}`;
        break;
      }
      pass.sent += 1;
      const key = `${item.ev.event}|${stableStringify(item.ev.data)}`;
      const g = sentGroups.get(key) ?? { event: item.ev.event!, data: item.ev.data, sends: 0 };
      g.sends += 1;
      sentGroups.set(key, g);
      if (profile !== "flood") await sleep(20);
      if (Date.now() - lastFrameAt > 5000) {
        findings.push({
          id: `SC002:${profile}`,
          code: "SC002",
          severity: "high",
          title: "Server stopped responding",
          detail: `no frames from the server for 5s during the ${profile} pass (after ${pass.sent} sends)`,
          fix: "Look for event-loop starvation, backpressure deadlocks or a crashed broadcast loop.",
        });
        aborted = "no frames for 5s";
        break;
      }
    }
  }

  if (profile === "flood" && !aborted) {
    // slow-consumer probe: the send buffer must drain within 3s
    let drained = false;
    for (let i = 0; i < 30 && session.isOpen; i += 1) {
      if (session.bufferedAmount === 0) {
        drained = true;
        break;
      }
      await sleep(100);
    }
    if (!drained && session.isOpen) {
      findings.push({
        id: `SC005:${profile}`,
        code: "SC005",
        severity: "medium",
        title: "Slow-consumer timeout",
        detail: `after the flood pass (${pass.sent} back-to-back sends) the client send buffer never drained within 3s`,
        fix: "Add backpressure handling — pause reads, drop or queue — instead of silently blocking.",
      });
    }
  }

  // SC004 detector — per identical-send group: distinct seq echoes across copies.
  for (const g of sentGroups.values()) {
    if (g.sends < 2) continue;
    const seqs = new Set<number>();
    for (const f of frames) {
      if (f.envelope?.event !== g.event) continue;
      const data = f.envelope.data as { seq?: unknown } | undefined;
      if (typeof data?.seq !== "number") continue;
      if (!dataSuperset(g.data, f.envelope.data)) continue;
      seqs.add(data.seq);
    }
    if (seqs.size >= 2) {
      sc004.set(`${g.event}|${stableStringify(g.data)}`, {
        tuple: `${g.event}(${describeData(g.data)})`,
        sends: g.sends,
        distinctSeqs: seqs.size,
      });
    }
  }

  await session.close();
  return pass;
}

function describeData(data: unknown): string {
  if (data === null || typeof data !== "object") return stableStringify(data);
  const o = data as Record<string, unknown>;
  return Object.keys(o)
    .sort()
    .map((k) => `${k}=${stableStringify(o[k])}`)
    .join(",");
}

let probeCounter = 0;

export async function coherenceProbe(url: string, contract: Contract): Promise<CoherenceProbe> {
  const probeCounterNext = ++probeCounter;
  const room = `sp-probe-${probeCounterNext}`;
  const probe: CoherenceProbe = { ok: true, room, violations: [], eventsSeen: [] };

  let session: WsSession;
  try {
    session = await WsSession.connect(url, 5000);
  } catch (err) {
    probe.ok = false;
    probe.violations.push(`connect failed: ${err instanceof Error ? err.message : String(err)}`);
    return probe;
  }

  const validate = (event: string, frame: WsFrame | null, label: string): void => {
    if (!frame || !frame.envelope) {
      probe.violations.push(`${label}: expected ${event} within 2000ms, got nothing`);
      return;
    }
    probe.eventsSeen.push(event);
    const schema = contract.events[event]?.schema;
    if (!schema) return;
    const violations = validateSchema(frame.envelope.data, schema, "data");
    for (const v of violations) probe.violations.push(`${label}: ${v}`);
  };

  try {
    session.sendEnvelope("join", { room, user: "sp-probe" }, "sp-probe-1");
    const joined = await session.waitForEvent("joined", 2000);
    validate("joined", joined, "probe.join");

    session.sendEnvelope("message", { room, user: "sp-probe", text: "coherence-probe" }, "sp-probe-2");
    const ack2 = await session.waitForAck("sp-probe-2", 2000);
    if (!ack2) probe.violations.push("probe.message: no __ack for sp-probe-2 within 2000ms");
    const echo = await session.waitFor(
      (f) =>
        f.envelope?.event === "message" &&
        (f.envelope.data as { room?: unknown } | undefined)?.room === room,
      2000,
    );
    validate("message", echo, "probe.message");

    session.sendEnvelope("join", { room, user: "sp-probe", since: 0 }, "sp-probe-3");
    const backlog = await session.waitForEvent("backlog", 2000);
    validate("backlog", backlog, "probe.backlog");
  } catch (err) {
    probe.violations.push(`probe error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await session.close();
  }

  probe.ok = probe.violations.length === 0;
  return probe;
}
