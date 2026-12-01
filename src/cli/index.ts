/**
 * SocketProof CLI — `record | infer | check | chaos | scenarios | diff | golden | replay | demo`.
 * Exit codes: 0 = clean / demo ran · 1 = gate failed (findings or failed
 * scenarios) · 2 = usage error.
 *
 * PATH RULE: every path resolves against the package root via import.meta.url,
 * never process.cwd(), so the CLI behaves identically from any directory.
 */
import { Command, CommanderError } from "commander";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildContract,
  checkGolden,
  closeFixture,
  diffTraceFiles,
  ensureFixture,
  findingsTable,
  GOLDEN_DEMO,
  loadGolden,
  loadScenarios,
  loadTrace,
  printCheck,
  printChaos,
  printContract,
  printDiff,
  printFindings,
  printRecord,
  printScenarios,
  promoteGolden,
  recordSession,
  replayScript,
  runScenario,
  runScenarioPack,
  runCheck,
  runChaos,
  VERSION,
} from "../engine/index";

class UsageError extends Error {}

function failUsage(message: string): never {
  throw new UsageError(message);
}

const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));

function resolveOut(file: string): string {
  return resolve(PACKAGE_ROOT, file);
}

function parseSeconds(raw: string | undefined, min: number, max: number, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) failUsage(`invalid --${flag} "${raw}" (use an integer between ${min} and ${max})`);
  return n;
}

function parseSeed(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) failUsage(`invalid --seed "${raw}" (use a non-negative integer)`);
  return n;
}

function normalizeTarget(url: string | undefined, demo: boolean | undefined): { url?: string; demo?: boolean } {
  if (url === "demo") return { demo: true };
  if (demo) return { demo: true };
  if (url) return { url };
  return {};
}

const PROFILES = ["dupes", "disconnects", "reorder", "slow", "flood", "all"] as const;

const program = new Command();

program
  .name("socketproof")
  .description(
    "Your WebSocket layer has zero tests. Fix that. Record real WS sessions into replayable traces, infer per-event payload contracts, assert live servers, chaos-replay disconnects/dupes/reorder/slow/flood and run scripted scenarios.",
  )
  .version(VERSION, "-V, --version", "output the version number")
  .exitOverride();

program.addHelpText(
  "after",
  `
Examples:
  $ socketproof record --demo --out traces/demo.json
  $ socketproof record --url ws://127.0.0.1:3221 --seconds 5
  $ socketproof infer --trace traces/demo.json
  $ socketproof check --trace traces/demo.json --url demo
  $ socketproof chaos --trace traces/demo.json --url demo --profile all --seed 42
  $ socketproof scenarios --url demo
  $ socketproof diff a.json b.json
  $ socketproof demo
  $ socketproof golden promote traces/demo.json
  $ socketproof golden show --json
  $ socketproof golden check --demo --seconds 3
  $ socketproof replay traces/demo.json --out replay.js

Exit codes:
  0  clean / demo ran
  1  gate failed (check/chaos findings or failed scenarios)
  2  usage error (bad trace, bad URL, bad profile, …)
`,
);

// ── record ───────────────────────────────────────────────────────────────────
program
  .command("record")
  .description("record a WebSocket session into a replayable trace (--demo drives the scripted deterministic conversation)")
  .option("--url <url>", "ws://host:port target (or the literal 'demo')")
  .option("--demo", "record the scripted deterministic conversation against the bundled fixture")
  .option("--seconds <n>", "live listen window in seconds (1–120, default 10)")
  .option("--out <file>", "write the trace JSON to this file (default: auto-named under data/traces)")
  .option("--json", "print the RecordRun JSON instead of the summary")
  .action(async (opts: { url?: string; demo?: boolean; seconds?: string; out?: string; json?: boolean }) => {
    const target = normalizeTarget(opts.url, opts.demo);
    if (!target.url && !target.demo) failUsage("record requires --url <ws://host:port|demo> or --demo");
    const { trace, run } = await recordSession({
      url: target.url,
      demo: target.demo,
      seconds: parseSeconds(opts.seconds, 1, 120, "seconds"),
      save: !opts.out,
    });
    if (opts.out) {
      const outPath = resolveOut(opts.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(trace, null, 2)}\n`);
      run.name = outPath.split(/[\\/]/).pop() ?? outPath;
      run.path = outPath;
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ...run, trace }, null, 2)}\n`);
    } else {
      printRecord(run);
    }
    await closeFixture();
  });

// ── infer ────────────────────────────────────────────────────────────────────
program
  .command("infer")
  .description("infer the per-event payload contract from a trace and print the schema tree")
  .requiredOption("--trace <file>", "trace file (path or name under data/traces)")
  .option("--out <file>", "write the contract JSON to this file")
  .option("--json", "print the contract JSON instead of the tree")
  .action((opts: { trace: string; out?: string; json?: boolean }) => {
    const trace = loadTrace(opts.trace);
    const contract = buildContract(trace);
    if (opts.out) {
      const outPath = resolveOut(opts.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(contract, null, 2)}\n`);
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(contract, null, 2)}\n`);
    } else {
      console.log(`contract for ${opts.trace} — ${Object.keys(contract.events).length} event(s):`);
      printContract(contract);
      if (opts.out) console.log(`\ncontract written to ${resolveOut(opts.out)}`);
    }
  });

// ── check ────────────────────────────────────────────────────────────────────
program
  .command("check")
  .description("replay a trace's OUT events against a live target and assert the inferred contract (exit 1 on findings)")
  .requiredOption("--trace <file>", "trace file (path or name under data/traces)")
  .option("--url <url>", "ws://host:port target (or the literal 'demo')")
  .option("--demo", "check against the bundled fixture")
  .option("--seconds <n>", "response collection window in seconds (1–30, default 5)")
  .option("--contract <file>", "use this contract JSON instead of inferring from the trace")
  .option("--json", "print the CheckResult JSON")
  .action(async (opts: { trace: string; url?: string; demo?: boolean; seconds?: string; contract?: string; json?: boolean }) => {
    const target = normalizeTarget(opts.url, opts.demo);
    if (!target.url && !target.demo) failUsage("check requires --url <ws://host:port|demo> or --demo");
    const result = await runCheck({
      trace: opts.trace,
      url: target.url,
      demo: target.demo,
      seconds: parseSeconds(opts.seconds, 1, 30, "seconds"),
      contract: opts.contract ? resolveOut(opts.contract) : undefined,
    });
    if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else printCheck(result);
    await closeFixture();
    process.exitCode = result.findings.length > 0 ? 1 : 0;
  });

// ── chaos ────────────────────────────────────────────────────────────────────
program
  .command("chaos")
  .description("chaos-replay a trace with injected disconnects/dupes/reorder/slow/flood, then probe coherence (exit 1 on findings)")
  .requiredOption("--trace <file>", "trace file (path or name under data/traces)")
  .option("--url <url>", "ws://host:port target (or the literal 'demo')")
  .option("--demo", "chaos against the bundled fixture")
  .option("--profile <name>", `chaos profile: ${PROFILES.join("|")} (default dupes)`, "dupes")
  .option("--seed <n>", "PRNG seed for deterministic injections (default 42)")
  .option("--json", "print the ChaosResult JSON")
  .action(async (opts: { trace: string; url?: string; demo?: boolean; profile?: string; seed?: string; json?: boolean }) => {
    const target = normalizeTarget(opts.url, opts.demo);
    if (!target.url && !target.demo) failUsage("chaos requires --url <ws://host:port|demo> or --demo");
    const profile = (opts.profile ?? "dupes") as (typeof PROFILES)[number];
    if (!PROFILES.includes(profile)) failUsage(`invalid --profile "${opts.profile}" (use ${PROFILES.join("|")})`);
    const result = await runChaos({
      trace: opts.trace,
      url: target.url,
      demo: target.demo,
      profile,
      seed: parseSeed(opts.seed),
    });
    if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else printChaos(result);
    await closeFixture();
    process.exitCode = result.findings.length > 0 ? 1 : 0;
  });

// ── scenarios ────────────────────────────────────────────────────────────────
program
  .command("scenarios")
  .description("run scripted scenario JSONs (default pack: fixtures/chat-server/scenarios); exit 1 if any fail")
  .option("--dir <path>", "scenario directory (default: the bundled fixture pack)")
  .option("--url <url>", "ws://host:port target (or the literal 'demo')")
  .option("--demo", "run against the bundled fixture")
  .option("--json", "print the ScenariosResult JSON")
  .action(async (opts: { dir?: string; url?: string; demo?: boolean; json?: boolean }) => {
    const target = normalizeTarget(opts.url, opts.demo);
    const result = await runScenarioPack({ dir: opts.dir, url: target.url, demo: target.demo });
    if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else printScenarios(result);
    await closeFixture();
    process.exitCode = result.failed > 0 ? 1 : 0;
  });

// ── diff ─────────────────────────────────────────────────────────────────────
program
  .command("diff")
  .description("diff two traces: event set, count deltas, schema drift, frame delta")
  .argument("<a.json>", "first trace")
  .argument("<b.json>", "second trace")
  .option("--json", "print the DiffResult JSON")
  .action((a: string, b: string, opts: { json?: boolean }) => {
    const result = diffTraceFiles(a, b);
    if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else printDiff(result);
  });

// ── golden (v0.2.0) ──────────────────────────────────────────────────────────
const golden = program
  .command("golden")
  .description("promote a trace's contract to the golden baseline and check live targets against it");

golden
  .command("promote")
  .description("promote a stored trace's inferred contract to the golden baseline (data/golden.json)")
  .argument("<trace>", "trace file (path or name under data/traces)")
  .action((trace: string) => {
    const record = promoteGolden(trace); // unknown trace throws → exit 2 with the actionable message
    const events = Object.keys(record.contract.events).length;
    console.log(`golden promoted ← ${record.traceName}`);
    console.log(`  hash: ${record.hash}`);
    console.log(`  events: ${events}${record.demo ? " · demo/scripted" : record.url ? ` · ${record.url}` : ""}`);
    console.log(`  saved: data/golden.json (${record.promotedAt})`);
  });

golden
  .command("show")
  .description("print the current golden baseline (or a note when none is promoted)")
  .option("--json", "print the full GoldenRecord JSON")
  .action((opts: { json?: boolean }) => {
    const record = loadGolden();
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
      return;
    }
    if (!record) {
      console.log("(no golden promoted yet)");
      return;
    }
    console.log(`golden ← ${record.traceName} (promoted ${record.promotedAt})`);
    console.log(`  hash: ${record.hash}`);
    console.log(`  events: ${Object.keys(record.contract.events).join(", ") || "(none)"}`);
  });

golden
  .command("check")
  .description("record a FRESH session (not persisted) and compare its contract to the golden baseline (exit 1 on drift)")
  .option("--url <url>", "ws://host:port target (or the literal 'demo')")
  .option("--demo", "check against the bundled fixture")
  .option("--seconds <n>", "live listen window in seconds (1–30, default 5)")
  .option("--json", "print the GoldenCheckResult JSON")
  .action(async (opts: { url?: string; demo?: boolean; seconds?: string; json?: boolean }) => {
    // Exactly-one rule checks the RAW flags: normalizeTarget collapses
    // {url, demo} → {demo} which would silently swallow --url.
    if (opts.url && opts.demo) failUsage("golden check requires exactly one of --url <ws://host:port> or --demo");
    const target = normalizeTarget(opts.url, opts.demo);
    if (!target.url && !target.demo) {
      failUsage("golden check requires exactly one of --url <ws://host:port> or --demo");
    }
    const result = await checkGolden({
      url: target.url,
      demo: target.demo,
      seconds: parseSeconds(opts.seconds, 1, 30, "seconds"),
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const pad = (s: string, n: number): string => (s.length >= n ? s : s + " ".repeat(n - s.length));
      console.log(`\nGolden check — ${result.target.mode} → ${result.target.url}`);
      if (result.verdict === "no-golden") {
        console.log("  (no golden promoted yet) — run: socketproof golden promote <trace>");
      } else if (result.golden) {
        console.log(`  golden: ${result.golden.traceName} · hash ${result.golden.hash.slice(0, 12)} · promoted ${result.golden.promotedAt}`);
      }
      console.log(`  fresh session: ${result.frames} frame(s) · verdict: ${result.verdict.toUpperCase()}`);
      if (result.eventsAdded.length) console.log(`  events added: ${result.eventsAdded.join(", ")}`);
      if (result.eventsRemoved.length) console.log(`  events removed: ${result.eventsRemoved.join(", ")}`);
      if (result.drift.length) {
        console.log(`\n  schema drift (${result.drift.length})`);
        console.log(`  ${pad("event", 16)}${pad("kind", 14)}${pad("path", 24)}detail`);
        for (const d of result.drift) {
          console.log(`  ${pad(d.event, 16)}${pad(d.kind, 14)}${pad(d.path, 24)}${d.detail}`);
        }
      }
      printFindings(result.findings, "Golden findings");
      const tail =
        result.verdict === "match"
          ? "\n✓ golden check passed — the live target matches the golden baseline"
          : result.verdict === "no-golden"
            ? "\n· no golden baseline yet — nothing to gate on"
            : `\n✗ golden check drifted — ${result.findings.length} finding(s)`;
      console.log(tail);
    }
    await closeFixture();
    process.exitCode = result.verdict === "drift" ? 1 : 0;
  });

// ── replay (v0.2.0) ──────────────────────────────────────────────────────────
program
  .command("replay")
  .description("generate a standalone Node replay script from a trace (prints it, or writes --out)")
  .argument("<trace>", "trace file (path or name under data/traces)")
  .option("--out <file>", "write the generated script to this file instead of stdout")
  .action((trace: string, opts: { out?: string }) => {
    const script = replayScript(loadTrace(trace), trace); // unknown trace throws → exit 2
    if (opts.out) {
      const outPath = resolveOut(opts.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, script);
      console.log(`replay script written: ${outPath} (${Buffer.byteLength(script)} bytes)`);
      return;
    }
    process.stdout.write(script);
  });

// ── demo ─────────────────────────────────────────────────────────────────────
program
  .command("demo")
  .description("record → infer → scenario → chaos against the bundled fixture, verify the golden outcome (exit 1 on mismatch)")
  .action(async () => {
    let ok = false;
    try {
      ok = await demo();
      process.exitCode = ok ? 0 : 1;
    } catch (err) {
      console.error(`⚠ demo could not run: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    } finally {
      await closeFixture();
    }
  });

async function demo(): Promise<boolean> {
  console.log("SocketProof demo — record → infer → scenario → chaos against the bundled chat fixture\n");

  // [1] fixture
  const fixture = await ensureFixture();
  console.log("[1/5] bundled chat fixture spawned (ephemeral in-process server, planted bugs armed)");

  // [2] record the deterministic scripted conversation (kept in memory)
  const { trace, run } = await recordSession({ demo: true, save: false });
  console.log("\n[2/5] record --demo (scripted deterministic conversation)");
  printRecord(run);

  // [3] infer the contract
  const contract = buildContract(trace);
  console.log(`\n[3/5] infer — contract (${Object.keys(contract.events).length} events)`);
  printContract(contract);

  // [4] reconnect-backlog scenario — EXPECTED to fail: it catches the planted backlog bug
  const pack = loadScenarios();
  const scenario = pack.scenarios.find((s) => s.name === GOLDEN_DEMO.scenarioName);
  if (!scenario) throw new Error(`bundled scenario "${GOLDEN_DEMO.scenarioName}" missing from ${pack.dir}`);
  const scenarioResult = await runScenario(scenario, fixture.url);
  console.log(`\n[4/5] scenario ${scenario.name}`);
  printScenarios({ dir: pack.dir, results: [scenarioResult], passed: scenarioResult.verdict === "pass" ? 1 : 0, failed: scenarioResult.verdict === "fail" ? 1 : 0, durationMs: 0 });

  // [5] chaos — all profiles, fixed seed
  const chaos = await runChaos({ trace: "(demo in-memory trace)", demo: true, profile: "all", seed: 42, traceData: trace });
  console.log(`\n[5/5] chaos --profile all --seed 42`);
  const passLine = chaos.passes
    .map((p) => `${p.profile} (sent ${p.sent}${p.disconnects > 0 ? `, ${p.disconnects} forced drop(s)` : ""})`)
    .join(" · ");
  console.log(`  passes: ${passLine}`);
  printFindings(chaos.findings, "Chaos findings");
  console.log(`\ncoherence probe: ${chaos.probe.ok ? "✓ ok — contract holds after chaos" : `✗ broken — ${chaos.probe.violations.join(" · ")}`}`);

  // ── golden verification ────────────────────────────────────────────────────
  const out = run.out;
  const inN = run.in;
  const info = run.info;
  const contractCount = Object.keys(contract.events).length;
  const sc004 = chaos.findings.filter((f) => f.code === "SC004");
  const gapFinding = scenarioResult.findings.find((f) => f.code === "SF001");
  const scenarioOk =
    scenarioResult.verdict === "fail" &&
    scenarioResult.findings.length === GOLDEN_DEMO.scenarioFindings &&
    gapFinding !== undefined &&
    /missing from the reconnect window/.test(gapFinding.detail);
  const checks: Array<[string, boolean, string]> = [
    ["frames recorded", run.frames === GOLDEN_DEMO.frames, `${run.frames} (expected ${GOLDEN_DEMO.frames})`],
    ["out/in/info split", out === GOLDEN_DEMO.out && inN === GOLDEN_DEMO.in && info === GOLDEN_DEMO.info, `${out}/${inN}/${info} (expected ${GOLDEN_DEMO.out}/${GOLDEN_DEMO.in}/${GOLDEN_DEMO.info})`],
    ["contract events inferred", contractCount === GOLDEN_DEMO.contractEvents, `${contractCount} (expected ${GOLDEN_DEMO.contractEvents})`],
    [
      "scenario verdict",
      scenarioOk,
      `${scenarioResult.verdict} with ${scenarioResult.findings.length} finding(s) (expected fail-with-expected-gap: SF001 backlog window)`,
    ],
    ["SC004 double-apply raised", sc004.length === GOLDEN_DEMO.sc004Findings, `${sc004.length} (expected ${GOLDEN_DEMO.sc004Findings})`],
    ["coherence probe ok", chaos.probe.ok === GOLDEN_DEMO.probeOk, `${chaos.probe.ok} (expected ${GOLDEN_DEMO.probeOk})`],
  ];
  let allOk = true;
  console.log("\nGolden verification:");
  for (const [name, ok, actual] of checks) {
    allOk = allOk && ok;
    console.log(`  ${ok ? "✓" : "✗"} ${name}: ${actual}`);
  }
  console.log(
    allOk
      ? "\n✓ golden outcome verified — the planted backlog bug and the duplicate double-apply were both caught; README and docs match reality"
      : "\n✗ golden MISMATCH — update GOLDEN_DEMO in src/engine/golden.ts, README and docs",
  );

  await closeFixture();
  return allOk;
}

async function main(): Promise<void> {
  try {
    await program.parseAsync(process.argv);
  } catch (err) {
    if (err instanceof CommanderError) {
      process.exitCode = err.code === "commander.helpDisplayed" || err.code === "commander.version" ? 0 : 2;
      return;
    }
    const message = err instanceof UsageError ? err.message : err instanceof Error ? err.message : String(err);
    console.error(`socketproof: ${message}`);
    process.exitCode = 2;
  }
}

void main();
