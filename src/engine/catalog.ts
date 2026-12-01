/**
 * Finding catalog — SP* (contract check), SC* (chaos), SF* (scenarios),
 * G* (golden baseline, v0.2.0). Shared by the CLI printers, the UI and the
 * docs so ids/severities/fix hints stay in sync everywhere.
 */
import type { Finding, Severity } from "./types";

export interface CatalogEntry {
  code: string;
  family: "check" | "chaos" | "scenario" | "golden";
  severity: Severity;
  title: string;
  catches: string;
  fix: string;
}

export const FINDING_CATALOG: CatalogEntry[] = [
  {
    code: "SP001",
    family: "check",
    severity: "high",
    title: "Schema violation",
    catches: "A received payload violates the contract inferred from the recording (e.g. data.msg: expected string, got number).",
    fix: "Fix the server handler (or the client) so the payload matches the recorded shape; re-record the trace if the contract itself changed.",
  },
  {
    code: "SP002",
    family: "check",
    severity: "medium",
    title: "Unknown event",
    catches: "The live server emitted an event name that never appears in the recorded contract.",
    fix: "Add the event to your protocol docs/tests, or stop the server from leaking internal events.",
  },
  {
    code: "SP003",
    family: "check",
    severity: "high",
    title: "Missing ack",
    catches: "A replayed out-frame carried an ackId but no __ack {ackId, ok} arrived within 2000ms.",
    fix: "Ack every request frame the way the recorded server does; make sure the ack path cannot be skipped on error.",
  },
  {
    code: "SP004",
    family: "check",
    severity: "medium",
    title: "Ack timeout / rejected / late",
    catches: "The __ack arrived with ok:false, or after the 2000ms ack window.",
    fix: "Fail fast with ok:false semantics the client understands, and keep ack latency under the 2s window.",
  },
  {
    code: "SP005",
    family: "check",
    severity: "critical",
    title: "Connection dropped mid-check",
    catches: "The socket closed (or never opened) while the contract check was still replaying.",
    fix: "Harden the server accept/close path; investigate crashers or idle-timeout misconfiguration.",
  },
  {
    code: "SC001",
    family: "chaos",
    severity: "critical",
    title: "Unrecoverable drop",
    catches: "After a chaos disconnect the server never accepted a reconnect within the hard 3s window.",
    fix: "Check accept-queue/backlog limits and crash-on-disconnect handlers.",
  },
  {
    code: "SC002",
    family: "chaos",
    severity: "high",
    title: "Server stopped responding",
    catches: "No frames from the server for 5s during a chaos pass.",
    fix: "Look for event-loop starvation, backpressure deadlocks or a crashed broadcast loop.",
  },
  {
    code: "SC003",
    family: "chaos",
    severity: "high",
    title: "Contract broken after chaos",
    catches: "The post-chaos coherence probe (fresh connect → join → message → backlog) failed a contract assertion.",
    fix: "Chaos left the server in a state where payloads no longer match the recorded contract — inspect the flagged paths.",
  },
  {
    code: "SC004",
    family: "chaos",
    severity: "high",
    title: "Duplicate delivery double-applied",
    catches: "A byte-identical duplicated send (same ackId — a client retry) was applied more than once: the echoes carry two distinct seq values.",
    fix: "Deduplicate by ackId (or a client message id) so retries are idempotent.",
  },
  {
    code: "SC005",
    family: "chaos",
    severity: "medium",
    title: "Slow-consumer timeout",
    catches: "During the flood pass the server stopped draining: the client's send buffer did not empty within 3s.",
    fix: "Add backpressure handling — pause reads, drop or queue — instead of silently blocking.",
  },
  {
    code: "SF001",
    family: "scenario",
    severity: "high",
    title: "Scenario step failed",
    catches: "A scripted step (send/expect/assertNoGaps/…) failed or timed out; the detail names the step and expectation.",
    fix: "Read the failing step: expectation mismatch usually means a server behavior bug, not a flake.",
  },
  {
    code: "SF002",
    family: "scenario",
    severity: "high",
    title: "Scenario timeout",
    catches: "The whole scenario blew past its per-step-sum watchdog.",
    fix: "Split the scenario or fix the stall it exposed.",
  },
  {
    code: "SF003",
    family: "scenario",
    severity: "critical",
    title: "Connection refused",
    catches: "The scenario could not open (or re-open) the socket at all.",
    fix: "Verify the target URL/port; if the server died, check its logs for a crasher.",
  },
  {
    code: "G001",
    family: "golden",
    severity: "critical",
    title: "Golden event missing",
    catches: "An event that is in the promoted golden contract never arrived from the fresh live session.",
    fix: "Restore the missing event on the server, or re-promote the golden baseline if the event was removed deliberately.",
  },
  {
    code: "G002",
    family: "golden",
    severity: "medium",
    title: "Unexpected new event",
    catches: "The fresh live session emitted an event name that the golden contract never saw.",
    fix: "Fold the new event into the protocol spec and re-promote the golden baseline, or stop emitting it.",
  },
  {
    code: "G003",
    family: "golden",
    severity: "high",
    title: "Schema drift vs golden",
    catches: "A shared event's payload shape drifted from the promoted golden contract (key added/removed, type changed).",
    fix: "Align the payload with the golden contract — or version the protocol and re-promote the baseline deliberately.",
  },
];

export function catalogEntry(code: string): CatalogEntry | undefined {
  return FINDING_CATALOG.find((c) => c.code === code);
}

/** Sort findings deterministically: severity rank, then code, then id. */
export function sortFindings(findings: Finding[]): Finding[] {
  const rank: Record<string, number> = { SP001: 0, SP002: 1, SP003: 2, SP004: 3, SP005: 4, SC001: 5, SC002: 6, SC003: 7, SC004: 8, SC005: 9, SF001: 10, SF002: 11, SF003: 12, G001: -1, G002: 13, G003: 14 };
  return [...findings].sort((a, b) => {
    const ra = rank[a.code] ?? 99;
    const rb = rank[b.code] ?? 99;
    if (ra !== rb) return ra - rb;
    if (a.code !== b.code) return a.code.localeCompare(b.code);
    return a.id.localeCompare(b.id);
  });
}

/** Deterministic JSON stringify with sorted keys (SC004 tuple keys etc.). */
export function stableStringify(v: unknown): string {
  return JSON.stringify(sortValue(v));
}

function sortValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortValue);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = sortValue((v as Record<string, unknown>)[k]);
    }
    return out;
  }
  return v;
}
