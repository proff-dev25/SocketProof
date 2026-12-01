/**
 * Golden demo outcome — the exact, deterministic numbers the bundled fixture
 * must produce so `socketproof demo` can verify that README + docs match
 * reality. Derived from the scripted conversation in engine/recorder.ts
 * (9 sends · 22 server frames incl. the planted duplicate-join quirk · open+close).
 */
export const GOLDEN_DEMO = {
  scenarioName: "reconnect-backlog",
  frames: 33,
  out: 9,
  in: 22,
  info: 2,
  contractEvents: 5,
  scenarioFindings: 1,
  sc004Findings: 1,
  probeOk: true,
} as const;
