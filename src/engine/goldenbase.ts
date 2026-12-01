/**
 * Golden baseline — promote a recorded trace's contract to the "golden" spec,
 * then check any live target against it with a FRESH session (no new trace is
 * persisted by checks).
 *
 * Persisted at <dataDir>/golden.json (the one new on-disk artifact in v0.2.0).
 * The hash is sha256 over the stable-stringified contract (sorted keys), so
 * two semantically identical contracts always hash identically.
 *
 * Findings (see catalog.ts, family "golden"):
 *   G001 critical — golden event missing from the fresh session
 *   G002 medium   — unexpected new event (fresh only)
 *   G003 high     — per-event schema drift vs the golden contract
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { buildContract } from "./contract";
import { diffTraces } from "./diff";
import { recordSession } from "./recorder";
import { sortFindings, stableStringify } from "./catalog";
import { makeFinding, VERSION } from "./types";
import { DATA_DIR, GOLDEN_PATH } from "./paths";
import { loadTrace } from "./trace";
import type { Contract, Finding, SchemaDrift } from "./types";

export interface GoldenRecord {
  traceName: string;
  url: string | null;
  demo: boolean;
  promotedAt: string;
  hash: string;
  contract: Contract;
}

export interface GoldenCheckResult {
  meta: { tool: "socketproof"; version: string; generatedAt: string };
  golden: { traceName: string; promotedAt: string; hash: string } | null;
  target: { url: string; mode: "live" | "demo"; seconds: number };
  verdict: "match" | "drift" | "no-golden";
  eventsAdded: string[];
  eventsRemoved: string[];
  drift: SchemaDrift[];
  findings: Finding[];
  frames: number;
}

export function goldenHash(contract: Contract): string {
  return createHash("sha256").update(stableStringify(contract)).digest("hex");
}

function looksLikeGolden(v: unknown): v is GoldenRecord {
  if (v === null || typeof v !== "object") return false;
  const r = v as Partial<GoldenRecord>;
  return (
    typeof r.traceName === "string" &&
    typeof r.promotedAt === "string" &&
    typeof r.hash === "string" &&
    typeof r.contract === "object" &&
    r.contract !== null &&
    typeof (r.contract as Contract).events === "object"
  );
}

/** Load the persisted golden baseline; missing or corrupt file → null (never throws). */
export function loadGolden(): GoldenRecord | null {
  if (!existsSync(GOLDEN_PATH)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(GOLDEN_PATH, "utf8"));
    return looksLikeGolden(parsed) ? parsed : null;
  } catch {
    return null; // corrupt golden.json behaves like "no golden yet"
  }
}

export function saveGolden(r: GoldenRecord): void {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(GOLDEN_PATH, `${JSON.stringify(r, null, 2)}\n`);
}

/** Promote a stored trace's contract to the golden baseline (overwrites any previous one). */
export function promoteGolden(traceName: string): GoldenRecord {
  const trace = loadTrace(traceName); // throws for unknown traces (callers surface the message)
  const contract = buildContract(trace);
  const record: GoldenRecord = {
    traceName,
    url: trace.meta.url ?? null,
    demo: trace.meta.mode === "scripted",
    promotedAt: new Date().toISOString(),
    hash: goldenHash(contract),
    contract,
  };
  saveGolden(record);
  return record;
}

/**
 * Record a FRESH session against the target (never persisted), build its
 * contract and compare it to the promoted golden contract. Reuses the exact
 * diff.ts drift semantics (golden = baseline "a", fresh session = "b").
 */
export async function checkGolden(opts: { url?: string; demo?: boolean; seconds?: number }): Promise<GoldenCheckResult> {
  const { trace: freshTrace, run: freshRun } = await recordSession({
    url: opts.url,
    demo: opts.demo,
    seconds: opts.seconds,
    save: false,
  });
  const freshContract = buildContract(freshTrace);
  const golden = loadGolden();

  const meta = { tool: "socketproof" as const, version: VERSION, generatedAt: new Date().toISOString() };
  const target = {
    url: freshRun.url,
    mode: (opts.demo ? "demo" : "live") as "live" | "demo",
    seconds: opts.demo ? 10 : Math.max(1, Math.min(opts.seconds ?? 10, 120)), // mirrors recordSession's clamp
  };

  if (!golden) {
    return {
      meta,
      golden: null,
      target,
      verdict: "no-golden",
      eventsAdded: [],
      eventsRemoved: [],
      drift: [],
      findings: [],
      frames: freshRun.frames,
    };
  }

  const diff = diffTraces(golden.traceName, "(fresh session)", golden.contract, freshContract, 0, freshRun.frames);
  const findings: Finding[] = [];
  for (const name of diff.eventsRemoved) {
    findings.push(
      makeFinding(
        "G001",
        "critical",
        `G001:${name}`,
        "Golden event missing",
        `event "${name}" is in the golden contract (from ${golden.traceName}) but the fresh session never received it`,
        "Restore the missing event on the server, or re-promote the golden baseline if the event was removed deliberately.",
      ),
    );
  }
  for (const name of diff.eventsAdded) {
    findings.push(
      makeFinding(
        "G002",
        "medium",
        `G002:${name}`,
        "Unexpected new event",
        `fresh session emitted event "${name}" which never appears in the golden contract (from ${golden.traceName})`,
        "Fold the new event into the protocol spec and re-promote the golden baseline, or stop emitting it.",
      ),
    );
  }
  for (const d of diff.schemaDrift) {
    findings.push(
      makeFinding(
        "G003",
        "high",
        `G003:${d.event}:${d.kind}:${d.path}`,
        "Schema drift vs golden",
        `${d.event} · ${d.path}: ${d.detail} (golden contract from ${golden.traceName} vs fresh session)`,
        "Align the payload with the golden contract — or version the protocol and re-promote the baseline deliberately.",
      ),
    );
  }

  const drift = diff.schemaDrift;
  const verdict: GoldenCheckResult["verdict"] =
    diff.eventsAdded.length === 0 && diff.eventsRemoved.length === 0 && drift.length === 0 ? "match" : "drift";

  return {
    meta,
    golden: { traceName: golden.traceName, promotedAt: golden.promotedAt, hash: golden.hash },
    target,
    verdict,
    eventsAdded: diff.eventsAdded,
    eventsRemoved: diff.eventsRemoved,
    drift,
    findings: sortFindings(findings),
    frames: freshRun.frames,
  };
}
