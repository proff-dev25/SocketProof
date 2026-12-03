/* SocketProof UI — vanilla SPA. No build step, no CDNs, no dependencies.
 * Tabs: Dashboard | Trace | Chaos | Scenarios | Diff | Golden | History | Docs.
 * Every long op goes through the server API (the browser never opens a
 * WebSocket itself — gateway parity by construction).
 */
(() => {
  "use strict";

  // Spec helper: every API call carries the XTransformPort marker.
  const api = (p, opts) =>
    fetch(p + (p.includes("?") ? "&" : "?") + "XTransformPort=" + window.XT_PORT, opts).then((r) => {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });

  const post = (p, body) =>
    api(p, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });

  const SEV_RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
  const PROFILES = ["dupes", "disconnects", "reorder", "slow", "flood", "all"];

  const state = {
    report: null,
    contract: null,
    selectedTrace: null,
    traceDetail: null,
    scenarios: null,
    diff: null,
    golden: null,
    history: null,
    docs: null,
    busy: false,
    loaded: { dashboard: false, trace: false, chaos: false, scenarios: false, diff: false, golden: false, history: false, docs: false },
  };

  const $ = (sel) => document.querySelector(sel);
  const panes = {
    dashboard: $("#pane-dashboard"),
    trace: $("#pane-trace"),
    chaos: $("#pane-chaos"),
    scenarios: $("#pane-scenarios"),
    diff: $("#pane-diff"),
    golden: $("#pane-golden"),
    history: $("#pane-history"),
    docs: $("#pane-docs"),
    creator: $("#pane-creator") /* __creator_tab_support__ */,
  };
  const errorBanner = $("#error-banner");

  const esc = (s) =>
    String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");

  function showError(on) {
    errorBanner.classList.toggle("hidden", !on);
  }

  function toast(msg, cls) {
    const root = $("#toast-root");
    if (!root) return;
    const el = document.createElement("div");
    el.className = "toast " + (cls || "");
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  function setVersion(v) {
    const badge = $("#version-badge");
    if (badge && v) badge.textContent = "v" + v;
  }

  function skeletons(n, card) {
    let out = "";
    for (let i = 0; i < n; i++) out += '<div class="skeleton ' + (card ? "card-skel" : "") + '"></div>';
    return out;
  }

  function worstSeverity(findings) {
    if (!findings || !findings.length) return null;
    return findings.slice().sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity])[0];
  }

  function shortPayload(data, max) {
    if (data === undefined) return "";
    let s;
    try {
      s = typeof data === "string" ? data : JSON.stringify(data);
    } catch {
      s = String(data);
    }
    s = s || "";
    return s.length > (max || 90) ? s.slice(0, (max || 90) - 1) + "…" : s;
  }

  // ── tab plumbing ──────────────────────────────────────────────────────────
  function activate(tab) {
    document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    Object.entries(panes).forEach(([name, el]) => el.classList.toggle("hidden", name !== tab));
    if (!state.loaded[tab]) load(tab);
  }

  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => activate(btn.dataset.tab));
  });

  async function load(tab) {
    if (tab === "creator") {
      state.loaded.creator = true; /* static Creator pane */
      return;
    }
    showError(false);
    if (tab === "dashboard") {
      state.loaded.dashboard = true;
      return renderDashboard();
    }
    if (tab === "trace") {
      state.loaded.trace = true;
      panes.trace.innerHTML = skeletons(3, true);
      await refreshTraces();
      return;
    }
    if (tab === "chaos") {
      state.loaded.chaos = true;
      return renderChaos();
    }
    if (tab === "scenarios") {
      state.loaded.scenarios = true;
      return renderScenarios();
    }
    if (tab === "diff") {
      state.loaded.diff = true;
      panes.diff.innerHTML = skeletons(2, true);
      await refreshTraces();
      return renderDiff();
    }
    if (tab === "golden") {
      state.loaded.golden = true;
      panes.golden.innerHTML = skeletons(3, true);
      const g = await api("/api/golden");
      state.golden = g;
      return renderGolden();
    }
    if (tab === "history") {
      state.loaded.history = true;
      panes.history.innerHTML = skeletons(3);
      const h = await api("/api/history");
      state.history = h.entries || [];
      return renderHistory();
    }
    if (tab === "docs") {
      state.loaded.docs = true;
      panes.docs.innerHTML = skeletons(4);
      const d = await api("/api/docs");
      state.docs = d;
      panes.docs.innerHTML = '<div class="docs">' + d.html + "</div>";
      return;
    }
  }

  // ── shared renderers ──────────────────────────────────────────────────────
  function findingsHtml(findings, title) {
    if (!findings || findings.length === 0) {
      return '<div class="verdict ok">✓ ' + esc(title || "No findings") + " — the contract holds</div>";
    }
    const worst = worstSeverity(findings);
    let out =
      '<div class="verdict bad">✗ ' +
      esc(title || "Findings") + ": " + findings.length +
      (worst ? ' · worst ' + esc(worst.code) + " (" + esc(worst.severity) + ")" : "") +
      "</div>";
    for (const f of findings) {
      out +=
        '<div class="finding">' +
        '<div class="finding-head"><span class="code-chip ' + esc(f.severity) + '">' + esc(f.code) + "</span>" +
        '<span class="chip ' + esc(f.severity) + '">' + esc(f.severity) + "</span>" +
        '<span class="finding-title">' + esc(f.title) + "</span></div>" +
        '<div class="finding-msg">' + esc(f.detail) + "</div>" +
        (f.fix ? '<div class="finding-fix"><span class="arrow">→ fix:</span> ' + esc(f.fix) + "</div>" : "") +
        '<div class="finding-loc">' + esc(f.id) + "</div>" +
        "</div>";
    }
    return out;
  }

  function traceOptions(selected) {
    const traces = (state.report && state.report.traces) || [];
    if (!traces.length) return '<option value="">(no traces yet — record one first)</option>';
    return (
      '<option value="">— pick a trace —</option>' +
      traces
        .map(
          (t) =>
            '<option value="' + esc(t.name) + '"' + (t.name === selected ? " selected" : "") + ">" +
            esc(t.name) + " (" + t.frameCount + " frames)</option>",
        )
        .join("")
    );
  }

  function refreshTraces() {
    return api("/api/report")
      .then((r) => {
        state.report = r;
        return r;
      })
      .catch((e) => {
        showError(true);
        throw e;
      });
  }

  // ── dashboard ─────────────────────────────────────────────────────────────
  function renderDashboard() {
    const r = state.report;
    const traces = (r && r.traces) || [];
    const last = r && r.last;
    const findings = last && last.findings;
    const panes$ = panes.dashboard;
    panes$.innerHTML =
      '<div class="card target-card">' +
      '<h2 class="card-title">Target — record, check &amp; chaos any WebSocket server</h2>' +
      '<div class="target-row">' +
      '<input id="target-url" class="target-input" type="text" placeholder="ws://127.0.0.1:PORT (leave empty + tick demo for the bundled chat server)" aria-label="WebSocket target URL" />' +
      '<label class="check-line"><input type="checkbox" id="target-demo" checked /> use bundled demo server</label>' +
      '<select id="target-seconds" class="target-select" aria-label="Record window seconds">' +
      '<option value="2">2s window</option><option value="5" selected>5s window</option><option value="10">10s window</option><option value="20">20s window</option>' +
      "</select>" +
      '<button class="btn" id="btn-record" type="button">● Record</button>' +
      "</div>" +
      '<div class="target-row" style="margin-top:10px">' +
      '<select id="dash-trace" class="target-select" style="flex:1 1 220px" aria-label="Trace selector">' + traceOptions(state.selectedTrace) + "</select>" +
      '<button class="btn ghost" id="btn-check" type="button">✓ Check contract</button>' +
      '<button class="btn ghost" id="btn-infer" type="button">⌘ Infer schema</button>' +
      '<button class="btn ghost" id="btn-scenarios-dash" type="button">▶ Run scenarios</button>' +
      '<span class="subtle" id="dash-status"></span>' +
      "</div>" +
      "</div>" +
      '<div class="stats">' +
      '<div class="card stat total"><div class="stat-label">Traces stored</div><div class="stat-value">' + traces.length + "</div></div>" +
      '<div class="card stat frames"><div class="stat-label">Frames (last record)</div><div class="stat-value" id="stat-frames">—</div></div>' +
      '<div class="card stat total"><div class="stat-label">Contract events (last infer)</div><div class="stat-value" id="stat-events">—</div></div>' +
      '<div class="card stat findings"><div class="stat-label">Last verdict</div><div class="stat-value" style="font-size:15px;line-height:1.3" id="stat-last">' + (last ? esc(last.kind) : "—") + "</div></div>" +
      "</div>" +
      '<div id="dash-result">' +
      (last
        ? '<div class="card"><h2 class="card-title">Last verdict — ' + esc(last.kind) + " · " + esc(last.at) + '</h2><div class="subtle" style="margin-bottom:10px">' + esc(last.target) + " · " + esc(last.summary) + "</div>" +
          findingsHtml(findings, "Findings") +
          '<div style="margin-top:12px"><button class="btn ghost" id="btn-export-json" type="button">⬇ export JSON</button> <button class="btn ghost" id="btn-export-md" type="button">⬇ export MD</button> <button class="btn ghost" id="btn-export-csv" type="button">⬇ export CSV</button></div></div>'
        : '<div class="empty">No verdict yet — hit “● Record” (demo is pre-selected), then “✓ Check contract” or “▶ Run scenarios”.</div>') +
      "</div>";

    const status = $("#dash-status");
    const setBusy = (on, label) => {
      state.busy = on;
      ["btn-record", "btn-check", "btn-infer", "btn-scenarios-dash"].forEach((id) => {
        const b = $("#" + id);
        if (b) b.disabled = on;
      });
      status.textContent = on ? label : "";
    };

    const target = () => {
      const demo = $("#target-demo").checked;
      const url = $("#target-url").value.trim();
      return demo ? { demo: true } : url ? { url } : null;
    };

    $("#btn-record").addEventListener("click", async () => {
      const t = target();
      if (!t) return toast("Pick a target: tick demo or enter a ws:// URL", "err");
      setBusy(true, "recording…");
      panes$.querySelector("#dash-result").innerHTML = skeletons(2, true);
      try {
        const run = await post("/api/record", { ...t, seconds: Number($("#target-seconds").value) });
        state.selectedTrace = run.name || state.selectedTrace;
        $("#stat-frames").textContent = String(run.frames);
        await refreshTraces();
        renderDashboard();
        toast("Recorded " + run.frames + " frames from " + run.url, "ok");
      } catch (e) {
        toast("Record failed: " + e.message, "err");
        renderDashboard();
      } finally {
        setBusy(false, "");
      }
    });

    $("#btn-infer").addEventListener("click", async () => {
      const trace = $("#dash-trace").value;
      if (!trace) return toast("Pick a trace first", "err");
      setBusy(true, "inferring…");
      try {
        const res = await post("/api/infer", { trace });
        state.contract = res.contract;
        state.selectedTrace = trace;
        $("#stat-events").textContent = String(Object.keys(res.contract.events).length);
        panes$.querySelector("#dash-result").innerHTML =
          '<div class="card"><h2 class="card-title">Inferred contract — ' + esc(trace) + "</h2>" + contractHtml(res.contract) + "</div>";
        toast("Contract inferred", "ok");
      } catch (e) {
        toast("Infer failed: " + e.message, "err");
      } finally {
        setBusy(false, "");
      }
    });

    $("#btn-check").addEventListener("click", async () => {
      const trace = $("#dash-trace").value;
      if (!trace) return toast("Pick a trace first", "err");
      const t = target();
      if (!t) return toast("Pick a target: tick demo or enter a ws:// URL", "err");
      setBusy(true, "checking…");
      panes$.querySelector("#dash-result").innerHTML = skeletons(2, true);
      try {
        const res = await post("/api/check", { trace, ...t });
        state.selectedTrace = trace;
        panes$.querySelector("#dash-result").innerHTML =
          '<div class="card"><h2 class="card-title">Contract check — ' + esc(trace) + " vs " + esc(res.url) + '</h2><div class="subtle" style="margin-bottom:10px">replayed ' +
          res.replayed + " event(s) · window " + res.durationMs + 'ms</div>' +
          checkTableHtml(res) + findingsHtml(res.findings, "Check findings") + "</div>";
        toast(res.findings.length ? res.findings.length + " finding(s)" : "Contract check clean", res.findings.length ? "err" : "ok");
      } catch (e) {
        toast("Check failed: " + e.message, "err");
        renderDashboard();
      } finally {
        setBusy(false, "");
      }
    });

    $("#btn-scenarios-dash").addEventListener("click", () => {
      activate("scenarios");
      const b = $("#btn-run-scenarios");
      if (b) b.click();
    });

    const exJ = $("#btn-export-json");
    if (exJ) exJ.addEventListener("click", () => download("/api/export?format=json", "socketproof-verdict.json"));
    const exM = $("#btn-export-md");
    if (exM) exM.addEventListener("click", () => download("/api/export?format=md", "socketproof-verdict.md"));
    const exC = $("#btn-export-csv");
    if (exC) exC.addEventListener("click", () => download("/api/export?format=csv", "socketproof-verdict.csv"));
  }

  function checkTableHtml(res) {
    const rows = (res.perEvent || [])
      .map(
        (p) =>
          "<tr><td class=\"mono\">" + esc(p.event) + "</td><td class=\"center\">" + p.sent + "</td><td class=\"center\">" + p.received +
          '</td><td class="center ' + (p.violations ? "status-bad" : "status-ok") + '">' + p.violations + "</td></tr>",
      )
      .join("");
    return (
      '<div class="scroll-x"><table class="matrix"><thead><tr><th>event</th><th class="center">sent</th><th class="center">received</th><th class="center">violations</th></tr></thead><tbody>' +
      rows + "</tbody></table></div>" +
      (res.unknownEvents && res.unknownEvents.length
        ? '<div class="subtle" style="margin-top:8px">unknown events: ' + res.unknownEvents.map(esc).join(", ") + "</div>"
        : "")
    );
  }

  function contractHtml(contract) {
    const names = Object.keys(contract.events);
    if (!names.length) return '<div class="empty">No event frames in this trace.</div>';
    let out = '<div class="schema-tree">';
    for (const name of names) {
      const ec = contract.events[name];
      out +=
        '<div style="margin-bottom:10px"><span class="sk">' + esc(name) + "</span>" +
        ' <span class="subtle">×' + ec.count + (ec.ack && ec.ack.seen ? " · acks " + ec.ack.seen + (ec.ack.timeouts ? " (" + ec.ack.timeouts + " timeouts)" : "") : "") + "</span>" +
        schemaNodeHtml(ec.schema) + "</div>";
    }
    if (contract.raw && contract.raw.count) {
      out += '<div><span class="sk">(raw frames)</span> <span class="subtle">×' + contract.raw.count + "</span>" + schemaNodeHtml(contract.raw.schema) + "</div>";
    }
    return out + "</div>";
  }

  function schemaNodeHtml(node, key) {
    if (!node) return "";
    const label = key !== undefined ? '<span class="sk">' + esc(key) + "</span>: " : "";
    let type = '<span class="st">' + esc(node.type) + "</span>" + (node.nullable ? '<span class="snull"> | null</span>' : "");
    if (node.type === "object" && node.keys) {
      const inner = Object.keys(node.keys)
        .map((k) => "<div>" + schemaNodeHtml(node.keys[k], k) + "</div>")
        .join("");
      return "<div>" + label + "{ " + type + ' }<div class="schema-branch">' + inner + "</div></div>";
    }
    if (node.type === "array" && node.item) {
      return "<div>" + label + "[ " + type + " ]" + '<div class="schema-branch">' + schemaNodeHtml(node.item) + "</div></div>";
    }
    return "<div>" + label + type + "</div>";
  }

  function download(path, filename) {
    fetch(path + (path.includes("?") ? "&" : "?") + "XTransformPort=" + window.XT_PORT)
      .then((r) => {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.blob();
      })
      .then((b) => {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(b);
        a.download = filename;
        a.click();
        URL.revokeObjectURL(a.href);
        toast("Exported " + filename, "ok");
      })
      .catch((e) => toast("Export failed: " + e.message, "err"));
  }

  // ── trace tab ─────────────────────────────────────────────────────────────
  async function renderTraceTab() {
    await refreshTraces().catch(() => undefined);
    const traces = (state.report && state.report.traces) || [];
    const sel = state.selectedTrace;
    panes.trace.innerHTML =
      '<div class="toolbar"><div><h2 class="h-title">Trace explorer</h2><div class="subtle">recorded sessions → timeline + inferred contract</div></div>' +
      '<button class="btn ghost" id="tr-refresh" type="button">↻ Refresh</button></div>' +
      '<div class="card" style="margin-bottom:14px"><div class="target-row">' +
      '<select id="trace-select" class="target-select" style="flex:1 1 260px" aria-label="Trace selector">' + traceOptions(sel) + "</select>" +
      '<button class="btn ghost" id="btn-trace-infer" type="button">⌘ Infer schema</button>' +
      "</div></div>" +
      '<div id="trace-detail">' + (traces.length ? "" : '<div class="empty">No traces yet — record one from the Dashboard.</div>') + "</div>" +
      '<div id="trace-contract" style="margin-top:14px"></div>';

    $("#tr-refresh").addEventListener("click", async () => {
      panes.trace.innerHTML = skeletons(3, true);
      await refreshTraces().catch(() => undefined);
      renderTraceTab();
    });
    $("#trace-select").addEventListener("change", (e) => {
      state.selectedTrace = e.target.value || null;
      renderTraceDetail();
    });
    $("#btn-trace-infer").addEventListener("click", async () => {
      const trace = $("#trace-select").value;
      if (!trace) return toast("Pick a trace first", "err");
      try {
        const res = await post("/api/infer", { trace });
        state.contract = res.contract;
        state.selectedTrace = trace;
        $("#trace-contract").innerHTML =
          '<div class="card"><h2 class="card-title">Inferred contract — ' + esc(trace) + "</h2>" + contractHtml(res.contract) + "</div>";
        toast("Contract inferred", "ok");
      } catch (e) {
        toast("Infer failed: " + e.message, "err");
      }
    });
    renderTraceDetail();
  }

  function renderTraceDetail() {
    const host = $("#trace-detail");
    const traces = (state.report && state.report.traces) || [];
    const summary = traces.find((t) => t.name === state.selectedTrace);
    if (!summary) {
      host.innerHTML = '<div class="empty">Pick a trace to explore its timeline.</div>';
      return;
    }
    api("/api/traces/" + encodeURIComponent(summary.name))
      .then((trace) => {
        state.traceDetail = trace;
        const dur = Math.max(trace.meta.durationMs, 1);
        const marks = trace.events
          .filter((ev) => ev.kind !== "info")
          .map((ev) => {
            const left = Math.min(100, Math.max(0, (ev.tMs / dur) * 100));
            return '<span class="tl-event ' + esc(ev.dir) + '" style="left:' + left + '%" title="#' + ev.seq + " " + esc(ev.dir) + " " + esc(ev.event || ev.kind) + " @" + ev.tMs + 'ms"></span>';
          })
          .join("");
        const rows = trace.events
          .map(
            (ev) =>
            "<tr><td class=\"dim\">#" + ev.seq + "</td><td class=\"dim\">" + ev.tMs + 'ms</td><td><span class="kind-badge ' +
            (ev.dir === "info" ? "info2" : ev.dir) + '">' + (ev.dir === "out" ? "→ out" : ev.dir === "in" ? "← in" : "· info") + "</span></td><td class=\"mono\">" +
            esc(ev.event || ev.kind) + "</td><td class=\"msg\">" + esc(ev.event ? shortPayload(ev.data) : ev.raw || "") + "</td></tr>",
          )
          .join("");
        host.innerHTML =
          '<div class="card"><div class="finding-head" style="margin-bottom:10px"><h2 class="card-title" style="margin:0">' + esc(summary.name) + "</h2>" +
          '<span class="kind-badge">' + esc(trace.meta.mode || "live") + "</span>" +
          '<span class="subtle">' + esc(trace.meta.url) + " · " + trace.events.length + " frames · " + trace.meta.durationMs + 'ms</span></div>' +
          '<div class="tl-track" aria-hidden="true">' + marks + '</div><div class="tl-scale"><span>0ms</span><span>' + trace.meta.durationMs + 'ms</span></div>' +
          '<div class="scroll-x" style="margin-top:12px;max-height:340px;overflow-y:auto"><table class="matrix ev-table"><thead><tr><th>#</th><th>t</th><th>dir</th><th>event</th><th>payload</th></tr></thead><tbody>' +
          rows + "</tbody></table></div></div>";
      })
      .catch((e) => {
        host.innerHTML = '<div class="empty">Cannot load trace: ' + esc(e.message) + "</div>";
      });
  }

  // ── chaos tab ─────────────────────────────────────────────────────────────
  function renderChaos() {
    panes.chaos.innerHTML =
      '<div class="toolbar"><div><h2 class="h-title">Chaos replay</h2><div class="subtle">disconnects · duplicate delivery · reordering · slow consumer · bursts — then a coherence probe</div></div></div>' +
      '<div class="card target-card"><div class="target-row">' +
      '<select id="chaos-trace" class="target-select" style="flex:1 1 240px" aria-label="Trace selector">' + traceOptions(state.selectedTrace) + "</select>" +
      '<label class="check-line"><input type="checkbox" id="chaos-demo" checked /> demo server</label>' +
      '<input id="chaos-url" class="target-input" style="flex:1 1 200px" type="text" placeholder="ws://host:port (untick demo)" aria-label="Chaos target URL" />' +
      '<select id="chaos-profile" class="target-select" aria-label="Chaos profile">' +
      PROFILES.map((p) => '<option value="' + p + '"' + (p === "all" ? " selected" : "") + ">" + p + "</option>").join("") +
      "</select>" +
      '<input id="chaos-seed" class="target-input" style="flex:0 0 90px" type="text" value="42" aria-label="PRNG seed" />' +
      '<button class="btn" id="btn-chaos" type="button">⚡ Chaos</button>' +
      "</div></div>" +
      '<div id="chaos-result"><div class="empty">Runs every injection in one pass, then probes whether the server still honors its contract.</div></div>';

    $("#btn-chaos").addEventListener("click", async () => {
      const trace = $("#chaos-trace").value;
      if (!trace) return toast("Pick a trace first", "err");
      const demo = $("#chaos-demo").checked;
      const url = $("#chaos-url").value.trim();
      const target = demo ? { demo: true } : url ? { url } : null;
      if (!target) return toast("Tick demo or enter a ws:// URL", "err");
      const seedRaw = $("#chaos-seed").value.trim();
      const seed = seedRaw === "" ? undefined : Number(seedRaw);
      if (seed !== undefined && (!Number.isInteger(seed) || seed < 0)) return toast("Seed must be a non-negative integer", "err");
      const btn = $("#btn-chaos");
      btn.disabled = true;
      $("#chaos-result").innerHTML = skeletons(2, true);
      try {
        const res = await post("/api/chaos", { trace, ...target, profile: $("#chaos-profile").value, seed });
        state.selectedTrace = trace;
        const passes = (res.passes || [])
          .map(
            (p) =>
              '<span class="pass-chip">' + esc(p.profile) + " — sent " + p.sent + (p.disconnects ? " · " + p.disconnects + " drop(s)" : "") + "</span>",
          )
          .join("");
        $("#chaos-result").innerHTML =
          '<div class="card"><h2 class="card-title">Chaos — ' + esc(res.profile) + " · seed " + res.seed + " vs " + esc(res.url) + "</h2>" +
          '<div class="pass-grid">' + passes + "</div>" +
          (res.probe && res.probe.ok
            ? '<div class="verdict ok">✓ coherence probe ok — contract holds after chaos (' + esc((res.probe.eventsSeen || []).join(", ")) + ")</div>"
            : '<div class="verdict bad">✗ coherence probe broken — ' + esc((res.probe && res.probe.violations || []).join(" · ")) + "</div>") +
          findingsHtml(res.findings, "Chaos findings") +
          "</div>";
        toast(res.findings.length ? res.findings.length + " chaos finding(s)" : "Chaos clean — contract held", res.findings.length ? "err" : "ok");
      } catch (e) {
        toast("Chaos failed: " + e.message, "err");
        $("#chaos-result").innerHTML = '<div class="empty">Chaos did not run — see toast.</div>';
      } finally {
        btn.disabled = false;
      }
    });
  }

  // ── scenarios tab ─────────────────────────────────────────────────────────
  function renderScenarios() {
    panes.scenarios.innerHTML =
      '<div class="toolbar"><div><h2 class="h-title">Scenario tests</h2><div class="subtle">scripted client behaviors — join → disconnect → reconnect → assert backlog</div></div>' +
      '<button class="btn" id="btn-run-scenarios" type="button">▶ Run scenarios</button></div>' +
      '<div class="card target-card"><div class="target-row">' +
      '<label class="check-line"><input type="checkbox" id="sc-demo" checked /> demo server</label>' +
      '<input id="sc-url" class="target-input" style="flex:1 1 220px" type="text" placeholder="ws://host:port (untick demo)" aria-label="Scenario target URL" />' +
      '<input id="sc-dir" class="target-input" style="flex:1 1 220px" type="text" placeholder="scenario dir (default: bundled pack)" aria-label="Scenario directory" />' +
      "</div></div>" +
      '<div id="scenarios-result"><div class="empty">The bundled pack reconnect-backlog EXPECTS to fail against the fixture — it catches the planted backlog bug.</div></div>';

    $("#btn-run-scenarios").addEventListener("click", async () => {
      const demo = $("#sc-demo").checked;
      const url = $("#sc-url").value.trim();
      const target = demo ? { demo: true } : url ? { url } : null;
      if (!target) return toast("Tick demo or enter a ws:// URL", "err");
      const dir = $("#sc-dir").value.trim();
      const btn = $("#btn-run-scenarios");
      btn.disabled = true;
      $("#scenarios-result").innerHTML = skeletons(2, true);
      try {
        const res = await post("/api/scenarios", { ...target, ...(dir ? { dir } : {}) });
        state.scenarios = res;
        const cards = res.results
          .map((r) => {
            const steps = r.steps
              .map(
                (s) =>
                  '<li><span class="step-mark ' + esc(s.status) + '">' + (s.status === "pass" ? "✓" : s.status === "fail" ? "✗" : s.status === "skipped" ? "-" : "…") + "</span>" +
                  '<span class="step-do">' + esc(s.do) + (s.event ? " " + esc(s.event) : "") + '</span><span class="step-detail">' + esc(s.detail || "") + '</span><span class="step-ms">' + s.ms + 'ms</span></li>',
              )
              .join("");
            return (
              '<div class="scenario"><div class="scenario-head"><h3 style="margin:0;font-size:14px">' + esc(r.name) + "</h3>" +
              '<span class="chip ' + (r.verdict === "pass" ? "pass" : "critical") + '">' + r.verdict + "</span>" +
              '<span class="subtle">' + r.durationMs + 'ms</span></div><ul class="step-list">' + steps + "</ul>" +
              (r.findings && r.findings.length ? findingsHtml(r.findings, "Scenario findings") : "") +
              "</div>"
            );
          })
          .join("");
        $("#scenarios-result").innerHTML =
          '<div class="verdict ' + (res.failed ? "bad" : "ok") + '">' + (res.failed ? "✗ " : "✓ ") + res.passed + " passed · " + res.failed + " failed</div>" + cards;
        toast(res.failed ? res.failed + " scenario(s) failed" : "All scenarios passed", res.failed ? "err" : "ok");
      } catch (e) {
        toast("Scenarios failed: " + e.message, "err");
        $("#scenarios-result").innerHTML = '<div class="empty">Scenarios did not run — see toast.</div>';
      } finally {
        btn.disabled = false;
      }
    });
  }

  // ── diff tab ──────────────────────────────────────────────────────────────
  async function renderDiff() {
    await refreshTraces().catch(() => undefined);
    panes.diff.innerHTML =
      '<div class="toolbar"><div><h2 class="h-title">Trace diff</h2><div class="subtle">what changed between two recordings — events, counts, schema drift</div></div></div>' +
      '<div class="card target-card"><div class="target-row">' +
      '<select id="diff-a" class="target-select" style="flex:1 1 220px" aria-label="Trace A">' + traceOptions(state.selectedTrace) + "</select>" +
      '<span class="subtle">↔</span>' +
      '<select id="diff-b" class="target-select" style="flex:1 1 220px" aria-label="Trace B">' + traceOptions() + "</select>" +
      '<button class="btn" id="btn-diff" type="button">⇄ Diff</button>' +
      "</div></div>" +
      '<div id="diff-result"><div class="empty">Pick two traces (A → B) and diff them.</div></div>';

    $("#btn-diff").addEventListener("click", async () => {
      const a = $("#diff-a").value;
      const b = $("#diff-b").value;
      if (!a || !b) return toast("Pick both traces", "err");
      if (a === b) return toast("Pick two different traces", "err");
      const btn = $("#btn-diff");
      btn.disabled = true;
      $("#diff-result").innerHTML = skeletons(2, true);
      try {
        const res = await post("/api/diff", { a, b });
        state.diff = res;
        const drift = (res.schemaDrift || [])
          .map((d) => "<tr><td class=\"mono\">" + esc(d.event) + '</td><td><span class="kind-badge">' + esc(d.kind) + '</span></td><td class="mono">' + esc(d.path) + '</td><td class="dim">' + esc(d.detail) + "</td></tr>")
          .join("");
        const counts = (res.countDeltas || [])
          .map(
            (c) =>
              "<tr><td class=\"mono\">" + esc(c.event) + "</td><td class=\"center\">" + c.a + '</td><td class="center">' + c.b +
              '</td><td class="center ' + (c.delta > 0 ? "status-ok" : c.delta < 0 ? "status-bad" : "") + '">' + (c.delta > 0 ? "+" : "") + c.delta + "</td></tr>",
          )
          .join("");
        $("#diff-result").innerHTML =
          '<div class="card"><h2 class="card-title">' + esc(res.a) + " → " + esc(res.b) + '</h2><div class="subtle" style="margin-bottom:10px">frames ' + res.framesA + " → " + res.framesB +
          ' (Δ' + (res.frameDelta > 0 ? "+" : "") + res.frameDelta + ")</div>" +
          '<div class="finding-head" style="margin-bottom:6px"><span class="kind-badge">added</span><span class="subtle">' + (res.eventsAdded.join(", ") || "—") + "</span></div>" +
          '<div class="finding-head" style="margin-bottom:10px"><span class="kind-badge out">removed</span><span class="subtle">' + (res.eventsRemoved.join(", ") || "—") + "</span></div>" +
          (counts ? '<h3 class="card-title">Count deltas</h3><div class="scroll-x"><table class="matrix"><thead><tr><th>event</th><th class="center">A</th><th class="center">B</th><th class="center">Δ</th></tr></thead><tbody>' + counts + "</tbody></table></div>" : "") +
          (drift ? '<h3 class="card-title" style="margin-top:14px">Schema drift</h3><div class="scroll-x"><table class="matrix"><thead><tr><th>event</th><th>kind</th><th>path</th><th>detail</th></tr></thead><tbody>' + drift + "</tbody></table></div>" : '<div class="empty" style="padding:18px">No schema drift.</div>') +
          "</div>";
        toast("Diff ready", "ok");
      } catch (e) {
        toast("Diff failed: " + e.message, "err");
        $("#diff-result").innerHTML = '<div class="empty">Diff did not run — see toast.</div>';
      } finally {
        btn.disabled = false;
      }
    });
  }

  // ── golden tab (v0.2.0) ───────────────────────────────────────────────────
  function goldenTraceOptions(traces, selected) {
    if (!traces || !traces.length) return '<option value="">(no traces yet — record one first)</option>';
    return (
      '<option value="">— pick a trace —</option>' +
      traces
        .map(
          (t) =>
            '<option value="' + esc(t.name) + '"' + (t.name === selected ? " selected" : "") + ">" +
            esc(t.name) + " (" + t.frameCount + " frames)</option>",
        )
        .join("")
    );
  }

  function renderGoldenStatus() {
    const host = $("#golden-status");
    if (!host) return;
    const g = state.golden && state.golden.golden;
    if (!g) {
      host.innerHTML =
        '<h2 class="card-title">Golden status</h2><div class="empty" style="padding:22px">(no golden promoted yet)</div>' +
        '<div class="subtle" style="margin-top:10px">Promote a recorded trace below — its inferred contract becomes the baseline.</div>';
      return;
    }
    const eventCount = g.contract && g.contract.events ? Object.keys(g.contract.events).length : 0;
    host.innerHTML =
      '<h2 class="card-title">Golden status</h2>' +
      '<div class="finding-head"><span class="kind-badge">baseline</span><span class="finding-title">' + esc(g.traceName) + "</span>" +
      (g.demo ? '<span class="chip pass">demo/scripted</span>' : "") +
      "</div>" +
      '<div class="subtle" style="margin-top:8px">promoted ' + esc(g.promotedAt) + "</div>" +
      '<div class="subtle">hash ' + esc(String(g.hash || "").slice(0, 12)) + " · " + eventCount + " event(s): " +
      esc(Object.keys((g.contract && g.contract.events) || {}).join(", ") || "(none)") + "</div>" +
      contractHtml(g.contract || { events: {}, raw: { count: 0, schema: { type: "unknown" } } });
  }

  function renderGolden() {
    const g = state.golden || {};
    const traces = g.traces || [];
    panes.golden.innerHTML =
      '<div class="toolbar"><div><h2 class="h-title">Golden baseline</h2><div class="subtle">promote one trace\u2019s contract to the golden spec — then check any live target against it</div></div>' +
      '<button class="btn ghost" id="golden-refresh" type="button">↻ Refresh</button></div>' +
      '<div class="stats">' +
      '<div class="card stat total" id="golden-status"></div>' +
      '<div class="card"><h2 class="card-title">Promote</h2><div class="target-row">' +
      '<select id="golden-trace" class="target-select" style="flex:1 1 220px" aria-label="Trace to promote">' + goldenTraceOptions(traces, state.selectedTrace) + "</select>" +
      '<button class="btn" id="btn-golden-promote" type="button">★ Promote to golden</button>' +
      "</div>" +
      '<div class="subtle" style="margin-top:8px">Overwrites data/golden.json — the promoted contract is the one new persisted artifact.</div>' +
      "</div>" +
      '<div class="card"><h2 class="card-title">Check against golden</h2><div class="target-row">' +
      '<select id="golden-mode" class="target-select" aria-label="Check mode"><option value="demo">Demo</option><option value="url">ws:// URL</option></select>' +
      '<input id="golden-url" class="target-input" style="flex:1 1 180px" type="text" placeholder="ws://host:port (mode: ws:// URL)" aria-label="Golden check target URL" />' +
      '<input id="golden-seconds" class="target-input" style="flex:0 0 90px" type="text" value="5" aria-label="Golden check seconds" />' +
      '<button class="btn" id="btn-golden-check" type="button">✓ Run golden check</button>' +
      "</div></div>" +
      "</div>" +
      '<div id="golden-check-result"><div class="empty">Run a golden check: a FRESH session (never persisted as a trace) is compared to the baseline — missing events (G001), unexpected events (G002), schema drift (G003).</div></div>' +
      '<div class="card" style="margin-top:14px"><h2 class="card-title">Replay script</h2><div class="target-row">' +
      '<select id="replay-trace" class="target-select" style="flex:1 1 220px" aria-label="Trace to replay">' + goldenTraceOptions(traces, state.selectedTrace) + "</select>" +
      '<button class="btn ghost" id="btn-replay-show" type="button">⇊ Show replay script</button>' +
      "</div>" +
      '<div id="replay-result" style="margin-top:10px"></div></div>';

    $("#golden-refresh").addEventListener("click", async () => {
      panes.golden.innerHTML = skeletons(3, true);
      state.golden = await api("/api/golden");
      renderGolden();
    });

    $("#btn-golden-promote").addEventListener("click", async () => {
      const trace = $("#golden-trace").value;
      if (!trace) return toast("Pick a trace to promote first", "err");
      const btn = $("#btn-golden-promote");
      btn.disabled = true;
      try {
        const res = await post("/api/golden/promote", { trace });
        state.golden.golden = res.golden;
        state.selectedTrace = trace;
        renderGoldenStatus();
        toast("Golden promoted ← " + trace, "ok");
      } catch (e) {
        toast("Promote failed: " + e.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    $("#btn-golden-check").addEventListener("click", async () => {
      const mode = $("#golden-mode").value;
      const url = $("#golden-url").value.trim();
      const secondsRaw = $("#golden-seconds").value.trim();
      const seconds = secondsRaw === "" ? undefined : Number(secondsRaw);
      if (seconds !== undefined && (!Number.isInteger(seconds) || seconds < 1 || seconds > 30)) {
        return toast("Seconds must be an integer between 1 and 30", "err");
      }
      const target = mode === "demo" ? { demo: true } : url ? { url } : null;
      if (!target) return toast("Enter a ws:// URL (or switch mode to Demo)", "err");
      const btn = $("#btn-golden-check");
      btn.disabled = true;
      $("#golden-check-result").innerHTML = skeletons(2, true);
      try {
        const res = await post("/api/golden/check", { ...target, seconds });
        $("#golden-check-result").innerHTML = goldenCheckHtml(res);
        toast("Golden check: " + res.verdict, res.verdict === "match" ? "ok" : res.verdict === "drift" ? "err" : "");
      } catch (e) {
        toast("Golden check failed: " + e.message, "err");
        $("#golden-check-result").innerHTML = '<div class="empty">Golden check did not run — see toast.</div>';
      } finally {
        btn.disabled = false;
      }
    });

    $("#btn-replay-show").addEventListener("click", async () => {
      const trace = $("#replay-trace").value;
      if (!trace) return toast("Pick a trace to replay first", "err");
      const btn = $("#btn-replay-show");
      btn.disabled = true;
      try {
        const res = await api("/api/replay/" + encodeURIComponent(trace));
        $("#replay-result").innerHTML =
          '<div class="subtle" style="margin-bottom:8px">' + esc(res.filename) + " — run it with: node " + esc(res.filename) + ' (needs your own <code>ws</code> install)</div>' +
          '<pre class="code" id="replay-script" style="max-height:420px">' + esc(res.script) + "</pre>" +
          '<button class="btn ghost" id="btn-replay-copy" type="button" style="margin-top:10px">⧉ Copy</button>';
        $("#btn-replay-copy").addEventListener("click", () => copyText($("#replay-script").textContent, $("#btn-replay-copy")));
      } catch (e) {
        toast("Replay failed: " + e.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    renderGoldenStatus();
  }

  function goldenCheckHtml(res) {
    const banner =
      res.verdict === "match"
        ? '<div class="verdict ok">✓ match — fresh session honors the golden baseline (' + res.frames + " frames · " + esc(res.target.mode) + " → " + esc(res.target.url) + ")</div>"
        : res.verdict === "drift"
          ? '<div class="verdict bad">✗ drift — ' + (res.eventsRemoved || []).length + " missing · " + (res.eventsAdded || []).length + " added · " + (res.drift || []).length + " schema drift · vs " + esc(res.golden && res.golden.traceName || "golden") + "</div>"
          : '<div class="verdict warn">⚠ no-golden — nothing promoted yet; promote a trace first, then re-check</div>';
    if (res.verdict === "no-golden") return banner;
    const drift = (res.drift || [])
      .map((d) => "<tr><td class=\"mono\">" + esc(d.event) + '</td><td><span class="kind-badge">' + esc(d.kind) + '</span></td><td class="mono">' + esc(d.path) + '</td><td class="dim">' + esc(d.detail) + "</td></tr>")
      .join("");
    const lists =
      '<div class="finding-head" style="margin-bottom:6px"><span class="kind-badge">added</span><span class="subtle">' + esc((res.eventsAdded || []).join(", ") || "—") + "</span></div>" +
      '<div class="finding-head" style="margin-bottom:10px"><span class="kind-badge out">removed</span><span class="subtle">' + esc((res.eventsRemoved || []).join(", ") || "—") + "</span></div>";
    return (
      '<div class="card"><h2 class="card-title">Golden check — ' + esc(res.target.mode) + " → " + esc(res.target.url) + '</h2><div class="subtle" style="margin-bottom:10px">golden hash ' +
      esc(res.golden && res.golden.hash ? String(res.golden.hash).slice(0, 12) : "?") + " · fresh session " + res.frames + ' frames</div>' +
      banner + lists +
      (drift
        ? '<h3 class="card-title">Schema drift</h3><div class="scroll-x"><table class="matrix"><thead><tr><th>event</th><th>kind</th><th>path</th><th>detail</th></tr></thead><tbody>' + drift + "</tbody></table></div>"
        : '<div class="empty" style="padding:18px">No schema drift.</div>') +
      findingsHtml(res.findings, "Golden findings") +
      "</div>"
    );
  }

  function copyText(text, btn) {
    const done = () => {
      if (!btn) return;
      const old = btn.textContent;
      btn.textContent = "✓ Copied";
      setTimeout(() => {
        btn.textContent = old;
      }, 1600);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => copyFallback(text, done));
    } else {
      copyFallback(text, done);
    }
  }

  function copyFallback(text, done) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      done();
    } catch (e) {
      toast("Copy failed — select the script manually", "err");
    }
    ta.remove();
  }

  // ── history tab ───────────────────────────────────────────────────────────
  function renderHistory() {
    const entries = state.history || [];
    panes.history.innerHTML =
      '<div class="toolbar"><div><h2 class="h-title">Verdict history</h2><div class="subtle">the last ' + entries.length + " engine ops through this server — click to inspect</div></div>" +
      '<button class="btn ghost" id="his-refresh" type="button">↻ Refresh</button></div>' +
      '<div class="card"><div class="history-list">' +
      (entries.length
        ? entries
            .map(
              (e) =>
                '<button class="history-item" data-id="' + e.id + '" type="button"><span class="history-target">' +
                '<span class="kind-badge">' + esc(e.kind) + "</span> " + esc(e.target) + "</span>" +
                '<span class="history-meta">' + esc(e.at) + " · " + esc(e.summary) + "</span></button>",
            )
            .join("")
        : '<div class="empty">No engine ops yet.</div>') +
      "</div></div>" +
      '<div id="history-detail" style="margin-top:14px"></div>';

    $("#his-refresh").addEventListener("click", async () => {
      panes.history.innerHTML = skeletons(3);
      const h = await api("/api/history");
      state.history = h.entries || [];
      renderHistory();
    });
    panes.history.querySelectorAll(".history-item").forEach((item) => {
      item.addEventListener("click", () => {
        const entry = entries.find((e) => String(e.id) === item.dataset.id);
        if (!entry) return;
        const v = entry.verdict || {};
        $("#history-detail").innerHTML =
          '<div class="card"><h2 class="card-title">' + esc(v.kind) + " — " + esc(v.at) + '</h2><div class="subtle" style="margin-bottom:10px">' + esc(v.target) + " · " + esc(v.summary) + "</div>" +
          (v.result ? '<pre class="code" style="max-height:420px">' + esc(JSON.stringify(v.result, null, 2)) + "</pre>" : "") +
          "</div>";
      });
    });
  }

  // ── boot ──────────────────────────────────────────────────────────────────
  api("/api/health")
    .then((h) => {
      setVersion(h.version);
      state.loaded.dashboard = true;
      return refreshTraces();
    })
    .then(() => renderDashboard())
    .catch(() => showError(true));
})();
