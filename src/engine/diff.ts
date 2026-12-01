/**
 * Trace diff — compare two traces: event-set added/removed (by event name),
 * per-event count deltas, schema drift (key added/removed/type widened) and
 * the frame-count delta. Powers the UI "compare two traces" tab.
 */
import { buildContract } from "./contract";
import { loadTrace } from "./trace";
import type { Contract, DiffResult, DriftKind, SchemaDrift, SchemaNode } from "./types";

export function diffTraces(nameA: string, nameB: string, a: Contract, b: Contract, framesA: number, framesB: number): DiffResult {
  const namesA = new Set(Object.keys(a.events));
  const namesB = new Set(Object.keys(b.events));

  const eventsAdded = [...namesB].filter((n) => !namesA.has(n)).sort();
  const eventsRemoved = [...namesA].filter((n) => !namesB.has(n)).sort();

  const union = [...new Set([...namesA, ...namesB])].sort();
  const countDeltas = union.map((event) => {
    const ca = a.events[event]?.count ?? 0;
    const cb = b.events[event]?.count ?? 0;
    return { event, a: ca, b: cb, delta: cb - ca };
  });

  const schemaDrift: SchemaDrift[] = [];
  for (const event of union) {
    const sa = a.events[event]?.schema;
    const sb = b.events[event]?.schema;
    if (!sa || !sb) continue;
    walkDrift(sa, sb, event, "data", schemaDrift);
  }

  return {
    a: nameA,
    b: nameB,
    framesA,
    framesB,
    frameDelta: framesB - framesA,
    eventsAdded,
    eventsRemoved,
    countDeltas,
    schemaDrift,
  };
}

function walkDrift(a: SchemaNode, b: SchemaNode, event: string, path: string, out: SchemaDrift[]): void {
  if (a.type === "object" && b.type === "object") {
    const ka = a.keys ?? {};
    const kb = b.keys ?? {};
    for (const k of Object.keys(kb).sort()) {
      if (!(k in ka)) {
        out.push({ event, kind: "key-added", path: `${path}.${k}`, detail: `key added (${leafOf(kb[k]!)})` });
      } else {
        walkDrift(ka[k]!, kb[k]!, event, `${path}.${k}`, out);
      }
    }
    for (const k of Object.keys(ka).sort()) {
      if (!(k in kb)) out.push({ event, kind: "key-removed", path: `${path}.${k}`, detail: `key removed (was ${leafOf(ka[k]!)})` });
    }
    return;
  }
  if (a.type === "array" && b.type === "array") {
    walkDrift(a.item ?? { type: "unknown" }, b.item ?? { type: "unknown" }, event, `${path}[]`, out);
    return;
  }
  if (a.type !== b.type) {
    out.push({ event, kind: "type-changed", path, detail: `${a.type} → ${b.type}${a.type === "unknown" ? " (widened)" : ""}` });
    return;
  }
  if ((a.nullable === true) !== (b.nullable === true)) {
    out.push({
      event,
      kind: "type-changed",
      path,
      detail: `nullability ${a.nullable ? "yes" : "no"} → ${b.nullable ? "yes" : "no"}`,
    });
  }
}

function leafOf(s: SchemaNode): string {
  return s.type === "object" ? "object" : s.type === "array" ? "array" : s.type;
}

export function diffTraceFiles(nameA: string, nameB: string): DiffResult {
  const ta = loadTrace(nameA);
  const tb = loadTrace(nameB);
  return diffTraces(nameA, nameB, buildContract(ta), buildContract(tb), ta.meta.frameCount, tb.meta.frameCount);
}

export type { DriftKind };
