/**
 * Reporter — deterministic, byte-stable CLI rendering. No timestamps, no
 * durations, no ports in any default output (those live in JSON results only)
 * so `demo` prints identical bytes on every run.
 */
import { schemaToString } from "./schema";
import { contractEventNames } from "./contract";
import type {
  CheckResult,
  ChaosResult,
  Contract,
  DiffResult,
  Finding,
  LastVerdict,
  RecordRun,
  ScenariosResult,
  Severity,
} from "./types";

// ── tiny table helpers ───────────────────────────────────────────────────────
function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}
function padL(s: string, n: number): string {
  return s.length >= n ? s : " ".repeat(n - s.length) + s;
}

export function summaryLine(run: RecordRun): string {
  const events = contractEventNamesSafe(run);
  return `frames recorded: ${run.frames} (out ${run.out} · in ${run.in} · info ${run.info}) · events seen: ${events.length ? events.join(", ") : "(none)"}`;
}

function contractEventNamesSafe(run: RecordRun): string[] {
  const set = new Set<string>();
  for (const ev of run.events) if (ev.event) set.add(ev.event);
  return [...set].sort();
}

export function printRecord(run: RecordRun): void {
  console.log(summaryLine(run));
  if (run.name) console.log(`trace saved: ${run.name} (${run.path})`);
  else console.log("trace kept in memory (not saved)");
}

export function printContract(contract: Contract): void {
  const names = contractEventNames(contract);
  for (const name of names) {
    const slot = contract.events[name]!;
    const ack = slot.ack.seen + slot.ack.timeouts > 0 ? ` · ack ${slot.ack.seen} seen / ${slot.ack.timeouts} timeouts` : "";
    console.log(`  ${pad(name, 12)} ×${padL(String(slot.count), 3)}  ${schemaToString(slot.schema)}${ack}`);
  }
  console.log(`  ${pad("raw", 12)} ×${padL(String(contract.raw.count), 3)}  ${schemaToString(contract.raw.schema)}`);
}

// ── findings ─────────────────────────────────────────────────────────────────
export const SEVERITY_MARK: Record<Severity, string> = {
  critical: "✗✗",
  high: "✗",
  medium: "⚠",
  low: "·",
  info: "·",
};

export function findingsTable(findings: Finding[]): string[] {
  if (findings.length === 0) return ["  (no findings)"];
  const rows = findings.map((f) => {
    const lines = [`  ${SEVERITY_MARK[f.severity]} ${f.code} [${f.severity}] ${f.title}`];
    lines.push(`      ${f.detail}`);
    if (f.fix) lines.push(`      → fix: ${f.fix}`);
    return lines.join("\n");
  });
  return rows;
}

export function printFindings(findings: Finding[], title = "Findings"): void {
  console.log(`\n${title} (${findings.length})`);
  for (const line of findingsTable(findings)) console.log(line);
}

// ── check ────────────────────────────────────────────────────────────────────
export function printCheck(r: CheckResult): void {
  console.log(`\nContract check — trace ${r.trace} → ${r.url}`);
  console.log(`  contract events: ${r.contractEvents} · replayed out frames: ${r.replayed}`);
  const header = `  ${pad("event", 12)}${padL("sent", 6)}${padL("received", 10)}${padL("violations", 12)}`;
  console.log(header);
  for (const row of r.perEvent) {
    console.log(`  ${pad(row.event, 12)}${padL(String(row.sent), 6)}${padL(String(row.received), 10)}${padL(String(row.violations), 12)}`);
  }
  if (r.unknownEvents.length > 0) console.log(`  unknown events received: ${r.unknownEvents.join(", ")}`);
  printFindings(r.findings);
  console.log(r.findings.length === 0 ? "\n✓ check passed — the live target honors the recorded contract" : `\n✗ check found ${r.findings.length} finding(s)`);
}

// ── chaos ────────────────────────────────────────────────────────────────────
export function printChaos(r: ChaosResult): void {
  console.log(`\nChaos replay — trace ${r.trace} → ${r.url} · profile ${r.profile} · seed ${r.seed}`);
  const header = `  ${pad("profile", 14)}${padL("sent", 8)}${padL("forced drops", 14)}${padL("reconnected", 13)}`;
  console.log(header);
  for (const p of r.passes) {
    console.log(
      `  ${pad(p.profile, 14)}${padL(String(p.sent), 8)}${padL(String(p.disconnects), 14)}${padL(p.reconnected ? "yes" : p.disconnects ? "no" : "—", 13)}`,
    );
  }
  printFindings(r.findings);
  console.log(
    `\ncoherence probe (${r.probe.room}): ${r.probe.ok ? "✓ ok — contract holds after chaos" : `✗ broken — ${r.probe.violations.join(" · ")}`}`,
  );
}

// ── scenarios ────────────────────────────────────────────────────────────────
const STEP_MARK: Record<string, string> = { pass: "✓", fail: "✗", queued: "⧗", skipped: "−" };

export function printScenarios(r: ScenariosResult): void {
  console.log(`\nScenario pack — ${r.dir} · ${r.passed} passed · ${r.failed} failed`);
  for (const sc of r.results) {
    const icon = sc.verdict === "pass" ? "✓" : "✗";
    console.log(`\n  ${icon} ${sc.name} — ${sc.verdict.toUpperCase()}`);
    for (const st of sc.steps) {
      const mark = STEP_MARK[st.status] ?? "·";
      const detail = st.detail ? ` — ${st.detail}` : "";
      console.log(`      ${mark} ${pad(`${st.index}.`, 4)}${pad(st.do, 14)}${st.event ?? ""}${detail}`);
    }
    for (const f of sc.findings) {
      console.log(`      ${SEVERITY_MARK[f.severity]} ${f.code} — ${f.detail}`);
      if (f.fix) console.log(`        → fix: ${f.fix}`);
    }
  }
  console.log(
    r.failed === 0
      ? "\n✓ all scenarios passed"
      : `\n✗ ${r.failed} scenario(s) failed — exit 1 (gate mode)`,
  );
}

// ── diff ─────────────────────────────────────────────────────────────────────
export function printDiff(r: DiffResult): void {
  console.log(`\nTrace diff — ${r.a} vs ${r.b}`);
  console.log(`  frames: ${r.framesA} → ${r.framesB} (delta ${r.frameDelta >= 0 ? "+" : ""}${r.frameDelta})`);
  if (r.eventsAdded.length === 0 && r.eventsRemoved.length === 0) {
    console.log("  event set: unchanged");
  } else {
    if (r.eventsAdded.length) console.log(`  events added: ${r.eventsAdded.join(", ")}`);
    if (r.eventsRemoved.length) console.log(`  events removed: ${r.eventsRemoved.join(", ")}`);
  }
  console.log(`\n  ${pad("event", 16)}${padL("a", 6)}${padL("b", 6)}${padL("delta", 8)}`);
  for (const c of r.countDeltas) {
    console.log(`  ${pad(c.event, 16)}${padL(String(c.a), 6)}${padL(String(c.b), 6)}${padL((c.delta >= 0 ? "+" : "") + String(c.delta), 8)}`);
  }
  if (r.schemaDrift.length === 0) {
    console.log("\n  schema drift: none");
  } else {
    console.log(`\n  schema drift (${r.schemaDrift.length})`);
    for (const d of r.schemaDrift) {
      console.log(`    ${d.kind.padEnd(14)} ${d.event} · ${d.path}: ${d.detail}`);
    }
  }
}

// ── export (Markdown report of the last verdict) ─────────────────────────────
export function verdictToMarkdown(v: LastVerdict): string {
  const lines: string[] = [
    "# SocketProof — last verdict report",
    "",
    `- **kind:** ${v.kind}`,
    `- **at:** ${v.at}`,
    `- **target:** ${v.target}`,
    `- **summary:** ${v.summary}`,
    "",
  ];
  const findings = v.findings ?? [];
  if (findings.length === 0) {
    lines.push("No findings.");
  } else {
    lines.push("| Code | Severity | Title | Detail |", "| --- | --- | --- | --- |");
    for (const f of findings) {
      lines.push(`| ${f.code} | ${f.severity} | ${f.title} | ${f.detail.replace(/\|/g, "\\|")} |`);
    }
  }
  lines.push("", "## Finding catalog", "");
  lines.push("See `docs/DOCS.md` for the full SP*/SC*/SF* catalog with catches and fixes.");
  return lines.join("\n");
}
