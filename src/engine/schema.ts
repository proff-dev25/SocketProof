/**
 * SchemaNode inference, merging, validation and rendering.
 *
 * Inference (documented contract):
 *  - all samples same leaf type            → that type
 *  - mixed leaf types                      → "unknown" (nullable:true if null present)
 *  - objects                               → union of keys, per-key recursion;
 *                                            a key missing in some samples → nullable:true
 *  - arrays                                → item = merge of all items
 *  - null samples set nullable:true; all-null → type "null"
 *
 * Validation is open-world: extra keys on received objects are allowed; a
 * declared key that is missing (and not nullable) or has the wrong leaf type
 * is a violation, reported with its path (e.g. "data.msg: expected string, got number").
 */
import type { LeafType, SchemaNode } from "./types";

function mergeNodes(nodes: SchemaNode[]): SchemaNode {
  if (nodes.length === 0) return { type: "unknown" };
  const nullable = nodes.some((n) => n.nullable) || nodes.some((n) => n.type === "null");
  const nonNull = nodes.filter((n) => n.type !== "null");

  if (nonNull.length === 0) return nullable ? { type: "null" } : { type: "null" };

  const types = new Set<LeafType>(nonNull.map((n) => n.type));
  let type: LeafType;
  if (types.size > 1) {
    type = "unknown";
  } else {
    type = nonNull[0]!.type;
  }

  if (type === "object") {
    const keys: Record<string, SchemaNode> = {};
    const keySet = new Set<string>();
    for (const n of nonNull) for (const k of Object.keys(n.keys ?? {})) keySet.add(k);
    for (const k of keySet) {
      const present = nonNull.filter((n) => n.keys && n.keys[k]).map((n) => n.keys![k]!);
      const merged = mergeNodes(present);
      keys[k] = present.length < nonNull.length ? { ...merged, nullable: true } : merged;
    }
    return nullable ? { type, keys, nullable: true } : { type, keys };
  }

  if (type === "array") {
    const items = nonNull.filter((n) => n.item).map((n) => n.item!);
    const item = mergeNodes(items);
    return nullable ? { type, item, nullable: true } : { type, item };
  }

  return nullable ? { type, nullable: true } : { type };
}

export function inferSchema(samples: unknown[]): SchemaNode {
  return mergeNodes(samples.map(inferValue));
}

function inferValue(v: unknown): SchemaNode {
  if (v === null) return { type: "null" };
  switch (typeof v) {
    case "string":
      return { type: "string" };
    case "number":
      return { type: "number" };
    case "boolean":
      return { type: "boolean" };
    case "object": {
      if (Array.isArray(v)) {
        // an empty array carries no item-type information — contribute nothing to the merge
        return v.length ? { type: "array", item: mergeNodes(v.map(inferValue)) } : { type: "array" };
      }
      const keys: Record<string, SchemaNode> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) keys[k] = inferValue(val);
      return { type: "object", keys };
    }
    default:
      return { type: "unknown" };
  }
}

function jsonKind(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

/** Validate a received payload against a schema; returns violation strings with paths. */
export function validateSchema(value: unknown, schema: SchemaNode, path: string): string[] {
  if (schema.type === "unknown") return [];
  if (value === null || value === undefined) {
    if (schema.nullable || schema.type === "null") return [];
    return [`${path}: expected ${schema.type}, got ${value === undefined ? "missing" : "null"}`];
  }
  const got = jsonKind(value);
  if (schema.type === "object") {
    if (got !== "object") return [`${path}: expected object, got ${got}`];
    const out: string[] = [];
    const obj = value as Record<string, unknown>;
    for (const [k, sub] of Object.entries(schema.keys ?? {})) {
      if (!(k in obj) || obj[k] === undefined) {
        if (!sub.nullable) out.push(`${path}.${k}: missing (expected ${renderType(sub)})`);
        continue;
      }
      out.push(...validateSchema(obj[k], sub, `${path}.${k}`));
    }
    return out;
  }
  if (schema.type === "array") {
    if (got !== "array") return [`${path}: expected array, got ${got}`];
    const out: string[] = [];
    if (schema.item && schema.item.type !== "unknown") {
      (value as unknown[]).forEach((item, i) => out.push(...validateSchema(item, schema.item!, `${path}[${i}]`)));
    }
    return out;
  }
  if (got !== schema.type) return [`${path}: expected ${schema.type}, got ${got}`];
  return [];
}

function renderType(s: SchemaNode): string {
  const base = s.type === "object" ? "object" : s.type === "array" ? "array" : s.type;
  return s.nullable ? `${base}|null` : base;
}

/** Compact one-line rendering: {a: string, b?: number, c: array<{seq: number}>} */
export function schemaToString(s: SchemaNode): string {
  return nodeToString(s, false);
}

function nodeToString(s: SchemaNode, isNullable: boolean): string {
  const wrap = (inner: string): string => (isNullable ? `${inner}|null` : inner);
  switch (s.type) {
    case "object": {
      const parts = Object.entries(s.keys ?? {}).map(([k, v]) => {
        const opt = v.nullable ? "?" : "";
        return `${k}${opt}: ${nodeToString(v, false)}`;
      });
      return wrap(`{${parts.join(", ")}}`);
    }
    case "array":
      return wrap(`array<${nodeToString(s.item ?? { type: "unknown" }, (s.item ?? { type: "unknown" }).nullable === true)}>`);
    default:
      return wrap(s.type);
  }
}
