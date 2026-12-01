# SocketProof

> **"Your WebSocket layer has zero tests. Fix that."**
> Record real WebSocket sessions into replayable traces, infer per-event payload
> contracts, assert live servers against them, chaos-replay disconnects / duplicate
> delivery / reordering / slow consumers / bursts, and run scripted scenario specs —
> deterministic, seeded, and CI-gated. v0.2.0 adds golden contract baselines and
> standalone replay-script export.

Part of the **DevTools Lab** by Anik Paul — one engine, two surfaces (CLI ⇄ UI in full
parity), planted-bug fixtures as the test suite.

## Quickstart

```bash
bun install
bun run demo          # golden gate: record → infer → scenario → chaos (exit 1 on mismatch)
bun run dev           # workspace UI + HTTP API on http://localhost:3111
bun run cli -- record --demo --out traces/demo.json
bun run cli -- check --trace traces/demo.json --url demo
bun run cli -- chaos --trace traces/demo.json --url demo --profile all --seed 42
bun run cli -- scenarios --url demo
bun run cli -- golden promote traces/demo.json
bun run cli -- golden check --demo --seconds 3
bun run cli -- replay traces/demo.json --out replay.js
bun run typecheck
```

Every command accepts `--url ws://host:port` to audit a real server, or `--url demo` /
`--demo` for the bundled in-process fixture. Exit codes: `0` clean · `1` findings ·
`2` usage error.

## What it does

1. **Record** — capture every frame (direction, timing, payload) of a session into a
   replayable trace under `data/traces/`.
2. **Infer** — merge recorded payloads into a **shallow** per-event contract (leaf types,
   object keys, array items, nullability from sampled frames — not full JSON Schema) + ack stats.
   The contract IS the editable spec. **Wire format:** JSON text frames only (`{event, data, ackId?}`).
3. **Check** — replay a trace's outbound events against a live target and assert the
   contract: schema violations, unknown events, missing acks, ack timeouts.
4. **Chaos** — replay with injected disconnects, duplicate deliveries, reordering,
   delays and bursts (seeded PRNG, default seed 42), then a coherence probe.
5. **Scenarios** — scripted JSON specs (`send / expect / disconnect / reconnect /
   assertNoGaps`) with per-step timeouts and ✓/✗ results.
6. **Diff** — two traces: events added/removed, count deltas, schema drift.
7. **Golden** (v0.2.0) — promote one trace's contract to a persisted baseline
   (`data/golden.json`), then re-record fresh sessions against any live target and diff them
   against it: missing events (G001), unexpected events (G002), schema drift (G003). Exit 1 on
   drift — a CI gate for protocol regressions. `golden show` prints the baseline.
8. **Replay export** (v0.2.0) — generate a standalone Node replay script for every recorded OUT
   frame (real pacing, gaps capped at 500ms, every IN frame logged as JSON).

## Golden numbers (bundled fixture — verified by `bun run demo`)

| Check | Value |
|---|---|
| frames recorded | **33** (9 out / 22 in / 2 info) |
| contract events inferred | **5** |
| `reconnect-backlog` scenario | **fails with 1 finding** — SF001 backlog gap (catches the planted bug) |
| chaos `all --seed 42` | **1 × SC004** duplicate double-apply |
| coherence probe after chaos | **ok** |

`npm run demo` always proves exactly two planted behaviors: **SF001** (reconnect backlog gap
in the `reconnect-backlog` scenario) and **SC004** (duplicate double-apply under chaos).
It does not exercise every catalog code in one run.

Planted bugs the demo proves are caught: the reconnect **backlog skips one message**
from the disconnect window, and **duplicate delivery double-applies** (no idempotency
by ackId).

## Findings catalog

`SP001–SP005` contract checks · `SC001–SC005` chaos findings · `SF001–SF003` scenario
failures · `G001–G003` golden-baseline drift (v0.2.0) — full table with severities and fix
recipes in [`docs/DOCS.md`](docs/DOCS.md).

## HTTP API (same engine as the CLI)

`GET /api/health` · `GET /api/report` · `POST /api/record {url|demo, seconds}` ·
`POST /api/infer {trace}` · `POST /api/check {trace, url|demo}` ·
`POST /api/chaos {trace, url|demo, profile, seed}` · `POST /api/scenarios {dir|demo}` ·
`POST /api/diff {a, b}` · `GET /api/golden` · `POST /api/golden/promote {trace}` ·
`POST /api/golden/check {url|demo, seconds}` · `GET /api/replay/:name` · `GET /api/traces` ·
`GET /api/history` · `GET /api/export?format=json|md|csv` · `GET /api/docs`

## Architecture

```
src/engine/   pure deterministic core (recorder, schema, check, chaos, scenarios, diff, goldenbase, replay)
src/cli/      thin Commander wrapper (exit codes 0/1/2)
src/server/   Express: serves the engine over HTTP + the static UI
src/ui/       vanilla HTML/CSS/JS dashboard (no frameworks, no build step, no CDNs)
fixtures/     ws chat server with planted bugs + scenario pack (the test corpus)
data/         traces/*.json + golden.json (the promoted contract baseline, v0.2.0)
docs/         DOCS.md — full reference rendered inside the app's Docs tab
```

- **PATH RULE** — every path anchors to `import.meta.url`, never `process.cwd()`.
- **Determinism** — seeded PRNG + scripted demo conversation ⇒ byte-stable `demo`.
- **CI gate** — `check`, `chaos` and `scenarios` exit 1 on findings.

## License

MIT © Anik Paul
