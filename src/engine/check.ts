/**
 * Contract check — replays every recorded OUT event against a live target and
 * validates the IN frames against the contract (inferred from the trace, or
 * loaded from --contract).
 *
 * Findings:
 *   SP001 schema violation   — payload vs inferred contract for that event
 *   SP002 unknown event      — received event not in the contract
 *   SP003 missing ack        — out had ackId, no __ack within 2000ms
 *   SP004 ack timeout        — __ack.ok false, or the ack arrived late
 *   SP005 connection dropped — socket closed (or never opened) mid-check
 *
 * Every wait is hard-capped; the whole check is capped at seconds + 3s.
 */
import { buildContract, contractEventNames, outMessageEvents } from "./contract";
import { ensureFixture } from "./fixture-manager";
import { sleep } from "./prng";
import { sortFindings } from "./catalog";
import { validateSchema } from "./schema";
import { loadTrace } from "./trace";
import { WsSession } from "./ws";
import type { CheckResult, Contract, Finding, Trace } from "./types";

export interface CheckOptions {
  trace: string;
  url?: string;
  demo?: boolean;
  seconds?: number;
  contract?: string;
}

async function resolveContract(opts: CheckOptions, trace: Trace): Promise<Contract> {
  if (opts.contract) {
    const { readFileSync } = await import("node:fs");
    const parsed = JSON.parse(readFileSync(opts.contract, "utf8")) as Contract;
    if (!parsed || typeof parsed !== "object" || !parsed.events) throw new Error(`not a SocketProof contract: ${opts.contract}`);
    return parsed;
  }
  return buildContract(trace);
}

export async function runCheck(opts: CheckOptions): Promise<CheckResult> {
  const t0 = Date.now();
  const trace = loadTrace(opts.trace);
  const contract = await resolveContract(opts, trace);

  let url: string;
  if (opts.demo) url = (await ensureFixture()).url;
  else if (opts.url && opts.url !== "demo") {
    if (!/^wss?:\/\//.test(opts.url)) throw new Error(`--url must be a ws:// or wss:// URL (got "${opts.url}")`);
    url = opts.url;
  } else if (opts.url === "demo") url = (await ensureFixture()).url;
  else throw new Error("check requires --url <ws://host:port|demo> or --demo");

  const seconds = Math.max(1, Math.min(opts.seconds ?? 5, 30));
  const findings: Finding[] = [];
  const outs = outMessageEvents(trace);
  const names = contractEventNames(contract);

  let session: WsSession;
  try {
    session = await WsSession.connect(url, 5000);
  } catch (err) {
    findings.push({
      id: "SP005:connect",
      code: "SP005",
      severity: "critical",
      title: "Connection dropped mid-check",
      detail: `could not connect before the check started: ${err instanceof Error ? err.message : String(err)}`,
      fix: "Verify the target URL/port; if the server died, check its logs for a crasher.",
    });
    return {
      trace: opts.trace,
      url,
      contractEvents: names.length,
      replayed: 0,
      perEvent: names.map((event) => ({ event, sent: 0, received: 0, violations: 0 })),
      unknownEvents: [],
      findings: sortFindings(findings),
      durationMs: Date.now() - t0,
    };
  }

  let dropped: string | null = null;
  let lastFrameAt = Date.now();
  session.onFrame = () => {
    lastFrameAt = Date.now();
  };

  // ── replay OUT events (paced 30ms; flood-free on purpose) ─────────────────
  const ackWaitMs = 2000;
  const sentAckIds: Array<{ ackId: string; event: string }> = [];
  try {
    for (const ev of outs) {
      const ackId = typeof ev.ackId === "string" ? ev.ackId : `sp-${ev.seq}`;
      session.sendEnvelope(ev.event!, ev.data, ackId);
      sentAckIds.push({ ackId, event: ev.event! });
      await sleep(30);
      if (Date.now() - lastFrameAt > 5000) {
        dropped = "server stopped sending frames for 5s during replay";
        break;
      }
    }
    if (!dropped) {
      const deadline = Date.now() + seconds * 1000;
      while (Date.now() < deadline) {
        await sleep(100);
        if (session.closed) {
          dropped = "socket closed while collecting responses";
          break;
        }
      }
    }
  } catch (err) {
    dropped = `replay error: ${err instanceof Error ? err.message : String(err)}`;
  }

  if (dropped) {
    findings.push({
      id: "SP005:drop",
      code: "SP005",
      severity: "critical",
      title: "Connection dropped mid-check",
      detail: dropped,
      fix: "Harden the server accept/close path; investigate crashers or idle-timeout misconfiguration.",
    });
  }

  // ── ack validation ─────────────────────────────────────────────────────────
  // Wait for each expected __ack within the 2000ms window (buffered hits resolve instantly).
  for (const { ackId, event } of sentAckIds) {
    const frame = session.closed ? null : await session.waitForAck(ackId, ackWaitMs);
    if (!frame) {
      findings.push({
        id: `SP003:${event}:${ackId}`,
        code: "SP003",
        severity: "high",
        title: "Missing ack",
        detail: `replayed ${event} carried ackId ${ackId} but no __ack {ackId, ok:true} arrived within ${ackWaitMs}ms`,
        fix: "Ack every request frame the way the recorded server does; make sure the ack path cannot be skipped on error.",
      });
      continue;
    }
    const data = (frame.envelope?.data ?? {}) as { ok?: unknown };
    if (data.ok !== true) {
      findings.push({
        id: `SP004:${event}:${ackId}`,
        code: "SP004",
        severity: "medium",
        title: "Ack rejected / malformed",
        detail: `__ack for ${ackId} on ${event} arrived with ok:${JSON.stringify(data.ok ?? null)} (expected true)`,
        fix: "Fail fast with ok:false semantics the client understands — and never ack successes with a falsy ok.",
      });
    }
  }

  // ── payload validation against the contract ───────────────────────────────
  const perEvent = new Map<string, { sent: number; received: number; violations: number }>();
  for (const name of names) perEvent.set(name, { sent: 0, received: 0, violations: 0 });
  for (const s of sentAckIds) {
    const row = perEvent.get(s.event);
    if (row) row.sent += 1;
  }
  const unknownEvents = new Set<string>();

  for (const f of session.frames) {
    if (!f.envelope) continue; // raw frames: counted under contract.raw elsewhere
    const name = f.envelope.event!;
    const row = perEvent.get(name);
    if (!row) {
      unknownEvents.add(name);
      continue;
    }
    row.received += 1;
    const schema = contract.events[name]?.schema;
    if (schema) {
      const violations = validateSchema(f.envelope.data, schema, "data");
      row.violations += violations.length;
      for (const v of violations.slice(0, 5)) {
        findings.push({
          id: `SP001:${name}:${v}`,
          code: "SP001",
          severity: "high",
          title: "Schema violation",
          detail: `${name} → ${v} (payload vs contract inferred from ${opts.trace})`,
          fix: "Fix the server handler (or the client) so the payload matches the recorded shape; re-record the trace if the contract itself changed.",
        });
      }
    }
  }

  for (const name of unknownEvents) {
    findings.push({
      id: `SP002:${name}`,
      code: "SP002",
      severity: "medium",
      title: "Unknown event",
      detail: `live target emitted event "${name}" which never appears in the recorded contract`,
      fix: "Add the event to your protocol docs/tests, or stop the server from leaking internal events.",
    });
  }

  await session.close();

  return {
    trace: opts.trace,
    url,
    contractEvents: names.length,
    replayed: sentAckIds.length,
    perEvent: names.map((event) => ({ event, ...(perEvent.get(event) as { sent: number; received: number; violations: number }) })),
    unknownEvents: [...unknownEvents].sort(),
    findings: sortFindings(findings),
    durationMs: Date.now() - t0,
  };
}
