/**
 * Replay script generator — turns a recorded trace into a standalone,
 * deterministic Node (CommonJS) script that re-plays every OUT event in
 * recorded order against the recorded URL.
 *
 * The GENERATED script depends on the user's own `ws` install (`npm i ws`);
 * SocketProof itself gains no dependency. All trace strings are embedded via
 * JSON.stringify, so generated source is always safe to write/execute.
 *
 * Pacing: real inter-frame delays are kept but each gap is CAPPED at 500 ms
 * (noted in the header) so a long-idle recording can't stall the replay.
 */
import type { Trace, TraceEvent } from "./types";

const GAP_CAP_MS = 500;
const CLOSE_DRAIN_MS = 500;

function outFrames(trace: Trace): TraceEvent[] {
  return trace.events.filter((e) => e.dir === "out" && e.kind === "message" && typeof e.event === "string");
}

export function replayScript(trace: Trace, name?: string): string {
  const label = typeof name === "string" && name.trim() ? name.trim() : "(in-memory trace)";
  const outs = outFrames(trace);
  const counts = { out: 0, in: 0, info: 0 };
  for (const ev of trace.events) {
    if (ev.dir === "out") counts.out += 1;
    else if (ev.dir === "in") counts.in += 1;
    else counts.info += 1;
  }

  // Pacing plan: gaps between consecutive OUT frames, each capped at GAP_CAP_MS.
  const steps = outs.map((ev, i) => ({
    waitMs: i === 0 ? Math.min(Math.max(ev.tMs, 0), GAP_CAP_MS) : Math.min(Math.max(ev.tMs - outs[i - 1]!.tMs, 0), GAP_CAP_MS),
    event: ev.event as string,
    data: ev.data,
    ackId: typeof ev.ackId === "string" ? ev.ackId : null,
  }));

  // Close timing: the recorded close frame (info kind "close"), if any — capped.
  const closeEv = trace.events.find((e) => e.dir === "info" && e.kind === "close");
  const lastOutT = outs.length ? outs[outs.length - 1]!.tMs : 0;
  const closeDelay = closeEv ? Math.min(Math.max(closeEv.tMs - lastOutT, 250), GAP_CAP_MS) : CLOSE_DRAIN_MS;

  const lines: string[] = [];
  lines.push("/**");
  lines.push(` * SocketProof replay — generated from trace ${JSON.stringify(label)}`);
  lines.push(` * url: ${JSON.stringify(trace.meta.url)}`);
  lines.push(` * recorded at: ${JSON.stringify(trace.meta.recordedAt)}`);
  lines.push(` * frames: ${trace.events.length} total (${counts.out} out / ${counts.in} in / ${counts.info} info)`);
  lines.push(` * replaying: ${steps.length} OUT event(s) in recorded order`);
  lines.push(` * pacing: real inter-frame delays, each gap capped at ${GAP_CAP_MS}ms;`);
  lines.push(` *         socket closes ${closeDelay}ms after the last send (recorded close / drain)`);
  lines.push(" *");
  lines.push(" * Requires the `ws` package resolvable from this file's directory (npm i ws).");
  lines.push(" * Run: node " + JSON.stringify(`socketproof-replay-${String(label).replace(/\.json$/, "")}.js`));
  lines.push(" */");
  lines.push('"use strict";');
  lines.push('const WebSocket = require("ws");');
  lines.push("");
  lines.push(`const URL = ${JSON.stringify(trace.meta.url)};`);
  lines.push("const STEPS = [");
  for (const s of steps) {
    lines.push(`  { waitMs: ${s.waitMs}, event: ${JSON.stringify(s.event)}, data: ${JSON.stringify(s.data ?? null)}, ackId: ${JSON.stringify(s.ackId)} },`);
  }
  lines.push("];");
  lines.push("");
  lines.push("const ws = new WebSocket(URL, { perMessageDeflate: false });");
  lines.push("let pending = 0;");
  lines.push("");
  lines.push("function sendNext() {");
  lines.push("  if (pending >= STEPS.length) {");
  lines.push(`    setTimeout(() => { console.log(JSON.stringify({ t: \"close\", by: \"replay\" })); ws.close(1000, \"replay done\"); }, ${closeDelay});`);
  lines.push("    return;");
  lines.push("  }");
  lines.push("  const step = STEPS[pending++];");
  lines.push("  setTimeout(() => {");
  lines.push("    const frame = { event: step.event, data: step.data };");
  lines.push("    if (step.ackId !== null) frame.ackId = step.ackId;");
  lines.push("    ws.send(JSON.stringify(frame));");
  lines.push("    console.log(JSON.stringify({ t: \"out\", event: step.event, ackId: step.ackId }));");
  lines.push("    sendNext();");
  lines.push("  }, step.waitMs);");
  lines.push("}");
  lines.push("");
  lines.push("ws.on(\"open\", () => {");
  lines.push("  console.log(JSON.stringify({ t: \"open\", url: URL }));");
  lines.push("  sendNext();");
  lines.push("});");
  lines.push("// Every IN frame is logged as JSON (raw bytes are JSON-escaped verbatim).");
  lines.push("ws.on(\"message\", (raw) => {");
  lines.push("  const text = raw.toString();");
  lines.push("  try { console.log(JSON.stringify({ t: \"in\", frame: JSON.parse(text) })); }");
  lines.push("  catch { console.log(JSON.stringify({ t: \"in\", frame: text })); }");
  lines.push("});");
  lines.push("ws.on(\"close\", (code) => console.log(JSON.stringify({ t: \"closed\", code })));");
  lines.push("ws.on(\"error\", (err) => {");
  lines.push("  console.error(JSON.stringify({ t: \"error\", message: String(err && err.message ? err.message : err) }));");
  lines.push("  process.exitCode = 1;");
  lines.push("});");
  lines.push("");
  return lines.join("\n");
}
