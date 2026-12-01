# SocketProof — record, replay & chaos-test WebSocket contracts

> Record a real WebSocket session → infer a shallow per-event contract → assert a live server → chaos-inject disconnects/dupes/reorder/slow/flood → run scripted scenarios → promote a golden baseline. Realtime regressions stop shipping silently.

## 1. What is SocketProof?

SocketProof is a standalone, open-source **WebSocket contract and chaos toolkit**. It records sessions into replayable traces, infers per-event payload contracts, checks a live target against them, chaos-replays with a seeded PRNG, runs JSON scenario packs, diffs traces, promotes **golden** baselines, and exports standalone Node replay scripts.

It ships as a CLI (`socketproof record | infer | check | chaos | scenarios | diff | golden | replay | demo`) and an Express web UI with full CLI ⇄ UI parity. Targets: any `ws://host:port` or the bundled in-process **demo** chat fixture with planted bugs.

## 2. The problem

| Failure mode | Typical symptom |
| --- | --- |
| Untested realtime layer | Flash-sale reconnect storms break production first |
| Silent schema drift | One service renames a field; every client dies |
| No reconnect drills | Backlog gaps, duplicate apply, missed acks |
| `mock-socket` only | Mocks clients — never records a real server session into an assertable contract |
| Load testers | Throughput ≠ contract correctness |

SocketProof fills the gap: **contracts from reality + chaos before customers + CI exit codes**.

## 3. Features — CLI ⇄ UI

| Feature | CLI | Web UI |
| --- | --- | --- |
| Record session | `record --demo` / `--url` | Dashboard ● Record |
| Infer contract | `infer --trace` | Trace / Dashboard ⌘ Infer |
| Check live target | `check --trace --url` | ✓ Check contract |
| Chaos profiles | `chaos --profile … --seed` | Chaos tab |
| Scenario pack | `scenarios --url demo` | Scenarios tab |
| Trace diff | `diff a.json b.json` | Diff tab |
| Golden promote / check | `golden promote` / `check` | Golden tab |
| Replay script | `replay` | Golden replay card |
| History / export | — | History · JSON/MD/CSV |
| Docs | — | Docs tab |
| Golden demo pipeline | `demo` | Dashboard pre-wired to fixture |

## 4. Architecture

```
socketproof/
├── src/
│   ├── cli/index.ts
│   ├── server/index.ts       # default port 3111; serializes engine ops
│   ├── ui/                   # Dashboard · Trace · Chaos · Scenarios · Diff · Golden · History · Docs
│   ├── md.ts
│   └── engine/
│       ├── recorder / schema / check / chaos / scenarios / diff
│       ├── goldenbase.ts     # promote + check (G001–G003)
│       ├── replay export
│       └── types.ts
├── fixtures/chat-server/     # planted backlog gap + duplicate-apply bugs
├── data/                     # runtime traces + golden.json (gitignored)
└── docs/DOCS.md
```

Data flow:

```
 ws:// target  or  bundled fixture
        ▼
   record → Trace JSON (data/traces/)
        ▼
   infer → shallow SchemaNode contract
        ▼
   check / chaos / scenarios → findings (SP*/SC*/SF*)
        ▼
   golden promote → data/golden.json
   golden check → G001/G002/G003 vs fresh session
        ▼
   CLI exit codes · Express UI (browser never opens WS itself)
```

**Wire assumption:** text frames parseable as JSON. `{event, data, ackId?}` = event frames; else `raw`.  
**PATH RULE:** package paths via `import.meta.url`.  
**Determinism:** chaos `--seed` (default 42); demo conversation is scripted.

### Planted bugs in `fixtures/chat-server/`

| Bug | What proves it |
| --- | --- |
| Reconnect backlog skips a message | Scenario `reconnect-backlog` → **SF001** |
| Duplicate delivery double-applies (no ackId idempotency) | Chaos `dupes` → **SC004** |

## 5. Quickstart (30 seconds)

```bash
npm install
npm run demo                         # record→infer→scenario→chaos; proves SF001+SC004
npm run cli -- record --demo --out traces/demo.json
npm run cli -- check --trace traces/demo.json --url demo
PORT=3111 npm run dev                # http://localhost:3111
```

Pass any reachable `ws://…` instead of `--demo` to audit a real server.

## 6. CLI reference

Exit codes: **0** clean · **1** findings / failed scenarios / golden mismatch · **2** usage error.  
Most commands accept `--url ws://…` or `--url demo` / `--demo`.

| Command | Flags | What it does |
| --- | --- | --- |
| `record` | `--url`/`--demo`, `--seconds 1-120`, `--out`, `--json` | Capture a replayable trace |
| `infer` | `--trace` (required), `--out`, `--json` | Infer per-event contract tree |
| `check` | `--trace`, `--url`/`--demo`, `--seconds`, `--contract`, `--json` | Replay OUT events; assert contract |
| `chaos` | `--trace`, `--url`/`--demo`, `--profile dupes\|disconnects\|reorder\|slow\|flood\|all`, `--seed`, `--json` | Inject chaos + coherence probe |
| `scenarios` | `--dir`, `--url`/`--demo`, `--json` | Run scenario JSON pack |
| `diff` | `<a> <b>`, `--json` | Event set / count / schema drift |
| `golden promote` | `<trace>` | Write `data/golden.json` from inferred contract |
| `golden show` | `--json` | Print baseline |
| `golden check` | `--url`/`--demo`, `--seconds` | Fresh session vs golden (G001–G003); not persisted |
| `replay` | `<trace>`, `--out` | Standalone Node (CJS) OUT-frame replay script |
| `demo` | — | Full golden pipeline vs fixture (**SF001 + SC004**) |

### Scenario spec format

```json
{
  "name": "reconnect-backlog",
  "steps": [
    { "do": "connect" },
    { "do": "send", "event": "join", "data": { "room": "lobby", "user": "u1" } },
    { "do": "expect", "event": "joined", "withinMs": 2000 },
    { "do": "disconnect" },
    { "do": "reconnect" },
    { "do": "send", "event": "join", "data": { "room": "lobby", "user": "u1", "since": 0 } },
    { "do": "expect", "event": "backlog", "withinMs": 2000 },
    { "do": "assertNoGaps", "field": "data.messages.seq" }
  ]
}
```

Steps: `connect` · `send` · `expect` · `disconnect` · `reconnect` · `waitFor` · `assertNoGaps` · `sleep(ms)`.

## 7. HTTP API (default port 3111)

| Method | Path | Response |
| --- | --- | --- |
| GET | `/api/health` | `{ok, name, version, uptimeSec, tracesStored, lastVerdict}` |
| GET | `/api/report` | `{meta, traces[], last?, catalog[], golden}` |
| POST | `/api/record` | `{url?\|demo, seconds?}` → `RecordRun` |
| POST | `/api/infer` | `{trace}` → `{trace, contract}` |
| POST | `/api/check` | `{trace, url?\|demo, seconds?}` → `CheckResult` |
| POST | `/api/chaos` | `{trace, url?\|demo, profile, seed?}` → `ChaosResult` |
| POST | `/api/scenarios` | `{dir?\|demo, url?}` → `ScenariosResult` |
| POST | `/api/diff` | `{a, b}` → `DiffResult` |
| GET | `/api/golden` | Current golden + traces |
| POST | `/api/golden/promote` | `{trace}` → golden record |
| POST | `/api/golden/check` | `{url?\|demo, seconds?}` → match/drift/no-golden + G* findings |
| GET | `/api/replay/:name` | `{name, filename, script}` |
| GET | `/api/traces` / `/api/traces/:name` | Summaries / full trace |
| GET | `/api/history` | Last 8 engine ops |
| GET | `/api/export?format=json\|md\|csv` | Last verdict attachment |
| GET | `/api/docs` | `{markdown, html}` — this document |
| * | unknown `/api/*` | JSON 404 + hint |

Long ops are serialized server-side (one at a time; fixture closed after each).  
**Persisted:** `data/traces/*.json`, `data/golden.json` (promote only). Golden checks never write traces.

## 8. Web UI guide

Tabs: **Dashboard · Trace · Chaos · Scenarios · Diff · Golden · History · Docs**.

- **Dashboard** — target (ws URL / bundled demo), Record / Infer / Check / Scenarios, stats, last verdict, export.
- **Trace** — timeline + frame table; infer contract tree.
- **Chaos** — profile + seed → pass chips, probe banner, findings.
- **Scenarios** — per-scenario ✓/✗ step cards.
- **Diff** — added/removed events, count deltas, schema drift.
- **Golden** — status / promote / check / replay script + copy.
- **History** — last 8 ops with full JSON.
- **Docs** — this file.

## 9. CLI ⇄ UI parity

| CLI | UI |
| --- | --- |
| `record --demo` | Dashboard ● Record |
| `infer` | Trace / Dashboard Infer |
| `check` | ✓ Check contract |
| `chaos` | Chaos tab |
| `scenarios` | Scenarios tab |
| `diff` | Diff tab |
| `golden promote` / `show` / `check` | Golden tab |
| `replay` | Golden replay card |
| `demo` | Dashboard fixture flow |

Same engine — UI is a viewer, never a second brain.

## 10. Findings reference

| Code | Severity | Catches | Fix recipe |
| --- | --- | --- | --- |
| SP001 | high | Payload vs inferred contract | Align payload or tighten schema |
| SP002 | medium | Unknown event | Add to contract or stop emitting |
| SP003 | high | ackId with no `__ack` | Ack every ackId frame |
| SP004 | medium | Late / `ok:false` ack | Meet ack budget |
| SP005 | critical | Drop mid-replay | Fix crash during exchange |
| SC001 | critical | Never accepts reconnect | Fix backlog / limits |
| SC002 | high | No frames for 5s | Event-loop starvation |
| SC003 | critical | Contract broken after chaos | State corruption — fix before ship |
| SC004 | high | Dup delivery double-apply | Idempotency by ackId / client id |
| SC005 | medium | Slow-consumer timeout | Backpressure / buffering |
| SF001 | high | Scenario step failed | Fix server behavior (or step) |
| SF002 | high | Scenario total timeout | Shrink steps / raise budget |
| SF003 | critical | Connection refused | Wrong URL or server down |
| G001 | critical | Golden event missing | Restore event or re-promote |
| G002 | medium | Unexpected event vs golden | Fold into spec or stop emitting |
| G003 | high | Shared event schema drift | Align payload or version + re-promote |

**Golden demo** (`npm run demo`): **33 frames** (9 out / 22 in / 2 info) · **5 contract events** · scenario fails with **SF001** (gap is the point) · **1 × SC004** · coherence probe **ok**. Demo always proves **SF001 + SC004**; other codes need explicit check/chaos/scenarios runs.

## 11. How it helps engineers — three concrete scenarios

### Scenario A — contract from production traffic

`record` a staging session → `infer` → commit the contract mindset → `check` in CI against a containerized server. Schema drift becomes exit code 1 (SP001/SP002).

### Scenario B — chaos before the flash sale

`chaos --profile all --seed 42` injects disconnects/dupes/reorder/slow/flood; coherence probe + SC* findings catch double-apply and dead reconnects before customers do.

### Scenario C — golden baseline across releases

`golden promote traces/good.json` then `golden check --demo` (or a live URL) every build — G001/G002/G003 catch protocol regressions even without the original trace file.

## 12. Limitations (honest)

- JSON **text frames** only; binary / non-JSON ignored (bucketed as `raw`).
- Contracts are a **shallow** type merge — not full JSON Schema / OpenAPI.
- Needs a **reachable** WebSocket (or bundled fixture).
- `demo` golden-proves **SF001 + SC004** only.
- `data/` traces and golden are **runtime artifacts** — gitignored; do not commit.

## 13. FAQ

**Does the browser open WebSockets?** No. The server runs engine ops; the UI only calls HTTP.

**Can I test my own server?** Yes — `--url ws://host:port` on record/check/chaos/scenarios/golden check.

**Where is the golden file?** `data/golden.json`, written only by `golden promote` / `POST /api/golden/promote`.

## 14. Contributing

```bash
npm install
npm run typecheck
npm run demo          # must exit 0 (SF001 + SC004 goldens)
```

Engine changes → update fixture + `GOLDEN_DEMO` / demo assertions + this DOCS file together.

## 15. License

MIT © Anik Paul — see `LICENSE`.

## What’s included since v0.2.0

- **Golden baseline** (`goldenbase.ts`): promote / show / check with G001–G003.
- **Replay script export**: CLI `replay` + `GET /api/replay/:name` (standalone Node CJS; needs your `ws` install).
- **UI Golden tab** + CSV export on Dashboard; history records `golden-promote` / `golden-check`.
