/**
 * SocketProof shared contracts — traces, schema nodes, findings, run results.
 * Pure types + tiny helpers; no I/O here.
 */

export const VERSION = "0.2.0";
export const NAME = "socketproof";

// ── Severity ─────────────────────────────────────────────────────────────────
export type Severity = "critical" | "high" | "medium" | "low" | "info";

export const SEVERITY_RANK: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

export function isSeverity(v: string): v is Severity {
  return v === "critical" || v === "high" || v === "medium" || v === "low" || v === "info";
}

export interface Finding {
  /** stable id, e.g. "SC004:message(room=lobby,user=u1,text=m1)" */
  id: string;
  code: string;
  severity: Severity;
  title: string;
  detail: string;
  fix?: string;
}

export function makeFinding(
  code: string,
  severity: Severity,
  id: string,
  title: string,
  detail: string,
  fix?: string,
): Finding {
  return { id, code, severity, title, detail, fix };
}

// ── Trace ────────────────────────────────────────────────────────────────────
export type TraceDir = "out" | "in" | "info";
export type TraceKind = "open" | "message" | "close" | "error" | "info";

export interface TraceEvent {
  seq: number;
  /** milliseconds since connect */
  tMs: number;
  dir: TraceDir;
  kind: TraceKind;
  event?: string;
  data?: unknown;
  ackId?: string;
  raw?: string;
}

export interface TraceMeta {
  url: string;
  recordedAt: string;
  durationMs: number;
  frameCount: number;
  seed?: number;
  /** "scripted" = deterministic demo conversation, "live" = passive listen */
  mode?: "live" | "scripted";
}

export interface Trace {
  meta: TraceMeta;
  events: TraceEvent[];
}

// ── Schema (inferred payload contracts) ──────────────────────────────────────
export type LeafType = "string" | "number" | "boolean" | "null" | "array" | "object" | "unknown";

export interface SchemaNode {
  type: LeafType;
  nullable?: true;
  /** for type === "object" */
  keys?: Record<string, SchemaNode>;
  /** for type === "array" */
  item?: SchemaNode;
}

export interface EventContract {
  count: number;
  schema: SchemaNode;
  ack: { seen: number; timeouts: number };
}

export interface Contract {
  events: Record<string, EventContract>;
  raw: { count: number; schema: SchemaNode };
}

// ── Run results (record / check / chaos / scenarios / diff) ─────────────────
export interface RecordRun {
  name: string | null;
  path: string | null;
  url: string;
  mode: "live" | "scripted";
  frames: number;
  out: number;
  in: number;
  info: number;
  durationMs: number;
  events: TraceEvent[];
}

export interface CheckResult {
  trace: string;
  url: string;
  contractEvents: number;
  replayed: number;
  perEvent: Array<{ event: string; sent: number; received: number; violations: number }>;
  unknownEvents: string[];
  findings: Finding[];
  durationMs: number;
}

export interface ChaosPass {
  profile: string;
  sent: number;
  disconnects: number;
  reconnected: boolean;
}

export interface CoherenceProbe {
  ok: boolean;
  room: string;
  violations: string[];
  eventsSeen: string[];
}

export interface ChaosResult {
  trace: string;
  url: string;
  profile: string;
  seed: number;
  passes: ChaosPass[];
  findings: Finding[];
  probe: CoherenceProbe;
  durationMs: number;
}

export type ScenarioStepStatus = "pass" | "fail" | "queued" | "skipped";

export interface ScenarioStepResult {
  index: number;
  do: string;
  event?: string;
  status: ScenarioStepStatus;
  detail?: string;
  ms: number;
}

export interface ScenarioResult {
  name: string;
  verdict: "pass" | "fail";
  steps: ScenarioStepResult[];
  findings: Finding[];
  durationMs: number;
}

export interface ScenariosResult {
  dir: string;
  results: ScenarioResult[];
  passed: number;
  failed: number;
  durationMs: number;
}

export type DriftKind = "key-added" | "key-removed" | "type-changed";

export interface SchemaDrift {
  event: string;
  kind: DriftKind;
  path: string;
  detail: string;
}

export interface DiffResult {
  a: string;
  b: string;
  framesA: number;
  framesB: number;
  frameDelta: number;
  eventsAdded: string[];
  eventsRemoved: string[];
  countDeltas: Array<{ event: string; a: number; b: number; delta: number }>;
  schemaDrift: SchemaDrift[];
}

/** What the server UI + /api/health surface as "the last thing SocketProof ran". */
export interface LastVerdict {
  // v0.2.0 adds "golden-promote" | "golden-check" additively; existing kinds unchanged.
  kind: "record" | "infer" | "check" | "chaos" | "scenarios" | "diff" | "golden-promote" | "golden-check";
  at: string;
  target: string;
  summary: string;
  findings?: Finding[];
  result?: unknown;
}
