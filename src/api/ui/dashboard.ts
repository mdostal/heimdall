// Live lane-status dashboard — the standalone-mode UI requirement
// (has_ui: true, .pHive/project-profile.yaml). Self-contained HTML/CSS/JS:
// no build step, no framework, no new npm dependency, no external network
// calls — a consumer of Heimdall's own HTTP surface only.
//
// hdl-lane-status-ui: read-only live status (GET /lanes, re-fetched on each
// lane.status_changed event from GET /events — PANT-827; 5s poll only as an
// SSE fallback).
// hdl-lane-override: per-lane enable/disable/auto controls, routed through
//   the same ControlAdapter.reconcile() decision automatic sensing uses
//   (POST /lanes/:laneId/override) — never a separate mechanism.
// hdl-lane-management: add a lane (POST /lanes, persists in the state DB,
//   restart required — see src/core/state-store.ts), a token-configured
//   indicator (credential_configured, never the secret itself), and manual
//   reset_at editing ("change the times" — POST /lanes/:laneId/reset-at,
//   feeds the already-shipped reset_at-aware scheduler from
//   hdl-reason-aware-recovery). See
//   docs/decisions/DEC-hdl-reason-aware-recovery.md item 3 and
//   .pHive/epics/hdl-lane-management/docs/design-discussion.md.

const KNOWN_THEMES = ["mission-control", "harbor-watch", "terminal"];

export function renderDashboardHtml(activeTheme: string = "mission-control", agentOnboardingDismissed: boolean = false): string {
  // hdl-unified-dashboard: data-theme is set server-side on the initial
  // response (not left to client JS alone) so the correct theme paints on
  // first render -- no flash of the default theme before JS runs. Mission
  // Control needs no attribute at all (the CSS's bare :root already IS
  // Mission Control), matching how the CSS itself is structured. Defends
  // against an unrecognized value the same way this codebase's other
  // narrow validators do (isCostPreference, isErrorCode, ...) rather than
  // trusting the caller alone -- falls back to the default instead of
  // interpolating an arbitrary string into the HTML attribute.
  const safeTheme = KNOWN_THEMES.includes(activeTheme) ? activeTheme : "mission-control";
  const themeAttr = safeTheme !== "mission-control" ? ` data-theme="${safeTheme}"` : "";
  // hdl-ao-07: the dismiss state is rendered server-side (same reasoning as
  // safeTheme/themeAttr just above) so a reload after dismissing lands on
  // the collapsed state immediately -- no flash of the expanded panel
  // before client JS runs, and no dependency on localStorage.
  const onboardingDismissed = agentOnboardingDismissed === true;
  const onboardingCollapsedDisplay = onboardingDismissed ? "flex" : "none";
  const onboardingExpandedDisplay = onboardingDismissed ? "none" : "block";
  return `<!doctype html>
<html lang="en"${themeAttr}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Heimdall — Lane Status</title>
<style>
  /* ============================================================
     THEME TOKENS — hdl-desktop-app-theming. Three named, hand-picked
     product themes an operator explicitly chooses (via the Settings
     panel), NOT a light/dark auto-detection system — each theme is one
     deliberate, complete palette. Ported from the three independently
     designed dashboard mockups reviewed during the UI redesign pass;
     operator's synthesis (2026-08-18): Mission Control's radar+dots lane
     view and Terminal's tree-style model catalog become the permanent,
     universal widgets across every theme (not exclusive to their origin
     theme) — only the surrounding palette/typography swaps per theme.
     Mission Control is the default (bare :root, no [data-theme] needed).
  ============================================================ */
  :root {
    color-scheme: dark;
    --hd-bg: #0a0d13;
    --hd-surface: #111826;
    --hd-surface-2: #161f30;
    --hd-border: #212c40;
    --hd-border-strong: #2e3c56;
    --hd-text: #e8edf5;
    --hd-text-muted: #93a1b8;
    --hd-text-faint: #57647c;
    --hd-accent: #6f7bf7;
    --hd-accent-strong: #8891fa;
    --hd-accent-soft: rgba(111, 123, 247, 0.14);
    --hd-font-ui: -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif;
    --hd-font-mono: ui-monospace, "SF Mono", "Cascadia Mono", "Roboto Mono", "JetBrains Mono", Menlo, Consolas, monospace;
    --hd-font-display: var(--hd-font-mono);
    --hd-status-up: #34d399;
    --hd-status-up-bg: rgba(52, 211, 153, 0.14);
    --hd-status-degraded: #f0b13e;
    --hd-status-degraded-bg: rgba(240, 177, 62, 0.14);
    --hd-status-credit: #ec5fa8;
    --hd-status-credit-bg: rgba(236, 95, 168, 0.14);
    --hd-status-down: #ff5c5c;
    --hd-status-down-bg: rgba(255, 92, 92, 0.14);
    --hd-status-off: #8b98ad;
    --hd-status-off-bg: rgba(139, 152, 173, 0.14);
    --hd-radius: 4px;
    --hd-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
  }
  :root[data-theme="harbor-watch"] {
    color-scheme: light;
    --hd-bg: #F5F7F6;
    --hd-surface: #FFFFFF;
    --hd-surface-2: #EEF2F1;
    --hd-border: #DCE4E2;
    --hd-border-strong: #C3CFCC;
    --hd-text: #101E22;
    --hd-text-muted: #56676A;
    --hd-text-faint: #90A0A1;
    --hd-accent: #146B67;
    --hd-accent-strong: #0E4F4C;
    --hd-accent-soft: #E4F1EE;
    --hd-font-ui: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    --hd-font-mono: ui-monospace, "SF Mono", "Cascadia Mono", "Roboto Mono", Menlo, Consolas, monospace;
    --hd-font-display: Georgia, "Iowan Old Style", "Palatino Linotype", "Book Antiqua", serif;
    --hd-status-up: #2E7D4F;
    --hd-status-up-bg: #E4F3E9;
    --hd-status-degraded: #A5710E;
    --hd-status-degraded-bg: #FBF1DE;
    --hd-status-credit: #8A2E3E;
    --hd-status-credit-bg: #F8E8EA;
    --hd-status-down: #56676A;
    --hd-status-down-bg: #E9EDEC;
    --hd-status-off: #56676A;
    --hd-status-off-bg: #E9EDEC;
    --hd-radius: 6px;
    --hd-shadow: 0 1px 2px rgba(16, 30, 34, 0.04), 0 6px 20px -12px rgba(16, 30, 34, 0.10);
  }
  :root[data-theme="terminal"] {
    color-scheme: dark;
    --hd-bg: #12151A;
    --hd-surface: #181C22;
    --hd-surface-2: #1F242B;
    --hd-border: #2B313A;
    --hd-border-strong: #262C34;
    --hd-text: #E7E4DC;
    --hd-text-muted: #9198A3;
    --hd-text-faint: #656C78;
    --hd-accent: #6FBDB5;
    --hd-accent-strong: #8FD4CC;
    --hd-accent-soft: rgba(111, 189, 181, 0.12);
    --hd-font-ui: ui-monospace, "JetBrains Mono", "Berkeley Mono", "Cascadia Code", "SF Mono", "IBM Plex Mono", Menlo, Consolas, "Liberation Mono", monospace;
    --hd-font-mono: var(--hd-font-ui);
    --hd-font-display: var(--hd-font-ui);
    --hd-status-up: #5FB88B;
    --hd-status-up-bg: rgba(95, 184, 139, 0.14);
    --hd-status-degraded: #E0A63D;
    --hd-status-degraded-bg: rgba(224, 166, 61, 0.14);
    --hd-status-credit: #D9678C;
    --hd-status-credit-bg: rgba(217, 103, 140, 0.14);
    --hd-status-down: #D65F5F;
    --hd-status-down-bg: rgba(214, 95, 95, 0.14);
    --hd-status-off: #8D93A0;
    --hd-status-off-bg: rgba(141, 147, 160, 0.14);
    --hd-radius: 2px;
    --hd-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
  }
  body {
    font-family: var(--hd-font-ui);
    background: var(--hd-bg);
    color: var(--hd-text);
    margin: 2rem;
    max-width: 1180px;
  }
  /* hdl-unified-dashboard: found via live verification, not assumed --
     the lanes table (10 columns) can exceed the viewport at real browser
     widths. Scrolls within its own box, matching the artifact-design
     skill's own "wide content gets overflow-x:auto on its own container"
     rule -- the page body itself must never scroll sideways. */
  #root { overflow-x: auto; }
  h1 { font-family: var(--hd-font-display); font-size: 1.25rem; margin-bottom: 0.25rem; }
  h2 { font-family: var(--hd-font-display); font-size: 1rem; margin: 0 0 0.75rem; }
  a { color: var(--hd-accent); }
  .subtitle { color: var(--hd-text-muted); font-size: 0.85rem; margin-bottom: 1.5rem; }
  table { border-collapse: collapse; width: 100%; }
  th, td {
    text-align: left;
    padding: 0.5rem 0.75rem;
    border-bottom: 1px solid var(--hd-border);
    font-size: 0.9rem;
    vertical-align: middle;
  }
  th { font-weight: 600; color: var(--hd-text-muted); }
  .badge {
    display: inline-block;
    padding: 0.15rem 0.55rem;
    border-radius: 999px;
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--hd-bg);
  }
  .badge-up { background: var(--hd-status-up); }
  .badge-degraded { background: var(--hd-status-degraded); }
  .badge-down { background: var(--hd-status-down); }
  .badge-out_of_credit { background: var(--hd-status-credit); }
  .badge-no-signal { background: var(--hd-status-off); }
  .override-badge {
    display: inline-block;
    margin-left: 0.4rem;
    padding: 0.1rem 0.5rem;
    border-radius: 999px;
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--hd-bg);
    background: var(--hd-status-off);
  }
  .chip {
    display: inline-block;
    padding: 0.1rem 0.5rem;
    border-radius: 999px;
    font-size: 0.75rem;
    font-weight: 600;
    border: 1px solid var(--hd-border-strong);
  }
  .chip-missing { color: var(--hd-status-down); border-color: var(--hd-status-down); }
  .error-code-chip {
    display: inline-block;
    padding: 0.05rem 0.4rem;
    border-radius: var(--hd-radius);
    font-size: 0.7rem;
    font-family: var(--hd-font-mono);
    background: var(--hd-surface-2);
    color: var(--hd-text-muted);
  }
  .empty-state { color: var(--hd-text-muted); padding: 2rem 0; }
  .reason { color: var(--hd-text-muted); font-size: 0.85rem; }
  .limits { margin-top: 0.35rem; display: flex; flex-direction: column; gap: 0.2rem; }
  .limit-row { font-size: 0.8rem; color: var(--hd-text-muted); }
  .alerts-panel { border-color: var(--hd-status-down); }
  .alert-item { margin: 0.4rem 0; }
  .alert-choices { margin: 0.2rem 0 0 1rem; }
  .swap-row { font-family: monospace; margin: 0.15rem 0; }
  .limit-chip { display: inline-block; padding: 0 0.35rem; border-radius: 4px; border: 1px solid currentColor; margin-right: 0.3rem; font-family: monospace; }
  .limit-exhausted .limit-chip { color: var(--hd-status-credit); }
  .limit-available .limit-chip { color: var(--hd-status-up); }
  .limit-unknown .limit-chip { color: var(--hd-text-muted); }
  .lane-models { margin-top: 0.35rem; display: flex; flex-direction: column; gap: 0.2rem; }
  .lane-model-row { font-size: 0.8rem; color: var(--hd-text-muted); }
  .lane-model-row button { font-size: 0.7rem; padding: 0 0.35rem; margin-left: 0.2rem; }
  .lane-model-row button.active { font-weight: 600; }
  .lane-model-usable .limit-chip { color: var(--hd-status-up); }
  .lane-model-off .limit-chip, .lane-model-unavailable .limit-chip { color: var(--hd-status-credit); }
  .gateway-header td {
    background: var(--hd-surface-2);
    font-size: 0.75rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    color: var(--hd-text-muted);
    padding-top: 0.75rem;
  }
  .override-controls button, .reset-at-controls button {
    font-size: 0.75rem;
    padding: 0.2rem 0.5rem;
    margin-right: 0.25rem;
    border: 1px solid var(--hd-border-strong);
    border-radius: var(--hd-radius);
    background: transparent;
    color: var(--hd-text);
    cursor: pointer;
    font-family: inherit;
  }
  .override-controls button.active {
    border-color: var(--hd-accent);
    color: var(--hd-accent-strong);
    font-weight: 600;
  }
  .override-reason-input {
    display: block;
    font-size: 0.75rem;
    padding: 0.15rem 0.35rem;
    margin-top: 0.3rem;
    width: 12rem;
    max-width: 100%;
    border: 1px solid var(--hd-border-strong);
    border-radius: var(--hd-radius);
    background: var(--hd-surface);
    color: inherit;
    font-family: inherit;
  }
  .reset-at-controls {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    margin-top: 0.35rem;
  }
  .reset-at-controls input[type="datetime-local"] {
    font-size: 0.78rem;
    padding: 0.1rem 0.3rem;
    background: var(--hd-surface);
    color: var(--hd-text);
    border: 1px solid var(--hd-border-strong);
    border-radius: var(--hd-radius);
  }
  /* hdl-bp-06: per-lane headroom/cost-tier controls reuse the reset-at
     control's exact visual pattern (same wrapper class, same button rule
     already scoped to .reset-at-controls button above) -- only the input
     type differs. */
  .reset-at-controls input[type="number"] {
    font-size: 0.78rem;
    padding: 0.1rem 0.3rem;
    width: 4.5rem;
    background: var(--hd-surface);
    color: var(--hd-text);
    border: 1px solid var(--hd-border-strong);
    border-radius: var(--hd-radius);
  }
  /* PANT-2107: inferred / manual headroom detail line under the effective value. */
  .headroom-detail {
    font-size: 0.72rem;
    color: var(--hd-text-muted, var(--hd-text));
    opacity: 0.8;
  }
  .reset-at-controls select {
    font-size: 0.78rem;
    padding: 0.1rem 0.3rem;
    max-width: 8rem;
    background: var(--hd-surface);
    color: var(--hd-text);
    border: 1px solid var(--hd-border-strong);
    border-radius: var(--hd-radius);
  }
  .panel {
    background: var(--hd-surface);
    border: 1px solid var(--hd-border);
    border-radius: calc(var(--hd-radius) * 2);
    box-shadow: var(--hd-shadow);
    padding: 1rem 1.25rem;
    margin-bottom: 1.75rem;
    max-width: 640px;
  }
  .panel .row {
    display: flex;
    gap: 0.5rem;
    margin-bottom: 0.5rem;
    flex-wrap: wrap;
  }
  .panel input, .panel select {
    flex: 1 1 140px;
    padding: 0.4rem 0.5rem;
    font-size: 0.85rem;
    font-family: inherit;
    border: 1px solid var(--hd-border-strong);
    border-radius: var(--hd-radius);
    background: var(--hd-bg);
    color: var(--hd-text);
  }
  .panel select {
    flex: 0 1 220px;
  }
  .panel button[type="submit"], .panel button[type="button"] {
    padding: 0.4rem 1rem;
    font-size: 0.85rem;
    font-family: inherit;
    border: 1px solid var(--hd-accent);
    border-radius: var(--hd-radius);
    background: transparent;
    color: var(--hd-accent-strong);
    cursor: pointer;
    flex: 0 0 auto;
  }
  .strategy-status { font-size: 0.85rem; color: var(--hd-text-muted); margin-bottom: 0.6rem; }
  .model-created-at { color: var(--hd-text-muted); font-size: 0.78rem; margin-left: 0.4rem; }
  .banner {
    margin-top: 0.75rem;
    padding: 0.6rem 0.8rem;
    border-radius: var(--hd-radius);
    font-size: 0.85rem;
  }
  .banner-ok { background: var(--hd-status-up-bg); border: 1px solid var(--hd-status-up); }
  .banner-error { background: var(--hd-status-down-bg); border: 1px solid var(--hd-status-down); }
  .banner code {
    font-family: var(--hd-font-mono);
    background: var(--hd-surface-2);
    padding: 0.05em 0.4em;
    border-radius: 3px;
  }

  /* ---------- Fleet Scope: radar + status dots (Mission Control-origin, now universal) ---------- */
  .scope-wrap { display: flex; justify-content: center; margin: 0.5rem 0; }
  .scope-svg .ring, .scope-svg .axis { stroke: var(--hd-border); }
  .scope-svg .center-dot { fill: var(--hd-text-faint); }
  .scope-legend {
    display: flex;
    flex-wrap: wrap;
    gap: 0.9rem;
    font-size: 0.78rem;
    color: var(--hd-text-muted);
    justify-content: center;
  }
  .scope-legend .legend-dot {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    margin-right: 0.3rem;
    vertical-align: middle;
  }

  /* ---------- Model catalog tree (Terminal-origin, now universal) ---------- */
  .catalog-tree { display: flex; flex-direction: column; gap: 1rem; }
  .catalog-tree .provider-name {
    font-family: var(--hd-font-mono);
    font-size: 0.8125rem;
    font-weight: 700;
    color: var(--hd-text);
    margin-bottom: 0.3rem;
  }
  .catalog-tree ul { list-style: none; padding: 0; margin: 0; }
  .catalog-tree li {
    display: flex;
    align-items: baseline;
    gap: 0.4rem;
    font-size: 0.8125rem;
    padding: 0.2rem 0;
  }
  .catalog-tree .tree-glyph { font-family: var(--hd-font-mono); color: var(--hd-text-faint); flex: none; }
  .catalog-tree .model-name { color: var(--hd-text); cursor: pointer; }
  .catalog-tree .model-name.disabled { color: var(--hd-text-faint); text-decoration: line-through; text-decoration-color: var(--hd-border-strong); }
  .catalog-tree .model-flag { font-size: 0.6875rem; margin-left: 0.35rem; }
  .catalog-tree .model-flag.on { color: var(--hd-status-up); }
  .catalog-tree .model-flag.off { color: var(--hd-text-faint); }
  .catalog-tree input[type="checkbox"] { margin: 0; }

  /* ---------- Settings ---------- */
  .theme-picker { display: flex; gap: 0.6rem; flex-wrap: wrap; }
  .theme-option {
    border: 1px solid var(--hd-border-strong);
    border-radius: var(--hd-radius);
    padding: 0.5rem 0.9rem;
    font-size: 0.85rem;
    cursor: pointer;
    background: transparent;
    color: var(--hd-text);
    font-family: inherit;
  }
  .theme-option.active { border-color: var(--hd-accent); color: var(--hd-accent-strong); font-weight: 600; }
  .icon-picker { display: flex; gap: 0.75rem; flex-wrap: wrap; margin-top: 0.5rem; }
  .icon-option {
    border: 1px solid var(--hd-border-strong);
    border-radius: var(--hd-radius);
    padding: 0.5rem 0.7rem;
    font-size: 0.8rem;
    cursor: pointer;
    background: transparent;
    color: var(--hd-text);
    font-family: inherit;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.3rem;
    width: 5.5rem;
  }
  .icon-option.active { border-color: var(--hd-accent); color: var(--hd-accent-strong); font-weight: 600; }
  .icon-option .icon-thumb {
    width: 32px;
    height: 32px;
    border-radius: calc(var(--hd-radius) * 1.5);
  }
  .settings-note { font-size: 0.78rem; color: var(--hd-text-faint); margin-top: 0.5rem; }

  /* ---------- Get started / agent onboarding (hdl-ao-07) ---------- */
  .agent-onboarding-collapsed {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
  }
  .agent-onboarding-cmd {
    display: block;
    font-family: var(--hd-font-mono);
    background: var(--hd-surface-2);
    color: var(--hd-text);
    padding: 0.6rem 0.75rem;
    border-radius: var(--hd-radius);
    font-size: 0.85rem;
    overflow-x: auto;
    white-space: pre;
    margin: 0.4rem 0 0.9rem;
  }
  .agent-onboarding-step-label { font-size: 0.85rem; color: var(--hd-text-muted); }
</style>
</head>
<body>
  <h1>Heimdall — Lane Status <a href="/docs" style="font-size:0.6em;font-weight:400;">Docs &rarr;</a></h1>
  <div class="subtitle">Live via <code>GET /events</code> (refetches <code>GET /lanes</code> on each status change) · manual overrides route through the same ControlAdapter Heimdall already uses for automatic sensing</div>

  <div class="panel" id="agent-onboarding-panel">
    <div class="agent-onboarding-collapsed" id="agent-onboarding-collapsed" style="display:${onboardingCollapsedDisplay};">
      <span class="agent-onboarding-step-label">Get started: connect a coding agent to this fleet.</span>
      <button type="button" id="agent-onboarding-show">Show</button>
    </div>
    <div id="agent-onboarding-expanded" style="display:${onboardingExpandedDisplay};">
      <h2>Get started — connect your agent</h2>
      <div class="strategy-status">Install the <code>heimdall</code> CLI and register it with Claude Code / Codex so your agent can call this fleet's routing and lane tools directly.</div>
      <div class="agent-onboarding-step-label">1. Install (detects your harness, registers the MCP server, installs usage skills):</div>
      <code class="agent-onboarding-cmd">curl -fsSL https://mdostal.github.io/heimdall/install.sh | bash</code>
      <div class="agent-onboarding-step-label">2. Already have the <code>heimdall</code> CLI? Just re-run onboarding directly:</div>
      <code class="agent-onboarding-cmd">heimdall agent init</code>
      <div class="settings-note">This installs 4 usage skills (heimdall-lanes, heimdall-routing, heimdall-models, heimdall-status) to <code>~/.claude/skills/</code> so your agent knows how to call <code>heimdall.lanes.list</code> and friends against this fleet's real, live state. Read-only? Run <code>heimdall agent status</code> instead — it reports without touching anything. See the <a href="/docs">docs</a> for more.</div>
      <div class="row" style="margin-top:0.75rem;">
        <button type="button" id="agent-onboarding-dismiss">Dismiss</button>
      </div>
    </div>
  </div>

  <div class="panel alerts-panel" id="alerts-panel" hidden>
    <h2>Operator alerts</h2>
    <div class="strategy-status">A premium model became unavailable. Each alert is raised once per limit and closes itself when the limit resets or is cleared.</div>
    <div id="alerts-root"></div>
  </div>

  <div class="panel">
    <h2>Fleet Scope</h2>
    <div class="strategy-status">Every lane plotted by severity — distance from center: outer ring = up, mid ring = degraded, inner ring = out of credit or down. A hollow ring means the lane is manually overridden.</div>
    <div class="scope-wrap" id="fleet-scope-root"></div>
    <div class="scope-legend">
      <span><i class="legend-dot" style="background:var(--hd-status-up)"></i>up</span>
      <span><i class="legend-dot" style="background:var(--hd-status-degraded)"></i>degraded</span>
      <span><i class="legend-dot" style="background:var(--hd-status-credit)"></i>out of credit</span>
      <span><i class="legend-dot" style="background:var(--hd-status-down)"></i>down</span>
      <span><i class="legend-dot" style="background:var(--hd-status-off)"></i>no signal</span>
      <span><i class="legend-dot" style="border:1.3px solid var(--hd-status-off);background:transparent"></i>overridden</span>
    </div>
  </div>

  <div class="panel">
    <h2>Last swaps</h2>
    <div class="strategy-status">The most recent model swaps and swap-backs, newest first. Levels and limits per model are shown in each lane row.</div>
    <div id="last-swaps-root"><div class="empty-state">Loading…</div></div>
  </div>

  <div class="panel">
    <h2>Worker fleet</h2>
    <div class="strategy-status">Every machine and its workers: lane, provider, running / allowed now / capacity, and the lane's reset time. Heimdall decides the level; the machine guard and the dispatcher apply it.</div>
    <div id="worker-fleet-root"><div class="empty-state">Loading…</div></div>
  </div>

  <div class="panel">
    <h2>Routing strategy</h2>
    <div id="routing-strategy-status">Loading…</div>
    <div class="row">
      <select id="routing-strategy-select"></select>
      <button type="button" id="routing-strategy-save">Save</button>
    </div>
    <div id="routing-strategy-banner"></div>
  </div>

  <div class="panel">
    <h2>Model catalog</h2>
    <div class="strategy-status">What's actually callable right now, per provider — <code>GET /available-route</code> substitutes the newest enabled model when a lane's declared one is disabled or gone.</div>
    <div class="row">
      <button type="button" id="model-catalog-refresh">Refresh from providers</button>
    </div>
    <div id="model-catalog-banner"></div>
    <div id="model-catalog-root">Loading…</div>
  </div>

  <div class="panel">
    <h2>Telemetry</h2>
    <div class="strategy-status">Heimdall's own local metrics — <code>GET /metrics</code> (Prometheus text format), never dependent on Argus or any other external collector.</div>
    <div id="telemetry-root">Loading…</div>
  </div>

  <div class="panel">
    <h2>Routing policy</h2>
    <div class="strategy-status">Read-only view of <code>config/routing-policy.yaml</code> — hand-edit the file to change it, this just makes the active weights/experiments visible without reading YAML.</div>
    <div id="routing-policy-root">Loading…</div>
  </div>

  <div class="panel">
    <h2>Add lane</h2>
    <form id="add-lane-form">
      <div class="row">
        <input type="text" name="lane_id" placeholder="lane id (e.g. gemini@ops)" required>
        <input type="text" name="provider" placeholder="provider (e.g. gemini)" required>
      </div>
      <div class="row">
        <input type="text" name="model" placeholder="model (e.g. gemini-4-neon)" required>
        <input type="password" name="token" placeholder="token" required>
        <button type="submit">Add lane</button>
      </div>
    </form>
    <div id="add-lane-banner"></div>
  </div>

  <div class="panel">
    <h2>Settings</h2>
    <div class="strategy-status">Theme</div>
    <div class="theme-picker" id="theme-picker"></div>
    <div class="strategy-status" style="margin-top:1rem;">Desktop app icon</div>
    <div class="icon-picker" id="icon-picker"></div>
    <div class="settings-note" id="icon-settings-note"></div>

    <div class="strategy-status" style="margin-top:1rem;">Probe backoff</div>
    <div class="settings-note">
      How fast Heimdall backs off on re-probing a lane that keeps failing, versus how quickly it notices a self-healed lane again. <strong>Conservative</strong> keeps today's flat retry interval — the existing ~10-second-class responsiveness for self-healing errors. <strong>Balanced</strong> and <strong>Aggressive</strong> trade some of that responsiveness for far fewer wasted probes against a lane that's genuinely staying down.
    </div>
    <div class="theme-picker" id="backoff-preset-picker" style="margin-top:0.5rem;"></div>
    <div id="backoff-preset-descriptions" style="margin-top:0.4rem;"></div>
    <div class="row" style="margin-top:0.6rem;">
      <button type="button" id="backoff-advanced-toggle">Show advanced</button>
    </div>
    <div id="backoff-advanced-panel" style="display:none; margin-top:0.5rem;">
      <div class="settings-note">Raw parameter values behind Balanced/Aggressive above — editing these changes what those presets actually do.</div>
      <div class="row" style="margin-top:0.5rem;">
        <span class="strategy-status">Progressive level cap (ticks until the delay holds flat)</span>
      </div>
      <div class="row">
        <input type="number" min="1" step="1" id="backoff-level-cap-input">
        <button type="button" id="backoff-level-cap-save">Save</button>
      </div>
      <div class="row">
        <span class="strategy-status">Exponential multiplier (delay growth per tick)</span>
      </div>
      <div class="row">
        <input type="number" min="1.01" step="0.1" id="backoff-multiplier-input">
        <button type="button" id="backoff-multiplier-save">Save</button>
      </div>
      <div class="row">
        <span class="strategy-status">Exponential ceiling, ms (hard cap on the delay)</span>
      </div>
      <div class="row">
        <input type="number" min="1" step="1000" id="backoff-ceiling-input">
        <button type="button" id="backoff-ceiling-save">Save</button>
      </div>
      <div id="backoff-advanced-banner"></div>
    </div>

    <div class="strategy-status" style="margin-top:1rem;">Per-provider override</div>
    <div class="settings-note">Replace the global choice above for one provider's lanes only. Clear the override to fall back to whatever's globally active.</div>
    <div id="backoff-provider-root" style="margin-top:0.4rem;">Loading…</div>
  </div>

  <div id="root">Loading…</div>

<script>
// PANT-2108: every Heimdall write needs the Pantheon operator token. This
// wraps fetch so the dashboard's POST/PATCH/PUT/DELETE calls carry it in the
// X-Pantheon-Operator-Token header. The token lives in this browser's
// localStorage; when a write comes back 401 the operator is asked for it once,
// it is stored, and the write is retried. A second 401 forgets the stored
// token. Reads are untouched.
(function () {
  var KEY = "heimdall.operatorToken";
  var w = window;
  var original = w.fetch;
  if (typeof original !== "function" || original.heimdallOperatorToken) return;

  function readToken() {
    try { return w.localStorage.getItem(KEY) || ""; } catch (e) { return ""; }
  }
  function saveToken(value) {
    try {
      if (value) w.localStorage.setItem(KEY, value);
      else w.localStorage.removeItem(KEY);
    } catch (e) {}
  }
  function isWrite(init) {
    var method = String((init && init.method) || "GET").toUpperCase();
    return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
  }
  function withToken(init, token) {
    var next = {};
    var key;
    for (key in init) next[key] = init[key];
    var headers = {};
    var given = init.headers || {};
    for (key in given) headers[key] = given[key];
    headers["x-pantheon-operator-token"] = token;
    next.headers = headers;
    return next;
  }
  function ask() {
    var value = w.prompt("Heimdall needs the Pantheon operator token to make changes. Paste it here (it is kept in this browser only):", "");
    return value ? String(value).trim() : "";
  }

  var wrapped = function (input, init) {
    if (!isWrite(init)) return original.apply(w, arguments);
    var token = readToken();
    var first = token ? withToken(init, token) : init;
    return original.call(w, input, first).then(function (response) {
      if (response.status !== 401) return response;
      var fresh = ask();
      if (!fresh) return response;
      return original.call(w, input, withToken(init, fresh)).then(function (retry) {
        saveToken(retry.status === 401 ? "" : fresh);
        return retry;
      });
    });
  };
  wrapped.heimdallOperatorToken = true;
  w.fetch = wrapped;
})();
</script>
<script>
(function () {
  var BADGE_LABEL = {
    up: "up",
    degraded: "degraded",
    down: "down",
    out_of_credit: "out of credit"
  };

  function formatResetAt(resetAt) {
    if (!resetAt) return "";
    var d = new Date(resetAt);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleString();
  }

  // datetime-local inputs use LOCAL time with no offset (YYYY-MM-DDTHH:mm) —
  // converts an ISO/UTC timestamp into that shape using local getters.
  function toDatetimeLocalValue(isoString) {
    if (!isoString) return "";
    var d = new Date(isoString);
    if (isNaN(d.getTime())) return "";
    function pad(n) { return String(n).padStart(2, "0"); }
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
      "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function overrideBadge(manualOverride) {
    if (!manualOverride) return "";
    return "<span class=\\"override-badge\\">manual: " + escapeHtml(manualOverride) + "</span>";
  }

  function priorityBadge(priority) {
    if (priority === null || priority === undefined) return "";
    return "<span class=\\"override-badge\\">priority: " + escapeHtml(String(priority)) + "</span>";
  }

  function overrideControls(lane) {
    var current = lane.manual_override || "auto";
    var laneAttr = escapeHtml(lane.lane_id);
    function btn(state, label) {
      var activeClass = current === state ? " active" : "";
      return (
        "<button type=\\"button\\" class=\\"" + activeClass.trim() + "\\" data-lane=\\"" + laneAttr +
        "\\" data-state=\\"" + state + "\\">" + label + "</button>"
      );
    }
    // hdl-override-reason: the reason input always renders (not just while
    // overridden) so a reason can be typed BEFORE clicking Enable/Disable —
    // the click handler reads this input's live value at click time.
    // Backend already discards any reason when the resulting state is
    // "auto", so no client-side gating is needed here either.
    var reasonInput =
      "<input type=\\"text\\" class=\\"override-reason-input\\" placeholder=\\"reason (optional)\\" " +
      "data-lane=\\"" + laneAttr + "\\" value=\\"" + escapeHtml(lane.override_reason || "") + "\\">";
    var untilInput =
      "<label>Override until (optional) <input type=\\"datetime-local\\" class=\\"override-until-input\\" data-lane=\\"" + laneAttr + "\\"></label>";
    var untilDisplay = lane.override_until
      ? "<div class=\\"override-expiry\\">Reverts to Auto at " + escapeHtml(lane.override_until) + "</div>" : "";
    var reasonDisplay = lane.override_reason
      ? "<div class=\\"reason override-reason-note\\">\\u201c" + escapeHtml(lane.override_reason) + "\\u201d</div>"
      : "";
    return (
      "<span class=\\"override-controls\\">" +
      btn("enabled", "Enable") + btn("disabled", "Disable") + btn("auto", "Auto") +
      "</span>" + reasonInput + reasonDisplay + untilInput + untilDisplay
    );
  }

  function tokenChip(lane) {
    if (lane.credential_configured) return "<span class=\\"chip\\">configured</span>";
    if (lane.credential_state === "credential_unavailable") return "<span class=\\"chip chip-missing\\">credential source unreachable</span>";
    return "<span class=\\"chip chip-missing\\">token missing</span>";
  }

  function resetAtCell(lane) {
    var effective = lane.manual_reset_at || lane.reset_at;
    var display = formatResetAt(effective);
    var manualBadge = lane.manual_reset_at
      ? "<span class=\\"override-badge\\">manual</span>"
      : "";
    var laneAttr = escapeHtml(lane.lane_id);
    var inputValue = toDatetimeLocalValue(effective);
    var clearBtn = lane.manual_reset_at
      ? "<button type=\\"button\\" data-lane=\\"" + laneAttr + "\\" data-reset-clear=\\"1\\">Clear</button>"
      : "";
    return (
      "<div>" + escapeHtml(display) + manualBadge + "</div>" +
      "<div class=\\"reset-at-controls\\">" +
      "<input type=\\"datetime-local\\" data-lane=\\"" + laneAttr + "\\" value=\\"" + inputValue + "\\">" +
      "<button type=\\"button\\" data-lane=\\"" + laneAttr + "\\" data-reset-save=\\"1\\">Save</button>" +
      clearBtn +
      "</div>"
    );
  }

  // hdl-bp-06: per-lane headroom, live-editable -- same visual pattern as
  // resetAtCell above (a display line with a "manual" badge when set, plus
  // an inline input+Save, with a Clear button appearing only once a manual
  // value exists). Wired to POST /lanes/:laneId/headroom {headroom} from
  // hdl-bp-01 (null clears back to the env-var/registry default).
  // PANT-2107: the top line is the effective value scoring uses, badged with
  // its source (inferred / manual / default); the line under it shows the
  // inferred value (with the limit it came from) and the manual one, so the
  // operator sees both and which is in effect.
  function headroomNumber(value) {
    return escapeHtml(String(Math.round(Number(value))));
  }
  function headroomCell(lane) {
    var hasManual = lane.manual_headroom !== null && lane.manual_headroom !== undefined;
    var source = lane.headroom_source || (hasManual ? "manual" : "default");
    var sourceBadge = source === "default" ? "" : "<span class=\\"override-badge\\">" + escapeHtml(source) + "</span>";
    var laneAttr = escapeHtml(lane.lane_id);
    var effective = lane.effective_headroom !== undefined && lane.effective_headroom !== null
      ? headroomNumber(lane.effective_headroom)
      : (hasManual ? headroomNumber(lane.manual_headroom) : "auto");
    var from = lane.headroom_inferred_from;
    var inferredText = lane.inferred_headroom === null || lane.inferred_headroom === undefined || !from
      ? "none reported"
      : headroomNumber(lane.inferred_headroom) + " (" + escapeHtml(from.kind) + " " + escapeHtml(String(from.used_percent)) + "% used)";
    var detail = "<div class=\\"headroom-detail\\">inferred: " + inferredText +
      " &middot; manual: " + (hasManual ? headroomNumber(lane.manual_headroom) : "unset") + "</div>";
    var display = effective;
    var manualBadge = sourceBadge + detail;
    var inputValue = hasManual ? String(lane.manual_headroom) : "";
    var clearBtn = hasManual
      ? "<button type=\\"button\\" data-lane=\\"" + laneAttr + "\\" data-headroom-clear=\\"1\\">Clear</button>"
      : "";
    return (
      "<div>" + display + manualBadge + "</div>" +
      "<div class=\\"reset-at-controls\\">" +
      "<input type=\\"number\\" step=\\"any\\" min=\\"0\\" placeholder=\\"auto\\" data-headroom-input=\\"1\\" data-lane=\\"" + laneAttr + "\\" value=\\"" + inputValue + "\\">" +
      "<button type=\\"button\\" data-lane=\\"" + laneAttr + "\\" data-headroom-save=\\"1\\">Save</button>" +
      clearBtn +
      "</div>"
    );
  }

  // hdl-bp-06: per-lane cost tier, live-editable -- same pattern as
  // headroomCell above, a dropdown instead of a free-form number. Wired to
  // POST /lanes/:laneId/cost-tier {cost_tier} from hdl-bp-01 (the "auto"
  // option sends null, clearing back to the registry default).
  var COST_TIERS = ["low", "medium", "high"];

  function costTierCell(lane) {
    var current = lane.manual_cost_tier;
    var hasManual = current !== null && current !== undefined;
    var manualBadge = hasManual ? "<span class=\\"override-badge\\">manual</span>" : "";
    var laneAttr = escapeHtml(lane.lane_id);
    var options = "<option value=\\"\\">auto</option>" + COST_TIERS.map(function (tier) {
      var selected = current === tier ? " selected" : "";
      return "<option value=\\"" + tier + "\\"" + selected + ">" + tier + "</option>";
    }).join("");
    return (
      "<div>" + escapeHtml(current || "auto") + manualBadge + "</div>" +
      "<div class=\\"reset-at-controls\\">" +
      "<select data-cost-tier-select=\\"1\\" data-lane=\\"" + laneAttr + "\\">" + options + "</select>" +
      "<button type=\\"button\\" data-lane=\\"" + laneAttr + "\\" data-cost-tier-save=\\"1\\">Save</button>" +
      "</div>"
    );
  }

  // heimdall#142: each separate account limit (5-hour, weekly, per-model
  // weekly, credits, spend cap) with its state, percent and reset time. A
  // number the provider did not give reads "unknown", never an estimate.
  function limitsBlock(lane) {
    var limits = lane.limits || [];
    if (limits.length === 0) return "";
    var laneAttr = escapeHtml(lane.lane_id);
    return "<div class=\\"limits\\">" + limits.map(function (limit) {
      var percent = limit.used_percent === null || limit.used_percent === undefined
        ? "usage unknown"
        : escapeHtml(String(limit.used_percent)) + "% used";
      var reset = limit.resets_at ? "resets " + escapeHtml(formatResetAt(limit.resets_at)) : "reset time unknown";
      return "<div class=\\"limit-row limit-" + escapeHtml(limit.state) + "\\" title=\\"" + escapeHtml(limit.reason || "") + "\\">" +
        "<span class=\\"limit-chip\\">" + escapeHtml(limit.kind) + "</span>" +
        escapeHtml(limit.state) + " / " + percent + " / " + reset + " / " + escapeHtml(limit.source) +
        " <button type=\\"button\\" data-lane=\\"" + laneAttr + "\\" data-limit-kind=\\"" + escapeHtml(limit.kind) + "\\" data-limit-clear=\\"1\\">Clear</button>" +
        "</div>";
    }).join("") + "</div>";
  }

  // heimdall#142 slice 2: the models this lane serves, each with its
  // operator toggle (On / Off / Auto, optional expiry) and whether a limit
  // currently makes it unavailable.
  function laneModelsBlock(lane) {
    var models = lane.models || [];
    if (models.length === 0) return "";
    var laneAttr = escapeHtml(lane.lane_id);
    var untilInput = "<label>Model toggle until (optional) <input type=\\"datetime-local\\" class=\\"model-until-input\\" data-lane=\\"" + laneAttr + "\\"></label>";
    return "<div class=\\"lane-models\\">" + models.map(function (model) {
      var current = model.manual === "enabled" ? "on" : model.manual === "disabled" ? "off" : "auto";
      var stateClass = !model.enabled ? "lane-model-off" : !model.available ? "lane-model-unavailable" : "lane-model-usable";
      var availability = model.available
        ? "available"
        : "unavailable (" + escapeHtml(model.blocked_by.join(", ")) + ")" +
          (model.available_at ? " until " + escapeHtml(formatResetAt(model.available_at)) : ", reset time unknown");
      var expiry = model.override_until ? " / reverts to auto " + escapeHtml(formatResetAt(model.override_until)) : "";
      function btn(value, label) {
        return "<button type=\\"button\\" class=\\"" + (current === value ? "active" : "") + "\\" data-lane=\\"" + laneAttr +
          "\\" data-model-id=\\"" + escapeHtml(model.model_id) + "\\" data-model-toggle=\\"" + value + "\\">" + label + "</button>";
      }
      return "<div class=\\"lane-model-row " + stateClass + "\\" title=\\"" + escapeHtml(model.override_reason || "") + "\\">" +
        "<span class=\\"limit-chip\\">" + escapeHtml(model.model_id) + "</span>" +
        (model.tier ? escapeHtml(model.tier) + " / " : "") +
        (levelFor(lane.lane_id, model.model_id) ? "level " + escapeHtml(levelFor(lane.lane_id, model.model_id)) + " / " : "") +
        (model.enabled ? "on" : "off") + " / " + availability + expiry +
        btn("on", "On") + btn("off", "Off") + btn("auto", "Auto") +
        "</div>";
    }).join("") + untilInput + "</div>";
  }

  // heimdall#142 slice 5: max-usage mode for this account, with its expiry,
  // and the account's paid switches (credits / spend cap), shown read-only:
  // Heimdall never turns those on.
  function maxUsageBlock(lane) {
    var mu = lane.max_usage;
    if (!mu) return "";
    var laneAttr = escapeHtml(lane.lane_id);
    var state = mu.enabled
      ? "on until " + escapeHtml(formatResetAt(mu.until)) + (mu.reason ? " (" + escapeHtml(mu.reason) + ")" : "") +
        (mu.effective ? "" : " / not acting: " + escapeHtml(mu.ineffective_reason || ""))
      : "off";
    var paid = (mu.paid_switches || []).map(function (sw) {
      return "<span class=\\"limit-chip\\">" + escapeHtml(sw.kind) + ": " +
        (sw.reported ? escapeHtml(sw.state || "unknown") : "not reported") + "</span>";
    }).join("");
    return "<div class=\\"max-usage\\" data-max-usage-block=\\"" + laneAttr + "\\">" +
      "Max usage: " + state +
      " <label>until <input type=\\"datetime-local\\" class=\\"max-usage-until-input\\" data-max-usage-lane=\\"" + laneAttr + "\\"></label>" +
      "<button type=\\"button\\" class=\\"" + (mu.enabled ? "active" : "") + "\\" data-lane=\\"" + laneAttr + "\\" data-max-usage=\\"on\\">On</button>" +
      "<button type=\\"button\\" class=\\"" + (mu.enabled ? "" : "active") + "\\" data-lane=\\"" + laneAttr + "\\" data-max-usage=\\"off\\">Off</button>" +
      "<div class=\\"paid-switches\\" title=\\"" + escapeHtml(mu.paid_switches_note || "") + "\\">Paid switches (report only): " + paid + "</div>" +
      "</div>";
  }

  function errorCodeChip(lane) {
    // hdl-error-taxonomy: the normalized code, distinct from the native
    // reason text — "degraded from X" at a glance, full detail still in the
    // reason cell right next to it.
    if (!lane.error_code) return "";
    return "<span class=\\"error-code-chip\\">" + escapeHtml(lane.error_code) + "</span> ";
  }

  // PANT-823: a never-probed or stale lane has no live signal, so its
  // status (often the REQ-07 "down" fallback) isn't an observed outage —
  // shown grey as "no signal" instead of in its status colour. The raw
  // status stays visible in the badge's tooltip and in GET /lanes.
  function hasNoSignal(lane) {
    return lane.signal_state === "never_probed" || lane.signal_state === "stale";
  }

  function statusBadge(lane) {
    if (hasNoSignal(lane)) {
      var detail = lane.signal_state === "never_probed"
        ? "never probed"
        : "stale — last probed " + (lane.last_probed_at || "unknown");
      return "<span class=\\"badge badge-no-signal\\" title=\\"" + escapeHtml("status " + lane.status + ", " + detail) + "\\">" +
        escapeHtml(lane.signal_state === "never_probed" ? "no signal" : "no signal (stale)") + "</span>";
    }
    var badgeClass = "badge badge-" + escapeHtml(lane.status);
    var label = BADGE_LABEL[lane.status] || lane.status;
    return "<span class=\\"" + badgeClass + "\\">" + escapeHtml(label) + "</span>";
  }

  function renderRow(lane) {
    return (
      "<tr>" +
      "<td>" + escapeHtml(lane.lane_id) + "</td>" +
      "<td>" + escapeHtml(lane.provider) + "</td>" +
      "<td>" + escapeHtml(lane.model || "") + priorityBadge(lane.priority) + "</td>" +
      "<td>" + statusBadge(lane) + overrideBadge(lane.manual_override) + "</td>" +
      "<td>" + tokenChip(lane) + "</td>" +
      "<td class=\\"reason\\">" + errorCodeChip(lane) + escapeHtml(lane.reason) + limitsBlock(lane) + laneModelsBlock(lane) + maxUsageBlock(lane) + "</td>" +
      "<td>" + resetAtCell(lane) + "</td>" +
      "<td>" + headroomCell(lane) + "</td>" +
      "<td>" + costTierCell(lane) + "</td>" +
      "<td>" + escapeHtml(lane.last_updated) + "</td>" +
      "<td>" + escapeHtml(lane.signal_source) + "</td>" +
      "<td>" + overrideControls(lane) + "</td>" +
      "</tr>"
    );
  }

  // hdl-or-03: group lanes sharing a gateway credential_ref (e.g. multiple
  // OpenRouter routes) under one header row. A credential_ref used by
  // exactly one lane is NOT a gateway — that lane renders in its natural
  // position with no header inserted, same flat list as every other
  // single-credential provider.
  function groupLanesByCredential(lanes) {
    var countByCredential = {};
    lanes.forEach(function (lane) {
      var key = lane.credential_ref || "";
      if (!key) return;
      countByCredential[key] = (countByCredential[key] || 0) + 1;
    });

    var seenGroupHeader = {};
    var htmlParts = [];
    lanes.forEach(function (lane) {
      var key = lane.credential_ref || "";
      var isGrouped = key && countByCredential[key] > 1;
      if (isGrouped && !seenGroupHeader[key]) {
        seenGroupHeader[key] = true;
        htmlParts.push(
          "<tr class=\\"gateway-header\\">" +
          "<td colspan=\\"12\\">" + escapeHtml(lane.provider) + " gateway — credential: " + escapeHtml(key) + "</td>" +
          "</tr>",
        );
      }
      htmlParts.push(renderRow(lane));
    });
    return htmlParts.join("");
  }

  // Fleet Scope radar (hdl-unified-dashboard) — ported from the Mission
  // Control mockup's SVG (not canvas): 3 concentric severity rings, each
  // lane plotted at angle (index/N * 360°, clockwise from top) and radius
  // by severity tier — up=outer(90), degraded=mid(60), {out_of_credit,
  // down}=inner(30), matching the mockup's own real geometry (verified by
  // back-computing its sample blip coordinates, not guessed). A manual
  // override renders as a hollow ring at the lane's real sensed-severity
  // position — the position always reflects what's actually happening;
  // hollow vs. filled reflects only whether an operator is overriding it.
  var SCOPE_RING = { up: 90, degraded: 60, out_of_credit: 30, down: 30 };
  var SCOPE_COLOR_VAR = {
    up: "--hd-status-up",
    degraded: "--hd-status-degraded",
    out_of_credit: "--hd-status-credit",
    down: "--hd-status-down",
  };

  function renderFleetScope(lanes) {
    var root = document.getElementById("fleet-scope-root");
    if (!lanes || lanes.length === 0) {
      root.innerHTML = "";
      return;
    }
    var n = lanes.length;
    var blips = "";
    lanes.forEach(function (lane, i) {
      var ring = SCOPE_RING[lane.status] || SCOPE_RING.down;
      var angle = (i / n) * 2 * Math.PI;
      var cx = (100 + ring * Math.sin(angle)).toFixed(2);
      var cy = (100 - ring * Math.cos(angle)).toFixed(2);
      var colorVar = hasNoSignal(lane)
        ? "var(--hd-status-off)"
        : "var(" + (SCOPE_COLOR_VAR[lane.status] || SCOPE_COLOR_VAR.down) + ")";
      var title = escapeHtml(lane.lane_id) + " — " + escapeHtml(lane.status) +
        (hasNoSignal(lane) ? " (no signal: " + escapeHtml(lane.signal_state) + ")" : "") +
        (lane.manual_override ? " (overridden)" : "");
      if (lane.manual_override) {
        blips +=
          "<g class=\\"blip\\"><title>" + title + "</title>" +
          "<circle cx=\\"" + cx + "\\" cy=\\"" + cy + "\\" r=\\"3.6\\" fill=\\"none\\" stroke=\\"var(--hd-status-off)\\" stroke-width=\\"1.3\\"/>" +
          "</g>";
      } else {
        blips +=
          "<g class=\\"blip\\"><title>" + title + "</title>" +
          "<circle cx=\\"" + cx + "\\" cy=\\"" + cy + "\\" r=\\"7\\" fill=\\"none\\" stroke=\\"" + colorVar + "\\" stroke-width=\\"1\\"/>" +
          "<circle cx=\\"" + cx + "\\" cy=\\"" + cy + "\\" r=\\"3\\" fill=\\"" + colorVar + "\\"/>" +
          "</g>";
      }
    });
    root.innerHTML =
      "<svg class=\\"scope-svg\\" width=\\"200\\" height=\\"200\\" viewBox=\\"0 0 200 200\\" role=\\"img\\" " +
      "aria-label=\\"Radar plot of " + n + " lane(s); distance from center indicates severity of the lane's current status.\\">" +
      "<circle class=\\"ring\\" cx=\\"100\\" cy=\\"100\\" r=\\"90\\" fill=\\"none\\" stroke-width=\\"1\\"/>" +
      "<circle class=\\"ring\\" cx=\\"100\\" cy=\\"100\\" r=\\"60\\" fill=\\"none\\" stroke-width=\\"1\\"/>" +
      "<circle class=\\"ring\\" cx=\\"100\\" cy=\\"100\\" r=\\"30\\" fill=\\"none\\" stroke-width=\\"1\\"/>" +
      "<line class=\\"axis\\" x1=\\"100\\" y1=\\"10\\" x2=\\"100\\" y2=\\"190\\" stroke-width=\\"1\\"/>" +
      "<line class=\\"axis\\" x1=\\"10\\" y1=\\"100\\" x2=\\"190\\" y2=\\"100\\" stroke-width=\\"1\\"/>" +
      blips +
      "<circle class=\\"center-dot\\" cx=\\"100\\" cy=\\"100\\" r=\\"1.6\\"/>" +
      "</svg>";
  }

  // heimdall#142 slice 6: GET /status feeds the alerts banner, the last
  // swaps panel and each model's level. It loads independently of /lanes,
  // so a slow or failed /status never blocks the lanes table.
  var statusView = null;
  var lastLanes = null;

  function levelFor(laneId, modelId) {
    if (!statusView) return null;
    for (var i = 0; i < statusView.accounts.length; i++) {
      var account = statusView.accounts[i];
      if (account.lane_id !== laneId) continue;
      for (var j = 0; j < account.models.length; j++) {
        if (account.models[j].model_id === modelId && account.models[j].level !== "unbound") return account.models[j].level;
      }
    }
    return null;
  }

  function alertChoiceText(choice) {
    if (choice.action === "swap") {
      if (!choice.available || !choice.options.length) return "Swap: no other model at this level is usable now";
      return "Swap now to " + choice.options.map(function (option) {
        return option.model_id + (option.same_account ? "" : " on " + option.lane_id);
      }).join(" or ");
    }
    if (choice.action === "wait") return choice.until === "unknown" ? "Wait: reset time unknown" : "Wait until " + formatResetAt(choice.until);
    if (choice.action === "human_reset") return "Human reset: POST " + choice.path + " once the limit is lifted";
    if (choice.action === "credits") return "Use credits" + (choice.state ? " (" + choice.state + ")" : "");
    return choice.action;
  }

  function renderStatus(view) {
    statusView = view;
    var panel = document.getElementById("alerts-panel");
    var open = (view.alerts && view.alerts.open) || [];
    panel.hidden = open.length === 0;
    document.getElementById("alerts-root").innerHTML = open.map(function (alert) {
      return "<div class=\\"alert-item\\"><strong>" + escapeHtml(alert.message) + "</strong>" +
        "<ul class=\\"alert-choices\\">" + alert.choices.map(function (choice) {
          return "<li>" + escapeHtml(alertChoiceText(choice)) + "</li>";
        }).join("") + "</ul></div>";
    }).join("");
    var swaps = view.last_swaps || [];
    document.getElementById("last-swaps-root").innerHTML = swaps.length === 0
      ? "<div class=\\"empty-state\\">No swaps recorded.</div>"
      : swaps.map(function (swap) {
        return "<div class=\\"swap-row\\">" + escapeHtml(formatResetAt(swap.recordedAt)) + " " + escapeHtml(swap.laneId) + ": " +
          escapeHtml(swap.event) + " " + escapeHtml(swap.fromModel) + " -> " + escapeHtml(swap.toModel) +
          (swap.cause ? " (" + escapeHtml(swap.cause) + ")" : "") + "</div>";
      }).join("");
    renderWorkerFleet(view.fleet);
    if (lastLanes) render(lastLanes);
  }

  // PANT-1948: the worker fleet, from the same GET /status.
  function renderWorkerFleet(fleet) {
    var root = document.getElementById("worker-fleet-root");
    if (!fleet || !fleet.machines || fleet.machines.length === 0) {
      root.innerHTML = "<div class=\\"empty-state\\">No workers registered (HEIMDALL_FLEET_FILE, HEIMDALL_FLEET_JSON or POST /fleet/workers).</div>";
      return;
    }
    var known = function (value) { return value === null || value === undefined ? "?" : String(value); };
    root.innerHTML = fleet.machines.map(function (machine) {
      var head = "<strong>" + escapeHtml(machine.machine) + "</strong>" +
        (machine.label ? " (" + escapeHtml(machine.label) + ")" : "") +
        ": running " + escapeHtml(known(machine.running)) + ", " +
        (machine.managed ? "level " + escapeHtml(machine.level + "/" + machine.max_level) : "always on, capacity " + escapeHtml(String(machine.max_level))) +
        ", " + escapeHtml(machine.action) + (machine.reason ? ": " + escapeHtml(machine.reason) : "") +
        (machine.override === "off" ? " <span class=\\"override-badge\\">manual: off</span>" : "");
      var rows = machine.workers.map(function (worker) {
        return "<tr><td>" + escapeHtml(worker.worker_id) + "</td><td>" + escapeHtml(worker.lane_id) + "</td>" +
          "<td>" + escapeHtml(worker.provider || "?") + (worker.account ? " / " + escapeHtml(worker.account) : "") + "</td>" +
          "<td>" + escapeHtml(worker.runtime || "") + (worker.model ? " / " + escapeHtml(worker.model) : "") + "</td>" +
          "<td>" + escapeHtml(worker.status) + "</td>" +
          "<td>" + escapeHtml(known(worker.running) + " / " + worker.cap + " / " + worker.capacity) + "</td>" +
          "<td>" + (worker.reset_at ? escapeHtml(formatResetAt(worker.reset_at)) : "") + "</td>" +
          "<td>" + (worker.available ? "available" : escapeHtml(worker.reason || "unavailable")) + "</td></tr>";
      }).join("");
      return "<div class=\\"swap-row\\">" + head + "</div>" +
        "<table><thead><tr><th>Worker</th><th>Lane</th><th>Provider / account</th><th>Runtime / model</th><th>Lane status</th>" +
        "<th>Running / allowed / capacity</th><th>Reset at</th><th>State</th></tr></thead><tbody>" + rows + "</tbody></table>";
    }).join("");
  }

  function pollStatus() {
    fetch("/status")
      .then(function (res) { return res.json(); })
      .then(renderStatus)
      .catch(function (err) {
        document.getElementById("last-swaps-root").innerHTML = "<div class=\\"empty-state\\">Failed to load status: " + escapeHtml(err) + "</div>";
      });
  }

  function render(lanes) {
    lastLanes = lanes;
    var root = document.getElementById("root");
    renderFleetScope(lanes);
    if (!lanes || lanes.length === 0) {
      root.innerHTML = "<div class=\\"empty-state\\">No lanes declared.</div>";
      return;
    }
    var rows = groupLanesByCredential(lanes);
    root.innerHTML =
      "<table>" +
      "<thead><tr>" +
      "<th>Lane</th><th>Provider</th><th>Model</th><th>Status</th><th>Token</th><th>Reason</th>" +
      "<th>Reset at</th><th>Headroom</th><th>Cost tier</th><th>Last updated</th><th>Signal source</th><th>Override</th>" +
      "</tr></thead>" +
      "<tbody>" + rows + "</tbody>" +
      "</table>";
  }

  // PANT-827: event-driven refresh. GET /events (SSE) pushes
  // lane.status_changed only when a lane actually changes; each event (and
  // each (re)connect, to catch anything missed while disconnected)
  // re-fetches GET /lanes. The old 5s poll survives only as a fallback when
  // SSE is unavailable or the stream is given up on.
  var fallbackPollTimer = null;
  function startFallbackPoll() {
    if (fallbackPollTimer === null) fallbackPollTimer = setInterval(poll, 5000);
  }

  function subscribeLaneEvents() {
    if (typeof EventSource === "undefined") {
      startFallbackPoll();
      return;
    }
    var source = new EventSource("/events");
    var connected = false;
    source.addEventListener("open", function () {
      connected = true;
      poll();
    });
    source.addEventListener("lane.status_changed", function () { poll(); });
    source.addEventListener("operator.alert", function () { pollStatus(); });
    source.addEventListener("error", function () {
      // Never connected, or the browser stopped auto-reconnecting: poll instead.
      if (!connected || source.readyState === EventSource.CLOSED) {
        source.close();
        startFallbackPoll();
      }
    });
  }

  function poll() {
    pollStatus();
    fetch("/lanes")
      .then(function (res) { return res.json(); })
      .then(render)
      .catch(function (err) {
        var root = document.getElementById("root");
        root.innerHTML = "<div class=\\"empty-state\\">Failed to load lane status: " + escapeHtml(err) + "</div>";
      });
  }

  // Event delegation on #root — a single listener survives every re-render
  // (innerHTML replacement destroys any listeners attached directly to the
  // buttons/inputs themselves), matching this file's no-framework constraint.
  document.getElementById("root").addEventListener("click", function (event) {
    var overrideBtn = event.target.closest("button[data-state]");
    if (overrideBtn) {
      var laneId = overrideBtn.getAttribute("data-lane");
      var state = overrideBtn.getAttribute("data-state");
      var reasonInputEl = document.querySelector('.override-reason-input[data-lane="' + CSS.escape(laneId) + '"]');
      var reason = reasonInputEl ? reasonInputEl.value : "";
      var untilInputEl = document.querySelector('.override-until-input[data-lane="' + CSS.escape(laneId) + '"]');
      var until = state !== "auto" && untilInputEl && untilInputEl.value ? new Date(untilInputEl.value).toISOString() : null;
      overrideBtn.disabled = true;
      fetch("/lanes/" + encodeURIComponent(laneId) + "/override", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: state, reason: reason, until: until })
      })
        .then(poll)
        .catch(function () { overrideBtn.disabled = false; });
      return;
    }

    var modelBtn = event.target.closest("button[data-model-toggle]");
    if (modelBtn) {
      var modelLaneId = modelBtn.getAttribute("data-lane");
      var modelId = modelBtn.getAttribute("data-model-id");
      var toggle = modelBtn.getAttribute("data-model-toggle");
      var modelUntilEl = document.querySelector('.model-until-input[data-lane="' + CSS.escape(modelLaneId) + '"]');
      var modelUntil = toggle !== "auto" && modelUntilEl && modelUntilEl.value ? new Date(modelUntilEl.value).toISOString() : null;
      modelBtn.disabled = true;
      fetch("/lanes/" + encodeURIComponent(modelLaneId) + "/models/" + encodeURIComponent(modelId), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: toggle === "on" ? true : toggle === "off" ? false : null, until: modelUntil })
      })
        .then(poll)
        .catch(function () { modelBtn.disabled = false; });
      return;
    }

    var maxUsageBtn = event.target.closest("button[data-max-usage]");
    if (maxUsageBtn) {
      var muLaneId = maxUsageBtn.getAttribute("data-lane");
      var muOn = maxUsageBtn.getAttribute("data-max-usage") === "on";
      var muUntilEl = document.querySelector('.max-usage-until-input[data-max-usage-lane="' + CSS.escape(muLaneId) + '"]');
      if (muOn && (!muUntilEl || !muUntilEl.value)) {
        window.alert("Max usage needs an expiry: pick an until time first.");
        return;
      }
      var muBody = muOn ? { enabled: true, until: new Date(muUntilEl.value).toISOString() } : { enabled: false };
      maxUsageBtn.disabled = true;
      fetch("/lanes/" + encodeURIComponent(muLaneId) + "/max-usage", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(muBody)
      })
        .then(function (res) {
          if (!res.ok) {
            return res.json().then(function (payload) {
              window.alert("Max usage not changed: " + ((payload && (payload.message || payload.error)) || res.status));
            }, function () {});
          }
        })
        .then(poll)
        .catch(function () { maxUsageBtn.disabled = false; });
      return;
    }

    var saveBtn = event.target.closest("button[data-reset-save]");
    if (saveBtn) {
      var saveLaneId = saveBtn.getAttribute("data-lane");
      var input = document.querySelector('input[type="datetime-local"][data-lane="' + CSS.escape(saveLaneId) + '"]');
      if (!input || !input.value) return;
      var isoValue = new Date(input.value).toISOString();
      saveBtn.disabled = true;
      fetch("/lanes/" + encodeURIComponent(saveLaneId) + "/reset-at", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reset_at: isoValue })
      })
        .then(poll)
        .catch(function () { saveBtn.disabled = false; });
      return;
    }

    var limitClearBtn = event.target.closest("button[data-limit-clear]");
    if (limitClearBtn) {
      limitClearBtn.disabled = true;
      fetch("/lanes/" + encodeURIComponent(limitClearBtn.getAttribute("data-lane")) + "/limits/clear", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: limitClearBtn.getAttribute("data-limit-kind") })
      })
        .then(poll)
        .catch(function () { limitClearBtn.disabled = false; });
      return;
    }

    var clearBtn = event.target.closest("button[data-reset-clear]");
    if (clearBtn) {
      var clearLaneId = clearBtn.getAttribute("data-lane");
      clearBtn.disabled = true;
      fetch("/lanes/" + encodeURIComponent(clearLaneId) + "/reset-at", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reset_at: null })
      })
        .then(poll)
        .catch(function () { clearBtn.disabled = false; });
      return;
    }

    // hdl-bp-06: per-lane headroom Save/Clear -- same delegation pattern as
    // the reset-at controls just above (event delegation survives the
    // re-render; direct listeners on the buttons wouldn't).
    var headroomSaveBtn = event.target.closest("button[data-headroom-save]");
    if (headroomSaveBtn) {
      var hLaneId = headroomSaveBtn.getAttribute("data-lane");
      var hInput = document.querySelector('input[data-headroom-input][data-lane="' + CSS.escape(hLaneId) + '"]');
      if (!hInput) return;
      var headroomValue = hInput.value === "" ? null : Number(hInput.value);
      headroomSaveBtn.disabled = true;
      fetch("/lanes/" + encodeURIComponent(hLaneId) + "/headroom", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ headroom: headroomValue })
      })
        .then(poll)
        .catch(function () { headroomSaveBtn.disabled = false; });
      return;
    }

    var headroomClearBtn = event.target.closest("button[data-headroom-clear]");
    if (headroomClearBtn) {
      var hcLaneId = headroomClearBtn.getAttribute("data-lane");
      headroomClearBtn.disabled = true;
      fetch("/lanes/" + encodeURIComponent(hcLaneId) + "/headroom", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ headroom: null })
      })
        .then(poll)
        .catch(function () { headroomClearBtn.disabled = false; });
      return;
    }

    // hdl-bp-06: per-lane cost-tier Save -- the "auto" select option sends
    // null, clearing the manual override back to the registry default.
    var costTierSaveBtn = event.target.closest("button[data-cost-tier-save]");
    if (costTierSaveBtn) {
      var ctLaneId = costTierSaveBtn.getAttribute("data-lane");
      var ctSelect = document.querySelector('select[data-cost-tier-select][data-lane="' + CSS.escape(ctLaneId) + '"]');
      if (!ctSelect) return;
      var costTierValue = ctSelect.value === "" ? null : ctSelect.value;
      costTierSaveBtn.disabled = true;
      fetch("/lanes/" + encodeURIComponent(ctLaneId) + "/cost-tier", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cost_tier: costTierValue })
      })
        .then(poll)
        .catch(function () { costTierSaveBtn.disabled = false; });
    }
  });

  // Add-lane form — static, never re-rendered, so a direct listener (not
  // delegation) is fine here.
  document.getElementById("add-lane-form").addEventListener("submit", function (event) {
    event.preventDefault();
    var form = event.target;
    var banner = document.getElementById("add-lane-banner");
    banner.innerHTML = "";
    var data = {
      lane_id: form.lane_id.value,
      provider: form.provider.value,
      model: form.model.value,
      token: form.token.value
    };
    fetch("/lanes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data)
    })
      .then(function (res) {
        return res.json().then(function (body) { return { status: res.status, body: body }; });
      })
      .then(function (result) {
        if (result.status === 201) {
          banner.innerHTML =
            "<div class=\\"banner banner-ok\\">Lane <code>" + escapeHtml(result.body.lane_id) +
            "</code> saved (credential_ref <code>" + escapeHtml(result.body.credential_ref) +
            "</code>). Restart Heimdall to activate it: <code>" + escapeHtml(result.body.restart_command) + "</code></div>";
          form.reset();
          poll();
        } else {
          banner.innerHTML = "<div class=\\"banner banner-error\\">" + escapeHtml(result.body.error || "add_lane_failed") + "</div>";
        }
      })
      .catch(function (err) {
        banner.innerHTML = "<div class=\\"banner banner-error\\">" + escapeHtml(err) + "</div>";
      });
  });

  // Routing strategy settings panel — loaded once on page load and again
  // after a save, not on the 5s lane-status poll: this is a config control,
  // not a live status row, and re-rendering the <select> under an
  // operator's cursor every 5s would be actively annoying.
  function renderRoutingStrategyStatus(active) {
    var status = document.getElementById("routing-strategy-status");
    if (active === "off") {
      status.innerHTML =
        "<div class=\\"strategy-status\\">Active: <strong>off</strong> — GET /available-route will return no_available_route for every request. Heimdall reports lane status; the caller decides.</div>";
    } else {
      status.innerHTML = "<div class=\\"strategy-status\\">Active: <strong>" + escapeHtml(active) + "</strong></div>";
    }
  }

  function loadRoutingStrategy() {
    fetch("/routing-strategy")
      .then(function (res) { return res.json(); })
      .then(function (data) {
        renderRoutingStrategyStatus(data.active);
        var select = document.getElementById("routing-strategy-select");
        select.innerHTML = data.available
          .map(function (name) {
            var selected = name === data.active ? " selected" : "";
            return "<option value=\\"" + escapeHtml(name) + "\\"" + selected + ">" + escapeHtml(name) + "</option>";
          })
          .join("");
      });
  }

  document.getElementById("routing-strategy-save").addEventListener("click", function () {
    var select = document.getElementById("routing-strategy-select");
    var banner = document.getElementById("routing-strategy-banner");
    banner.innerHTML = "";
    fetch("/routing-strategy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ strategy: select.value })
    })
      .then(function (res) {
        return res.json().then(function (body) { return { status: res.status, body: body }; });
      })
      .then(function (result) {
        if (result.status === 200) {
          renderRoutingStrategyStatus(result.body.active);
        } else {
          banner.innerHTML = "<div class=\\"banner banner-error\\">" + escapeHtml(result.body.error || "set_routing_strategy_failed") + "</div>";
        }
      })
      .catch(function (err) {
        banner.innerHTML = "<div class=\\"banner banner-error\\">" + escapeHtml(err) + "</div>";
      });
  });

  // Model catalog panel (hdl-mcd-01) — loaded once on page load, same
  // reasoning as the routing-strategy panel just above: a config-browsing/
  // editing surface, not a live status row, so it's not on the 5s poll.
  // Tree-connector layout (hdl-unified-dashboard) — ported from the
  // Terminal mockup's model catalog. Checkbox interactivity (and its
  // data-provider/data-model attributes the change-event listener below
  // reads) is unchanged from the original table layout; only the visual
  // structure changed.
  function renderModelCatalog(entries) {
    var root = document.getElementById("model-catalog-root");
    if (!entries || entries.length === 0) {
      root.innerHTML = "<div class=\\"empty-state\\">No models seen yet — click Refresh to fetch from your configured providers.</div>";
      return;
    }
    var byProvider = {};
    entries.forEach(function (entry) {
      var list = byProvider[entry.provider] || (byProvider[entry.provider] = []);
      list.push(entry);
    });
    var html = "<div class=\\"catalog-tree\\">";
    Object.keys(byProvider).sort().forEach(function (provider) {
      var models = byProvider[provider];
      html += "<div class=\\"catalog-group\\"><div class=\\"provider-name\\">" + escapeHtml(provider) + "</div><ul>";
      models.forEach(function (entry, i) {
        var glyph = i === models.length - 1 ? "\\u2514\\u2500" : "\\u251C\\u2500";
        var checked = entry.enabled ? " checked" : "";
        var nameClass = entry.enabled ? "model-name" : "model-name disabled";
        var flagClass = entry.enabled ? "model-flag on" : "model-flag off";
        var flagText = entry.enabled ? "enabled" : "disabled";
        var createdAt = entry.provider_created_at
          ? "<span class=\\"model-created-at\\">" + escapeHtml(entry.provider_created_at) + "</span>"
          : "";
        html +=
          "<li><span class=\\"tree-glyph\\">" + glyph + "</span>" +
          "<label class=\\"" + nameClass + "\\">" +
          "<input type=\\"checkbox\\" data-provider=\\"" + escapeHtml(entry.provider) + "\\" data-model=\\"" + escapeHtml(entry.model_id) + "\\"" + checked + ">" +
          " " + escapeHtml(entry.model_id) +
          "</label>" +
          "<span class=\\"" + flagClass + "\\">" + flagText + "</span>" + createdAt +
          "<button type=\\"button\\" data-use-model=\\"" + escapeHtml(entry.model_id) + "\\" data-use-provider=\\"" + escapeHtml(entry.provider) + "\\">Create route</button>" +
          "</li>";
      });
      html += "</ul></div>";
    });
    html += "</div>";
    root.innerHTML = html;
  }

  function loadModelCatalog() {
    fetch("/models")
      .then(function (res) { return res.json(); })
      .then(renderModelCatalog)
      .catch(function (err) {
        document.getElementById("model-catalog-root").innerHTML =
          "<div class=\\"empty-state\\">Failed to load model catalog: " + escapeHtml(err) + "</div>";
      });
  }

  document.getElementById("model-catalog-refresh").addEventListener("click", function () {
    var btn = document.getElementById("model-catalog-refresh");
    var banner = document.getElementById("model-catalog-banner");
    banner.innerHTML = "";
    btn.disabled = true;
    fetch("/models/refresh", { method: "POST" })
      .then(function (res) { return res.json(); })
      .then(function (result) {
        var providerCount = (result.providersRefreshed || []).length;
        banner.innerHTML =
          "<div class=\\"banner banner-ok\\">Refreshed " + escapeHtml(String(result.modelsSeen)) +
          " model(s) across " + escapeHtml(String(providerCount)) + " provider(s).</div>";
        loadModelCatalog();
      })
      .catch(function (err) {
        banner.innerHTML = "<div class=\\"banner banner-error\\">" + escapeHtml(err) + "</div>";
      })
      .then(function () { btn.disabled = false; });
  });

  // Dedicated listener — this panel's own root, not the page-wide #root
  // delegation used for lane rows.
  document.getElementById("model-catalog-root").addEventListener("click", function (event) {
    var button = event.target.closest("button[data-use-model]");
    if (!button) return;
    var form = document.getElementById("add-lane-form");
    form.provider.value = button.getAttribute("data-use-provider");
    form.model.value = button.getAttribute("data-use-model");
    form.scrollIntoView({ behavior: "smooth", block: "center" });
    form.lane_id.focus();
  });

  document.getElementById("model-catalog-root").addEventListener("change", function (event) {
    var checkbox = event.target.closest("input[type=\\"checkbox\\"][data-provider]");
    if (!checkbox) return;
    var provider = checkbox.getAttribute("data-provider");
    var modelId = checkbox.getAttribute("data-model");
    var enabled = checkbox.checked;
    checkbox.disabled = true;
    fetch("/models/" + encodeURIComponent(provider) + "/" + encodeURIComponent(modelId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: enabled })
    })
      .then(function () { checkbox.disabled = false; })
      .catch(function () {
        checkbox.checked = !enabled;
        checkbox.disabled = false;
      });
  });

  // Telemetry panel (hdl-ot-04) — loaded once on page load, same reasoning
  // as routing-strategy/model-catalog above: a summary surface, not a live
  // status row. Parses GET /metrics' Prometheus text format client-side —
  // a simple line regex, no new dependency, matching this file's own
  // "no framework, no build step" bar.
  function parsePrometheusText(text) {
    var families = {};
    var order = [];
    text.split("\\n").forEach(function (line) {
      if (line.indexOf("# HELP ") === 0) {
        var name = line.split(" ")[2];
        if (!families[name]) { families[name] = []; order.push(name); }
        return;
      }
      if (line.indexOf("#") === 0 || line.trim() === "") return;
      var match = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(\\{[^}]*\\})? (-?[0-9.]+)$/);
      if (!match) return;
      var name = match[1];
      if (!families[name]) { families[name] = []; order.push(name); }
      families[name].push({ labels: match[2] || "", value: match[3] });
    });
    return { families: families, order: order };
  }

  function parseLabels(labels) {
    var out = {};
    var re = /([a-zA-Z_]+)="([^"]*)"/g;
    var m;
    while ((m = re.exec(labels)) !== null) out[m[1]] = m[2];
    return out;
  }

  // PANT-824: per-lane sensing summary above the raw table — probes by
  // result, last-probe age, status transitions, mean probe duration and
  // scheduler start failures, i.e. "is each lane actually being sensed".
  function renderSensingSummary(parsed) {
    var lanes = {};
    var laneOrder = [];
    function lane(id) {
      if (!lanes[id]) {
        lanes[id] = { probes: {}, age: null, transitions: 0, durSum: 0, durCount: 0, schedFailures: 0 };
        laneOrder.push(id);
      }
      return lanes[id];
    }
    function each(name, fn) {
      (parsed.families[name] || []).forEach(function (s) { fn(parseLabels(s.labels), Number(s.value)); });
    }
    each("heimdall_probes_total", function (l, v) {
      var key = l.result === "up" || l.error_code === "none" ? l.result : l.result + " (" + l.error_code + ")";
      var entry = lane(l.lane);
      entry.probes[key] = (entry.probes[key] || 0) + v;
    });
    each("heimdall_lane_last_probe_age_seconds", function (l, v) { lane(l.lane).age = v; });
    each("heimdall_lane_status_transitions_total", function (l, v) { lane(l.lane).transitions += v; });
    each("heimdall_probe_duration_seconds_sum", function (l, v) { lane(l.lane).durSum += v; });
    each("heimdall_probe_duration_seconds_count", function (l, v) { lane(l.lane).durCount += v; });
    each("heimdall_scheduler_start_failures_total", function (l, v) { lane(l.lane).schedFailures += v; });
    if (laneOrder.length === 0) return "";
    var html = "<h3>Sensing</h3><table><thead><tr><th>Lane</th><th>Probes</th><th>Last probe</th>" +
      "<th>Transitions</th><th>Mean probe</th><th>Scheduler start failures</th></tr></thead><tbody>";
    laneOrder.forEach(function (id) {
      var e = lanes[id];
      var probes = Object.keys(e.probes).map(function (k) { return escapeHtml(k) + ": " + e.probes[k]; }).join(", ") || "none";
      var age = e.age === null ? "never" : e.age + "s ago";
      var mean = e.durCount > 0 ? (e.durSum / e.durCount).toFixed(2) + "s" : "—";
      html += "<tr><td>" + escapeHtml(id) + "</td><td>" + probes + "</td><td>" + escapeHtml(age) +
        "</td><td>" + e.transitions + "</td><td>" + escapeHtml(mean) + "</td><td>" +
        (e.schedFailures > 0 ? "<strong>" + e.schedFailures + "</strong>" : "0") + "</td></tr>";
    });
    html += "</tbody></table>";
    return html;
  }

  function renderTelemetry(text) {
    var root = document.getElementById("telemetry-root");
    var parsed = parsePrometheusText(text);
    var rows = [];
    parsed.order.forEach(function (name) {
      // Histogram buckets are unreadable as table rows — the sensing
      // summary shows the mean from _sum/_count instead.
      if (/_bucket$/.test(name)) return;
      parsed.families[name].forEach(function (sample) {
        rows.push({ name: name, labels: sample.labels, value: sample.value });
      });
    });
    if (rows.length === 0) {
      root.innerHTML = "<div class=\\"empty-state\\">No telemetry recorded yet.</div>";
      return;
    }
    var html = renderSensingSummary(parsed) + "<table><thead><tr><th>Metric</th><th>Labels</th><th>Value</th></tr></thead><tbody>";
    rows.forEach(function (row) {
      html +=
        "<tr><td>" + escapeHtml(row.name) + "</td><td>" + escapeHtml(row.labels) +
        "</td><td>" + escapeHtml(row.value) + "</td></tr>";
    });
    html += "</tbody></table>";
    root.innerHTML = html;
  }

  function loadTelemetry() {
    fetch("/metrics")
      .then(function (res) { return res.text(); })
      .then(renderTelemetry)
      .catch(function (err) {
        document.getElementById("telemetry-root").innerHTML =
          "<div class=\\"empty-state\\">Failed to load telemetry: " + escapeHtml(err) + "</div>";
      });
  }

  // Routing policy panel — read-only view of config/routing-policy.yaml via
  // GET /routing-policy, same "summary surface loaded once on page load"
  // pattern as telemetry/model-catalog above.
  function renderRoutingPolicy(policy) {
    var root = document.getElementById("routing-policy-root");
    var html = "<div class=\\"strategy-status\\">cost preference: <strong>" +
      escapeHtml(policy.cost_preference) + "</strong> · headroom floor: <strong>" +
      escapeHtml(String(policy.headroom_floor)) + "</strong></div>";
    html += "<table><thead><tr><th>Task type</th><th>Provider weights</th></tr></thead><tbody>";
    Object.keys(policy.task_type_weights).forEach(function (taskType) {
      var weights = policy.task_type_weights[taskType];
      var parts = Object.keys(weights).map(function (provider) {
        return escapeHtml(provider) + ": " + escapeHtml(String(weights[provider]));
      });
      html += "<tr><td>" + escapeHtml(taskType) + "</td><td>" + parts.join(", ") + "</td></tr>";
    });
    html += "</tbody></table>";
    if (policy.experiments && policy.experiments.enabled) {
      var armParts = Object.keys(policy.experiments.arms).map(function (arm) {
        return escapeHtml(arm) + ": " + escapeHtml(String(policy.experiments.arms[arm].split));
      });
      html += "<div class=\\"reason\\">experiments enabled — arms: " + armParts.join(", ") + "</div>";
    } else {
      html += "<div class=\\"reason\\">experiments disabled</div>";
    }
    root.innerHTML = html;
  }

  function loadRoutingPolicy() {
    fetch("/routing-policy")
      .then(function (res) { return res.json().then(function (body) { return { ok: res.ok, body: body }; }); })
      .then(function (result) {
        if (!result.ok) {
          document.getElementById("routing-policy-root").innerHTML =
            "<div class=\\"empty-state\\">Failed to load routing policy: " +
            escapeHtml(result.body.message || result.body.error || "unknown error") + "</div>";
          return;
        }
        renderRoutingPolicy(result.body);
      })
      .catch(function (err) {
        document.getElementById("routing-policy-root").innerHTML =
          "<div class=\\"empty-state\\">Failed to load routing policy: " + escapeHtml(err) + "</div>";
      });
  }

  // Settings — theme + desktop icon (hdl-unified-dashboard /
  // hdl-desktop-icon-settings). Same "loaded once, not on the 5s poll"
  // reasoning as every other config panel above.
  var THEME_LABELS = { "mission-control": "Mission Control", "harbor-watch": "Harbor Watch", "terminal": "Terminal" };

  function renderThemePicker(data) {
    var picker = document.getElementById("theme-picker");
    picker.innerHTML = data.available
      .map(function (name) {
        var activeClass = name === data.active ? " active" : "";
        return "<button type=\\"button\\" class=\\"theme-option" + activeClass + "\\" data-theme-choice=\\"" +
          escapeHtml(name) + "\\">" + escapeHtml(THEME_LABELS[name] || name) + "</button>";
      })
      .join("");
  }

  function loadTheme() {
    fetch("/theme").then(function (res) { return res.json(); }).then(renderThemePicker);
  }

  document.getElementById("theme-picker").addEventListener("click", function (event) {
    var btn = event.target.closest("button[data-theme-choice]");
    if (!btn) return;
    var theme = btn.getAttribute("data-theme-choice");
    fetch("/theme", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ theme: theme })
    })
      .then(function (res) { return res.json(); })
      .then(function (result) {
        if (!result.active) return;
        // Applied immediately, client-side -- no reload needed. Mission
        // Control needs the attribute REMOVED, not set to
        // "mission-control" (the CSS's bare :root already IS Mission
        // Control; a stray [data-theme="mission-control"] selector doesn't
        // even exist, so setting it would just silently do nothing wrong,
        // but removing it matches how the server-rendered HTML itself
        // decides whether to emit the attribute at all).
        if (result.active === "mission-control") {
          document.documentElement.removeAttribute("data-theme");
        } else {
          document.documentElement.setAttribute("data-theme", result.active);
        }
        renderThemePicker({ active: result.active, available: Object.keys(THEME_LABELS) });
      });
  });

  var ICON_LABELS = { "watchtower": "Watchtower", "routing-lanes": "Routing Mark", "signal-horn": "Signal Horn" };

  // hdl-icon-reconciliation: real thumbnail previews (GET
  // /desktop-icon/:name/thumbnail.png) -- this picker used to show generic
  // emoji standing in for each option, not the actual designed artwork the
  // operator reviewed and picked between.
  function renderIconPicker(data) {
    var picker = document.getElementById("icon-picker");
    picker.innerHTML = data.available
      .map(function (name) {
        var activeClass = name === data.active ? " active" : "";
        return "<button type=\\"button\\" class=\\"icon-option" + activeClass + "\\" data-icon-choice=\\"" +
          escapeHtml(name) + "\\"><img class=\\"icon-thumb\\" src=\\"/desktop-icon/" + escapeHtml(name) +
          "/thumbnail.png\\" alt=\\"\\" width=\\"32\\" height=\\"32\\">" +
          escapeHtml(ICON_LABELS[name] || name) + "</button>";
      })
      .join("");
  }

  function loadIcon() {
    fetch("/desktop-icon").then(function (res) { return res.json(); }).then(renderIconPicker);
  }

  document.getElementById("icon-picker").addEventListener("click", function (event) {
    var btn = event.target.closest("button[data-icon-choice]");
    if (!btn) return;
    var icon = btn.getAttribute("data-icon-choice");
    fetch("/desktop-icon", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ icon: icon })
    })
      .then(function (res) { return res.json(); })
      .then(function (result) {
        if (!result.active) return;
        renderIconPicker({ active: result.active, available: Object.keys(ICON_LABELS) });
        // hdl-desktop-icon-settings: honest about the real Tauri v2/macOS
        // limitation -- there is no supported way to swap a running app's
        // Dock icon at runtime (confirmed via multiple open Tauri GitHub
        // issues, not assumed). The tray icon DOES update live on next
        // launch/refresh; the Dock icon needs an actual rebuild, same
        // "restart_required" pattern the Add lane form already uses.
        document.getElementById("icon-settings-note").textContent =
          "Preference saved. Tray icon updates next time you launch Heimdall; Dock icon needs a rebuild: cd app && cargo tauri build";
      });
  });

  // Probe backoff (hdl-bp-06) — named-preset framing over the pluggable
  // BackoffPolicy registry from hdl-bp-02/03/04/05. Same "loaded once, not
  // on the 5s lane poll" reasoning as routing-strategy/theme/icon above:
  // this is a config panel, not a live status row. Real worked numbers from
  // design-discussion.md §3 item 2 (grill H2's fix) baked directly into the
  // copy, not left as bare formulas: at the shipped defaults (multiplier=2,
  // ceilingMs=300_000, baseIntervalMs=5_000), progressive hits its levelCap
  // (10) at tick 10 (~50s/probe by then), ~275 cumulative seconds from the
  // first suspect tick; exponential hits its 5-minute ceiling at tick 7,
  // ~10 cumulative minutes from the first suspect tick.
  var BACKOFF_PRESETS = [
    {
      policy: "static",
      label: "Conservative",
      description: "Flat retry interval, no backoff growth — byte-identical to Heimdall's original behavior. Keeps the existing ~10-second-class responsiveness for self-healing errors. The safe default."
    },
    {
      policy: "progressive",
      label: "Balanced",
      description: "Delay grows by one base interval (~5s) per consecutive failed probe, capping at tick 10 around 50s/probe — about 275 cumulative seconds from a lane first going suspect to reaching that cap. Fewer wasted probes on a lane that's staying down, at some cost to how fast recovery is noticed."
    },
    {
      policy: "exponential",
      label: "Aggressive",
      description: "Delay doubles each consecutive failed probe, capping at a 5-minute ceiling reached by tick 7 — about 10 cumulative minutes from a lane first going suspect to reaching that ceiling. Fewest wasted probes against a lane that's genuinely down; slowest of the three to notice it come back."
    }
  ];
  var BACKOFF_POLICY_LABELS = { static: "Conservative", progressive: "Balanced", exponential: "Aggressive" };

  function renderBackoffPresetPicker(active) {
    var picker = document.getElementById("backoff-preset-picker");
    picker.innerHTML = BACKOFF_PRESETS.map(function (preset) {
      var activeClass = preset.policy === active ? " active" : "";
      return "<button type=\\"button\\" class=\\"theme-option" + activeClass + "\\" data-backoff-preset=\\"" +
        escapeHtml(preset.policy) + "\\">" + escapeHtml(preset.label) + "</button>";
    }).join("");
    document.getElementById("backoff-preset-descriptions").innerHTML = BACKOFF_PRESETS.map(function (preset) {
      var weight = preset.policy === active ? "font-weight:600;" : "";
      return "<div class=\\"settings-note\\" style=\\"" + weight + "\\"><strong>" + escapeHtml(preset.label) +
        ":</strong> " + escapeHtml(preset.description) + "</div>";
    }).join("");
  }

  function loadBackoffPolicy() {
    fetch("/backoff-policy")
      .then(function (res) { return res.json(); })
      .then(function (data) { renderBackoffPresetPicker(data.active); });
  }

  document.getElementById("backoff-preset-picker").addEventListener("click", function (event) {
    var btn = event.target.closest("button[data-backoff-preset]");
    if (!btn) return;
    var policy = btn.getAttribute("data-backoff-preset");
    btn.disabled = true;
    fetch("/backoff-policy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy: policy })
    })
      .then(function (res) { return res.json(); })
      .then(function (result) {
        if (result.active) renderBackoffPresetPicker(result.active);
      })
      .then(function () { btn.disabled = false; })
      .catch(function () { btn.disabled = false; });
  });

  // Advanced toggle — reveals the raw levelCap/multiplier/ceilingMs values
  // behind the Balanced/Aggressive presets above, directly editable.
  document.getElementById("backoff-advanced-toggle").addEventListener("click", function () {
    var panel = document.getElementById("backoff-advanced-panel");
    var showing = panel.style.display === "none";
    panel.style.display = showing ? "block" : "none";
    document.getElementById("backoff-advanced-toggle").textContent = showing ? "Hide advanced" : "Show advanced";
  });

  function loadBackoffAdvancedValues() {
    fetch("/backoff-policy/progressive-level-cap")
      .then(function (res) { return res.json(); })
      .then(function (data) { document.getElementById("backoff-level-cap-input").value = data.value; });
    fetch("/backoff-policy/exponential-multiplier")
      .then(function (res) { return res.json(); })
      .then(function (data) { document.getElementById("backoff-multiplier-input").value = data.value; });
    fetch("/backoff-policy/exponential-ceiling-ms")
      .then(function (res) { return res.json(); })
      .then(function (data) { document.getElementById("backoff-ceiling-input").value = data.value; });
  }

  function saveBackoffAdvancedField(route, inputId, valueParser, okMessage) {
    var input = document.getElementById(inputId);
    var banner = document.getElementById("backoff-advanced-banner");
    banner.innerHTML = "";
    fetch(route, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: valueParser(input.value) })
    })
      .then(function (res) { return res.json().then(function (body) { return { status: res.status, body: body }; }); })
      .then(function (result) {
        if (result.status === 200) {
          banner.innerHTML = "<div class=\\"banner banner-ok\\">" + escapeHtml(okMessage) + "</div>";
          input.value = result.body.value;
        } else {
          banner.innerHTML = "<div class=\\"banner banner-error\\">" + escapeHtml(result.body.message || result.body.error || "save_failed") + "</div>";
        }
      })
      .catch(function (err) {
        banner.innerHTML = "<div class=\\"banner banner-error\\">" + escapeHtml(err) + "</div>";
      });
  }

  document.getElementById("backoff-level-cap-save").addEventListener("click", function () {
    saveBackoffAdvancedField("/backoff-policy/progressive-level-cap", "backoff-level-cap-input", Number, "Progressive level cap saved.");
  });
  document.getElementById("backoff-multiplier-save").addEventListener("click", function () {
    saveBackoffAdvancedField("/backoff-policy/exponential-multiplier", "backoff-multiplier-input", Number, "Exponential multiplier saved.");
  });
  document.getElementById("backoff-ceiling-save").addEventListener("click", function () {
    saveBackoffAdvancedField("/backoff-policy/exponential-ceiling-ms", "backoff-ceiling-input", Number, "Exponential ceiling saved.");
  });

  // Per-provider override — seven known providers (claude, codex, gemini,
  // kimi, openrouter, grok, ollama), each independently GET/POST-able via
  // /backoff-policy/override/:provider (hdl-bp-05). "effective" is the
  // resolved override-or-global policy this provider's lanes actually use
  // right now, so the row never needs a second request to be meaningful.
  var BACKOFF_OVERRIDE_PROVIDERS = ["claude", "codex", "gemini", "kimi", "openrouter", "grok", "ollama"];

  function renderBackoffProviderOverrides(rows) {
    var html = "<table><thead><tr><th>Provider</th><th>Effective</th><th>Override</th></tr></thead><tbody>";
    rows.forEach(function (row) {
      var options = "<option value=\\"\\">(none — use global)</option>" + Object.keys(BACKOFF_POLICY_LABELS).map(function (policy) {
        var selected = row.override === policy ? " selected" : "";
        return "<option value=\\"" + policy + "\\"" + selected + ">" + BACKOFF_POLICY_LABELS[policy] + "</option>";
      }).join("");
      var effectiveLabel = BACKOFF_POLICY_LABELS[row.effective] || row.effective;
      var manualBadge = row.override ? "<span class=\\"override-badge\\">manual</span>" : "";
      html +=
        "<tr><td>" + escapeHtml(row.provider) + "</td>" +
        "<td>" + escapeHtml(effectiveLabel) + manualBadge + "</td>" +
        "<td><select data-provider-select=\\"1\\" data-provider=\\"" + escapeHtml(row.provider) + "\\">" + options + "</select> " +
        "<button type=\\"button\\" data-provider-save=\\"" + escapeHtml(row.provider) + "\\">Save</button></td></tr>";
    });
    html += "</tbody></table>";
    document.getElementById("backoff-provider-root").innerHTML = html;
  }

  function loadBackoffProviderOverrides() {
    Promise.all(
      BACKOFF_OVERRIDE_PROVIDERS.map(function (provider) {
        return fetch("/backoff-policy/override/" + encodeURIComponent(provider)).then(function (res) { return res.json(); });
      })
    )
      .then(renderBackoffProviderOverrides)
      .catch(function (err) {
        document.getElementById("backoff-provider-root").innerHTML =
          "<div class=\\"empty-state\\">Failed to load provider overrides: " + escapeHtml(err) + "</div>";
      });
  }

  document.getElementById("backoff-provider-root").addEventListener("click", function (event) {
    var btn = event.target.closest("button[data-provider-save]");
    if (!btn) return;
    var provider = btn.getAttribute("data-provider-save");
    var select = document.querySelector('select[data-provider-select][data-provider="' + CSS.escape(provider) + '"]');
    if (!select) return;
    var policy = select.value === "" ? null : select.value;
    btn.disabled = true;
    fetch("/backoff-policy/override/" + encodeURIComponent(provider), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy: policy })
    })
      .then(function () { loadBackoffProviderOverrides(); })
      .catch(function () { btn.disabled = false; });
  });

  // Get started / agent onboarding (hdl-ao-07) — dismiss/show toggle,
  // persisted server-side via AGENT_ONBOARDING_DISMISSED_KEY so it stays
  // consistent across a plain browser and the desktop app's webview (same
  // reasoning as the theme/icon settings above). Panel content is static
  // real copy already rendered server-side, so all this does is flip which
  // half is visible and tell the server to remember it -- no re-fetch of
  // panel content needed.
  function setAgentOnboardingDismissed(dismissed) {
    return fetch("/agent-onboarding-dismissed", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dismissed: dismissed })
    }).then(function (res) { return res.json(); });
  }

  document.getElementById("agent-onboarding-dismiss").addEventListener("click", function () {
    setAgentOnboardingDismissed(true).then(function (result) {
      if (result.dismissed !== true) return;
      document.getElementById("agent-onboarding-expanded").style.display = "none";
      document.getElementById("agent-onboarding-collapsed").style.display = "flex";
    });
  });

  document.getElementById("agent-onboarding-show").addEventListener("click", function () {
    setAgentOnboardingDismissed(false).then(function (result) {
      if (result.dismissed !== false) return;
      document.getElementById("agent-onboarding-collapsed").style.display = "none";
      document.getElementById("agent-onboarding-expanded").style.display = "block";
    });
  });

  loadRoutingStrategy();
  loadModelCatalog();
  loadTelemetry();
  loadRoutingPolicy();
  loadTheme();
  loadIcon();
  loadBackoffPolicy();
  loadBackoffAdvancedValues();
  loadBackoffProviderOverrides();
  poll();
  subscribeLaneEvents();
})();
</script>
</body>
</html>
`;
}
