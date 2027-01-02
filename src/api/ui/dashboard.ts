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

import {
  DASHBOARD_VIEWS,
  FAVICON_LINK,
  SHELL_CSS,
  VIEW_LABELS,
  renderTopbar,
  themeAttribute,
  type DashboardView,
} from "./shell.js";

export { DASHBOARD_VIEWS, dashboardViewForPath, dashboardViewPath, type DashboardView } from "./shell.js";

export function renderDashboardHtml(
  activeTheme: string = "mission-control",
  agentOnboardingDismissed: boolean = false,
  view: string = "lanes",
): string {
  // hdl-unified-dashboard: data-theme is set server-side on the initial
  // response (not left to client JS alone) so the correct theme paints on
  // first render -- no flash of the default theme before JS runs. Mission
  // Control needs no attribute at all (the CSS's bare :root already IS
  // Mission Control), matching how the CSS itself is structured. Defends
  // against an unrecognized value the same way this codebase's other
  // narrow validators do (isCostPreference, isErrorCode, ...) rather than
  // trusting the caller alone -- falls back to the default instead of
  // interpolating an arbitrary string into the HTML attribute.
  const themeAttr = themeAttribute(activeTheme);
  const safeView: DashboardView = (DASHBOARD_VIEWS as readonly string[]).includes(view) ? (view as DashboardView) : "lanes";
  const hiddenUnless = (name: DashboardView) => (name === safeView ? "" : " hidden");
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
<title>${VIEW_LABELS[safeView]} · Heimdall</title>
${FAVICON_LINK}
<style>
  /* ============================================================
     THEME TOKENS -- hdl-desktop-app-theming. Three named, hand-picked
     product themes an operator explicitly chooses (via Settings), NOT a
     light/dark auto-detection system. Emitted from design-tokens.ts (the
     W3C token source, mirrored in .pHive/brand/tokens.json); Mission
     Control is the default (bare :root, no [data-theme] needed).
  ============================================================ */
  ${SHELL_CSS}
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
  main:focus { outline: none; }
  /* ---------- Page shell ---------- */
  .shell { max-width: 1240px; margin: 0 auto; padding: var(--hd-space-5) var(--hd-space-5) var(--hd-space-8); }
  .page-head { display: flex; align-items: flex-end; justify-content: space-between; gap: var(--hd-space-4); flex-wrap: wrap; margin-bottom: var(--hd-space-5); }
  h1 { font-family: var(--hd-font-display); font-size: var(--hd-fs-xl); line-height: 1.2; margin: 0; letter-spacing: -0.01em; }
  h2 { font-family: var(--hd-font-display); font-size: var(--hd-fs-base); line-height: 1.3; margin: 0; }
  h3 { font-size: var(--hd-fs-md); margin: var(--hd-space-4) 0 var(--hd-space-2); color: var(--hd-text-muted); font-weight: 600; }
  .page-sub { color: var(--hd-text-muted); margin: var(--hd-space-1) 0 0; max-width: 62ch; }
  kbd { font-family: var(--hd-font-mono); font-size: 0.85em; padding: 1px 5px; border: 1px solid var(--hd-border-strong); border-bottom-width: 2px; border-radius: 4px; color: var(--hd-text); background: var(--hd-surface-2); }
  .kbd-hint { font-size: var(--hd-fs-sm); }
  @media (pointer: coarse) { .kbd-hint { display: none; } }
  .panel {
    background: var(--hd-surface);
    border: 1px solid var(--hd-border);
    border-radius: calc(var(--hd-radius) * 2);
    box-shadow: var(--hd-shadow);
    padding: var(--hd-space-4) var(--hd-space-5);
    margin-bottom: var(--hd-space-5);
    min-width: 0;
  }
  .panel-head { margin-bottom: var(--hd-space-3); }
  .panel-flush { padding: 0; }
  .panel-flush > .panel-head { padding: var(--hd-space-4) var(--hd-space-5) 0; }
  .panel-note, .strategy-status { color: var(--hd-text-muted); font-size: var(--hd-fs-sm); margin: var(--hd-space-1) 0 var(--hd-space-3); max-width: 70ch; }
  .grid-2 { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 7fr); gap: var(--hd-space-5); }
  .grid-2 > .panel { margin-bottom: var(--hd-space-5); }
  .table-wrap {
    overflow-x: auto;
    /* scroll cue: a soft shadow appears on whichever side has more table */
    background:
      linear-gradient(to right, var(--hd-surface) 30%, transparent) left / 40px 100% no-repeat local,
      linear-gradient(to left, var(--hd-surface) 30%, transparent) right / 40px 100% no-repeat local,
      radial-gradient(farthest-side at 0 50%, rgba(0, 0, 0, 0.35), transparent) left / 14px 100% no-repeat scroll,
      radial-gradient(farthest-side at 100% 50%, rgba(0, 0, 0, 0.35), transparent) right / 14px 100% no-repeat scroll;
  }
  .lanes-table td[data-label="Headroom"] .headroom-detail { display: none; }
  .manage-headroom .headroom-detail { display: block; }
  /* toast */
  .toast {
    position: fixed; left: 50%; bottom: var(--hd-space-5); transform: translateX(-50%); z-index: 50;
    max-width: min(560px, calc(100vw - 32px)); padding: var(--hd-space-3) var(--hd-space-4); border-radius: var(--hd-radius);
    background: var(--hd-surface-2); color: var(--hd-text); border: 1px solid var(--hd-border-strong); box-shadow: 0 16px 40px -20px rgba(0, 0, 0, 0.6);
    font-size: var(--hd-fs-sm);
  }
  .toast[data-kind="error"] { border-color: var(--hd-status-down); }
  .toast:not([hidden]) { animation: hd-rise var(--hd-duration-base) var(--hd-ease-standard); }
  .secret-field { display: flex; gap: var(--hd-space-2); }
  .secret-field input { flex: 1; min-width: 0; }
  .panel .row { display: flex; gap: var(--hd-space-2); margin-bottom: var(--hd-space-2); flex-wrap: wrap; align-items: center; }

  /* ---------- Buttons and fields ---------- */
  .btn, .panel button[type="submit"], .panel button[type="button"], .dialog button[type="submit"], .dialog button[type="button"] {
    min-height: 32px; padding: 0 var(--hd-space-3); font: inherit; font-size: var(--hd-fs-sm); font-weight: 600;
    border: 1px solid var(--hd-border-strong); border-radius: var(--hd-radius);
    background: var(--hd-surface-2); color: var(--hd-text); cursor: pointer; flex: 0 0 auto;
  }
  .btn:hover, .panel button[type="button"]:hover, .dialog button[type="button"]:hover { border-color: var(--hd-accent); }
  .btn-primary, .panel button[type="submit"], .dialog button[type="submit"] {
    background: var(--hd-accent-fill); border-color: var(--hd-accent-fill); color: var(--hd-on-accent-fill);
  }
  .btn-primary:hover, .dialog button[type="submit"]:hover { filter: brightness(1.12); }
  button:disabled { opacity: 0.55; cursor: progress; }
  .panel input, .panel select, .dialog input {
    min-height: 32px; padding: 0 var(--hd-space-2); font: inherit; font-size: var(--hd-fs-sm);
    border: 1px solid var(--hd-border-strong); border-radius: var(--hd-radius);
    background: var(--hd-bg); color: var(--hd-text);
  }
  .panel input[type="checkbox"] { min-height: 0; accent-color: var(--hd-accent-fill); }
  .field { display: flex; flex-direction: column; gap: 4px; font-size: var(--hd-fs-sm); color: var(--hd-text-muted); font-weight: 500; }
  .field input { width: 100%; }
  .field-grid { display: grid; grid-template-columns: 1fr 1fr; gap: var(--hd-space-3); }

  /* ---------- Status ---------- */
  .badge {
    display: inline-block; padding: 1px 9px; border-radius: 999px;
    font-size: var(--hd-fs-xs); font-weight: 700; color: var(--hd-bg); white-space: nowrap;
  }
  .badge-up { background: var(--hd-status-up); }
  .badge-degraded { background: var(--hd-status-degraded); }
  .badge-down { background: var(--hd-status-down); }
  .badge-out_of_credit { background: var(--hd-status-credit); }
  .badge-no-signal { background: var(--hd-status-off); }
  .override-badge {
    display: inline-block; margin-left: 6px; padding: 0 7px; border-radius: 999px;
    font-size: var(--hd-fs-xs); font-weight: 600; color: var(--hd-text-muted);
    border: 1px solid var(--hd-border-strong); background: var(--hd-surface-2);
  }
  .chip {
    display: inline-block; padding: 0 8px; border-radius: 999px; font-size: var(--hd-fs-xs); font-weight: 600;
    border: 1px solid var(--hd-border-strong); color: var(--hd-text-muted); white-space: nowrap;
  }
  .chip-missing { color: var(--hd-status-down); border-color: var(--hd-status-down); }
  .error-code-chip {
    display: inline-block; padding: 0 6px; border-radius: var(--hd-radius);
    font-size: var(--hd-fs-xs); font-family: var(--hd-font-mono);
    background: var(--hd-surface-2); color: var(--hd-text-muted);
  }
  .empty-state { color: var(--hd-text-muted); padding: var(--hd-space-5) 0; }
  .empty-state strong { color: var(--hd-text); }
  .reason { color: var(--hd-text-muted); font-size: var(--hd-fs-sm); }

  .summary { display: flex; gap: var(--hd-space-3); flex-wrap: wrap; margin-bottom: var(--hd-space-5); }
  .summary-tile {
    font: inherit; color: var(--hd-text); text-align: left; cursor: pointer;
    display: flex; align-items: center; gap: var(--hd-space-3);
    background: var(--hd-surface); border: 1px solid var(--hd-border); border-radius: calc(var(--hd-radius) * 2);
    padding: var(--hd-space-3) var(--hd-space-4); min-width: 128px; flex: 1 1 128px;
  }
  .summary-tile .num { font-size: var(--hd-fs-xl); font-weight: 700; font-variant-numeric: tabular-nums; line-height: 1; }
  .summary-tile .lbl { color: var(--hd-text-muted); font-size: var(--hd-fs-sm); }
  .summary-tile .swatch { width: 10px; height: 10px; border-radius: 50%; flex: none; }
  .summary-tile[aria-pressed="true"] { border-color: var(--hd-accent); background: var(--hd-accent-soft); }
  .btn-link, .panel .btn-link[type="button"] { background: none; border: 0; padding: 2px 0; min-height: 0; font: inherit; color: var(--hd-accent); text-decoration: underline; text-underline-offset: 2px; cursor: pointer; }
  .summary-tile:disabled { opacity: 1; cursor: default; }
  @media (pointer: coarse) { .panel .btn-link[type="button"] { min-height: 44px; } }
  .lanes-table td[data-label="Model"] .cell-main { white-space: nowrap; }
  .filter-note { font-size: var(--hd-fs-sm); color: var(--hd-text-muted); padding: var(--hd-space-3) var(--hd-space-5) var(--hd-space-2); margin: 0; }
  .summary-tile[data-zero="true"] .num { color: var(--hd-text-muted); font-weight: 600; }
  .summary-tile[data-zero="true"] .swatch { background: transparent !important; box-shadow: inset 0 0 0 1.5px var(--hd-border-strong); }

  .alerts-panel { border-color: var(--hd-status-down); background: linear-gradient(var(--hd-status-down-bg), var(--hd-status-down-bg)), var(--hd-surface); }
  .alert-item { margin: var(--hd-space-2) 0; }
  .alert-choices { margin: var(--hd-space-1) 0 0 var(--hd-space-4); padding: 0; color: var(--hd-text-muted); }
  .swap-row { display: flex; gap: var(--hd-space-3); align-items: baseline; padding: 6px 0; border-bottom: 1px solid var(--hd-border); font-size: var(--hd-fs-sm); }
  .swap-row:last-child { border-bottom: 0; }
  .swap-row time { color: var(--hd-text-muted); font-variant-numeric: tabular-nums; white-space: nowrap; flex: none; }
  .swap-text { font-family: var(--hd-font-mono); overflow-wrap: anywhere; }
  .machine-head { margin: var(--hd-space-2) 0; }

  /* ---------- Tables ---------- */
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--hd-border); font-size: var(--hd-fs-sm); vertical-align: top; }
  th { font-weight: 600; color: var(--hd-text-muted); font-size: var(--hd-fs-xs); text-transform: uppercase; letter-spacing: 0.04em; white-space: nowrap; }
  tbody tr:last-child td { border-bottom: 0; }
  .lanes-table td:first-child { font-family: var(--hd-font-mono); font-weight: 600; color: var(--hd-text); white-space: nowrap; }
  .cell-main { display: block; color: var(--hd-text); }
  .cell-sub { display: block; color: var(--hd-text-muted); font-size: var(--hd-fs-xs); }
  .gateway-header td {
    background: var(--hd-surface-2); font-size: var(--hd-fs-xs); font-weight: 600;
    text-transform: uppercase; letter-spacing: 0.04em; color: var(--hd-text-muted);
  }
  .limits { margin-top: 6px; display: flex; flex-direction: column; gap: 4px; }
  .limit-row { font-size: var(--hd-fs-xs); color: var(--hd-text-muted); }
  .meter { display: inline-block; width: 64px; height: 6px; border-radius: 3px; background: var(--hd-surface-2); vertical-align: middle; margin: 0 6px; overflow: hidden; box-shadow: inset 0 0 0 1px var(--hd-border); }
  .meter > i { display: block; height: 100%; background: var(--hd-status-up); border-radius: 3px; }
  .limit-exhausted .meter > i { background: var(--hd-status-credit); }
  .limit-chip { display: inline-block; padding: 0 5px; border-radius: 4px; border: 1px solid currentColor; margin-right: 4px; font-family: var(--hd-font-mono); }
  .limit-exhausted .limit-chip { color: var(--hd-status-credit); }
  .limit-available .limit-chip { color: var(--hd-status-up); }
  .limit-unknown .limit-chip { color: var(--hd-text-muted); }
  .lane-models { margin-top: 6px; display: flex; flex-direction: column; gap: 6px; }
  .lane-model-row { font-size: var(--hd-fs-xs); color: var(--hd-text-muted); }
  .lane-model-usable .limit-chip { color: var(--hd-status-up); }
  .lane-model-off .limit-chip, .lane-model-unavailable .limit-chip { color: var(--hd-status-credit); }
  .headroom-detail { font-size: var(--hd-fs-xs); color: var(--hd-text-muted); }

  /* Segmented override control (always visible in the row) */
  .override-controls { display: inline-flex; border: 1px solid var(--hd-border-strong); border-radius: var(--hd-radius); overflow: hidden; }
  .override-controls button {
    font: inherit; font-size: var(--hd-fs-xs); font-weight: 600; padding: 4px 10px; min-height: 28px;
    border: 0; border-right: 1px solid var(--hd-border-strong); background: transparent; color: var(--hd-text-muted); cursor: pointer;
  }
  .override-controls button:last-child { border-right: 0; }
  .override-controls button:hover { color: var(--hd-text); background: var(--hd-surface-2); }
  .override-controls button.active { background: var(--hd-accent-soft); color: var(--hd-accent-strong); }

  /* Manage disclosure: every rarely used per-lane control lives here */
  details.manage > summary {
    list-style: none; cursor: pointer; font-size: var(--hd-fs-xs); font-weight: 600; color: var(--hd-accent);
    padding: 4px 10px; border: 1px solid var(--hd-border-strong); border-radius: var(--hd-radius); white-space: nowrap; display: inline-block;
  }
  details.manage > summary::-webkit-details-marker { display: none; }
  details.manage[open] > summary { background: var(--hd-accent-soft); }
  .manage-body {
    margin-top: var(--hd-space-2); padding: var(--hd-space-3); min-width: 300px;
    background: var(--hd-surface-2); border: 1px solid var(--hd-border); border-radius: var(--hd-radius);
    display: grid; gap: var(--hd-space-3);
  }
  .manage-body h4 { margin: 0 0 4px; font-size: var(--hd-fs-xs); text-transform: uppercase; letter-spacing: 0.04em; color: var(--hd-text-muted); }
  .manage-body label { font-size: var(--hd-fs-xs); color: var(--hd-text-muted); display: inline-flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .manage-body button, .reset-at-controls button, .lane-model-row button, .max-usage button {
    font: inherit; font-size: var(--hd-fs-xs); font-weight: 600; padding: 2px 8px; min-height: 26px; margin-left: 4px;
    border: 1px solid var(--hd-border-strong); border-radius: var(--hd-radius); background: var(--hd-surface); color: var(--hd-text); cursor: pointer;
  }
  .manage-body button.active, .lane-model-row button.active, .max-usage button.active { border-color: var(--hd-accent); color: var(--hd-accent-strong); }
  .manage-body input, .manage-body select {
    font: inherit; font-size: var(--hd-fs-xs); min-height: 26px; padding: 0 6px;
    background: var(--hd-bg); color: var(--hd-text); border: 1px solid var(--hd-border-strong); border-radius: var(--hd-radius);
  }
  .override-reason-input { width: 14rem; max-width: 100%; }
  .reset-at-controls { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .reset-at-controls input[type="number"] { width: 6rem; }
  .paid-switches { margin-top: 4px; font-size: var(--hd-fs-xs); color: var(--hd-text-muted); }
  .max-usage { font-size: var(--hd-fs-xs); color: var(--hd-text-muted); }

  .banner { margin-top: var(--hd-space-3); padding: 10px 12px; border-radius: var(--hd-radius); font-size: var(--hd-fs-sm); }
  .banner-ok { background: var(--hd-status-up-bg); border: 1px solid var(--hd-status-up); }
  .banner-error { background: var(--hd-status-down-bg); border: 1px solid var(--hd-status-down); }
  .banner code { background: var(--hd-surface-2); padding: 0.05em 0.4em; border-radius: 3px; }
  .model-created-at { color: var(--hd-text-muted); font-size: var(--hd-fs-xs); margin-left: 6px; }

  /* ---------- Fleet Scope: radar + status dots (Mission Control-origin, now universal) ---------- */
  .scope-wrap { display: flex; justify-content: center; margin: var(--hd-space-2) 0; }
  .scope-svg { width: 100%; max-width: 220px; height: auto; display: block; }
  .scope-stage { position: relative; width: 100%; max-width: 220px; }
  .scope-overlay { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
  #fleet-scope-root:empty + .scope-overlay { display: none; }
  .scope-svg .ring, .scope-svg .axis { stroke: var(--hd-border-strong); }
  .scope-svg .center-dot { fill: var(--hd-text-faint); }
  .scope-legend { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: var(--hd-fs-xs); color: var(--hd-text-muted); justify-content: center; }
  .scope-legend .legend-shape { display: inline-block; width: 10px; height: 10px; margin-right: 5px; vertical-align: middle; }
  .scope-legend .legend-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 5px; vertical-align: middle; }

  /* ---------- Model catalog tree (Terminal-origin, now universal) ---------- */
  .catalog-tree { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: var(--hd-space-4); }
  .catalog-group { border: 1px solid var(--hd-border); border-radius: var(--hd-radius); padding: var(--hd-space-3); }
  .catalog-tree .provider-name { font-family: var(--hd-font-mono); font-size: var(--hd-fs-sm); font-weight: 700; color: var(--hd-text); margin-bottom: 6px; }
  .catalog-tree ul { list-style: none; padding: 0; margin: 0; }
  .catalog-tree li { display: flex; align-items: center; gap: 6px; font-size: var(--hd-fs-sm); padding: 3px 0; flex-wrap: wrap; }
  .catalog-tree .tree-glyph { font-family: var(--hd-font-mono); color: var(--hd-text-faint); flex: none; }
  .catalog-tree .model-name { color: var(--hd-text); cursor: pointer; display: inline-flex; gap: 6px; align-items: center; font-family: var(--hd-font-mono); }
  .catalog-tree .model-name.disabled { color: var(--hd-text-faint); text-decoration: line-through; }
  .catalog-tree .model-flag { font-size: var(--hd-fs-xs); }
  .catalog-tree .model-flag.on { color: var(--hd-status-up); }
  .catalog-tree .model-flag.off { color: var(--hd-text-faint); }
  .catalog-tree li button { margin-left: auto; min-height: 26px !important; font-size: var(--hd-fs-xs) !important; }

  /* ---------- Settings ---------- */
  .theme-picker { display: flex; gap: var(--hd-space-2); flex-wrap: wrap; }
  .theme-option {
    border: 1px solid var(--hd-border-strong); border-radius: var(--hd-radius); padding: 8px 14px;
    font: inherit; font-size: var(--hd-fs-sm); cursor: pointer; background: transparent; color: var(--hd-text); text-align: left;
  }
  .theme-option.active { border-color: var(--hd-accent); background: var(--hd-accent-soft); color: var(--hd-accent-strong); font-weight: 600; }
  .option-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: var(--hd-space-3); }
  .option-cards .theme-option { display: flex; flex-direction: column; gap: 4px; padding: var(--hd-space-3); }
  .option-cards .theme-option span { color: var(--hd-text-muted); font-size: var(--hd-fs-xs); font-weight: 400; line-height: 1.45; }
  .icon-picker { display: flex; gap: var(--hd-space-3); flex-wrap: wrap; margin-top: var(--hd-space-2); }
  .icon-option {
    border: 1px solid var(--hd-border-strong); border-radius: var(--hd-radius); padding: 8px 10px;
    font: inherit; font-size: var(--hd-fs-xs); cursor: pointer; background: transparent; color: var(--hd-text);
    display: flex; flex-direction: column; align-items: center; gap: 6px; width: 6rem;
  }
  .icon-option.active { border-color: var(--hd-accent); background: var(--hd-accent-soft); color: var(--hd-accent-strong); font-weight: 600; }
  .icon-option .icon-thumb { width: 32px; height: 32px; border-radius: calc(var(--hd-radius) * 1.5); }
  .settings-note { font-size: var(--hd-fs-xs); color: var(--hd-text-muted); margin-top: var(--hd-space-2); }
  .settings-label { font-weight: 600; margin: var(--hd-space-4) 0 var(--hd-space-2); font-size: var(--hd-fs-sm); }
  .settings-label:first-of-type { margin-top: 0; }
  details.disclosure > summary { cursor: pointer; color: var(--hd-accent); font-weight: 600; font-size: var(--hd-fs-sm); margin-top: var(--hd-space-3); }
  .advanced-grid { display: grid; gap: var(--hd-space-3); margin-top: var(--hd-space-3); }
  .advanced-grid .field { flex-direction: row; align-items: center; gap: var(--hd-space-2); flex-wrap: wrap; }
  .advanced-grid .field > span { flex: 1 1 260px; }
  .advanced-grid input { width: 8rem; }

  /* ---------- Get started / agent onboarding (hdl-ao-07) ---------- */
  .onboarding { border-color: var(--hd-border-strong); }
  .agent-onboarding-collapsed { display: flex; align-items: center; justify-content: space-between; gap: var(--hd-space-3); }
  .agent-onboarding-cmd {
    display: block; font-family: var(--hd-font-mono); background: var(--hd-bg); color: var(--hd-text);
    padding: 10px 12px; border-radius: var(--hd-radius); border: 1px solid var(--hd-border);
    font-size: var(--hd-fs-sm); overflow-x: auto; white-space: pre; margin: 6px 0 var(--hd-space-3);
  }
  .agent-onboarding-step-label { font-size: var(--hd-fs-sm); color: var(--hd-text-muted); }
  .onboarding-grid { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); gap: var(--hd-space-5); }
  @media (max-width: 760px) {
    .onboarding-grid { grid-template-columns: minmax(0, 1fr); gap: var(--hd-space-2); }
    .agent-onboarding-cmd { white-space: pre-wrap; overflow-wrap: anywhere; }
  }

  /* ---------- Dialog ---------- */
  .dialog {
    border: 1px solid var(--hd-border-strong); border-radius: calc(var(--hd-radius) * 2);
    background: var(--hd-surface); color: var(--hd-text); padding: var(--hd-space-5);
    width: min(520px, calc(100vw - 32px)); box-shadow: 0 24px 64px -24px rgba(0, 0, 0, 0.6);
  }
  .dialog::backdrop { background: rgba(5, 10, 20, 0.6); }
  .dialog-head { display: flex; justify-content: space-between; align-items: center; gap: var(--hd-space-3); }
  .dialog-actions { display: flex; justify-content: flex-end; gap: var(--hd-space-2); margin-top: var(--hd-space-4); }
  .dialog form { margin: 0; }

  /* ---------- Motion (tokens --hd-duration-*, --hd-ease-*) ----------
     One hero effect per view (the Fleet scope sweep on Lanes); everything
     else is short state feedback. prefers-reduced-motion removes all of it
     and leaves the end state. */
  .btn, .panel button, .dialog button, .override-controls button, .theme-option, .icon-option,
  .viewnav a, details.manage > summary, .summary-tile, .topbar-link {
    transition: background-color var(--hd-duration-fast) var(--hd-ease-standard), border-color var(--hd-duration-fast) var(--hd-ease-standard),
      color var(--hd-duration-fast) var(--hd-ease-standard), transform var(--hd-duration-fast) var(--hd-ease-standard), box-shadow var(--hd-duration-fast) var(--hd-ease-standard);
  }
  button:active:not(:disabled), .viewnav a:active { transform: scale(0.97); }
  .view:not([hidden]) { animation: hd-rise var(--hd-duration-base) var(--hd-ease-standard); }
  details.manage[open] > .manage-body, details.disclosure[open] > :not(summary) { animation: hd-rise var(--hd-duration-base) var(--hd-ease-standard); }
  .dialog[open] { animation: hd-pop var(--hd-duration-base) var(--hd-ease-standard); }
  .dialog[open]::backdrop { animation: hd-fade var(--hd-duration-base) var(--hd-ease-standard); }
  td.status-changed { animation: hd-flash 1.6s var(--hd-ease-standard); }
  .badge { transition: background-color var(--hd-duration-slow) var(--hd-ease-standard); }
  .scope-sweep { transform-origin: 100px 100px; animation: hd-sweep 6s linear infinite; }
  .scope-paused .scope-sweep { animation-play-state: paused; }
  .live-pill[data-state="live"] .live-dot { animation: hd-beat 2.4s var(--hd-ease-standard) 3; }
  ::view-transition-old(root), ::view-transition-new(root) { animation-duration: var(--hd-duration-base); }
  html.theme-wipe::view-transition-old(root), html.theme-wipe::view-transition-new(root) { animation: none; mix-blend-mode: normal; }
  @keyframes hd-rise { from { opacity: 0; transform: translateY(6px); } }
  @keyframes hd-pop { from { opacity: 0; transform: translateY(8px) scale(0.98); } }
  @keyframes hd-fade { from { opacity: 0; } }
  @keyframes hd-flash { from { background-color: var(--hd-accent-soft); box-shadow: inset 3px 0 0 var(--hd-accent); } }
  @keyframes hd-sweep { to { transform: rotate(360deg); } }
  @keyframes hd-beat { 50% { box-shadow: 0 0 0 6px transparent; } }
  @media (hover: hover) and (pointer: fine) {
    .summary-tile:hover { border-color: var(--hd-border-strong); }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation: none !important; transition: none !important; }
    ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation: none !important; }
  }

  /* ---------- Small screens ---------- */
  @media (pointer: coarse) {
    .btn, .panel button, .dialog button, details.manage > summary, .override-controls button, .theme-option { min-height: 44px; }
    .manage-body button, .lane-model-row button, .max-usage button { min-height: 40px; }
  }
  @media (max-width: 900px) {
    .grid-2 { grid-template-columns: minmax(0, 1fr); gap: 0; }
  }
  @media (max-width: 760px) {
    .shell { padding: var(--hd-space-4) var(--hd-space-4) var(--hd-space-7); }
    .panel { padding: var(--hd-space-3) var(--hd-space-4); }
    .panel-flush { padding: 0; }
    .panel-flush > .panel-head { padding: var(--hd-space-3) var(--hd-space-4) 0; }
    .summary { gap: var(--hd-space-2); }
    .summary-tile { min-width: 0; flex: 1 1 calc(33% - var(--hd-space-2)); padding: var(--hd-space-2) var(--hd-space-3); gap: var(--hd-space-2); }
    .summary-tile .num { font-size: var(--hd-fs-lg); }
    .summary-tile .lbl { font-size: var(--hd-fs-xs); }
    .field-grid { grid-template-columns: 1fr; }
    /* Lanes table becomes one card per lane */
    .lanes-table thead { display: none; }
    .lanes-table, .lanes-table tbody, .lanes-table tr, .lanes-table td { display: block; width: 100%; }
    .lanes-table tr { padding: var(--hd-space-3) var(--hd-space-4); border-bottom: 1px solid var(--hd-border); }
    .lanes-table td { border: 0; padding: 4px 0; }
    /* label in a narrow left column, value beside it */
    .lanes-table td[data-label] { position: relative; padding-left: 6rem; min-height: 28px; }
    .lanes-table td[data-label]::before {
      content: attr(data-label); position: absolute; left: 0; top: 6px; width: 5.5rem; font-size: var(--hd-fs-xs); text-transform: uppercase;
      letter-spacing: 0.04em; color: var(--hd-text-muted); font-weight: 600;
    }
    .lanes-table td[data-label="Override"]::before { top: 14px; }
    .shell .btn, .shell .panel button, .dialog button, .shell details.manage > summary, .shell .override-controls button, .shell .theme-option { min-height: 44px; }
    .lanes-table td:first-child { font-size: var(--hd-fs-base); }
    /* Manage sits beside the lane name and Override right under the status, so
       each card's actions start at its top; an open Manage panel takes the full
       width right under the name. */
    .lanes-table tbody tr:not(:has(td[colspan])) { display: flex; flex-wrap: wrap; align-items: center; column-gap: var(--hd-space-3); }
    .lanes-table tbody tr:not(:has(td[colspan])) > td { order: 4; flex: 1 1 100%; }
    .lanes-table tbody tr:not(:has(td[colspan])) > td[data-label="Status"] { order: 2; }
    .lanes-table tbody tr:not(:has(td[colspan])) > td[data-label="Override"] { order: 3; }
    .lanes-table tbody tr:not(:has(td[colspan])) > td:first-child { order: 0; flex: 1 1 auto; width: auto; }
    .lanes-table tbody tr:not(:has(td[colspan])) > td:last-child { order: 1; flex: 0 0 auto; width: auto; }
    .lanes-table tbody tr:not(:has(td[colspan])) > td:last-child:has(details[open]) { flex-basis: 100%; }
    .manage-body { min-width: 0; }
  }
</style>
</head>
<body data-view="${safeView}">
  ${renderTopbar(safeView)}

  <main id="main" class="shell" tabindex="-1">
  <section class="view" data-view="lanes" aria-labelledby="h-lanes"${hiddenUnless("lanes")}>
    <div class="page-head">
      <div>
        <h1 id="h-lanes">Lanes</h1>
        <p class="page-sub">Live health for every provider lane. Heimdall routes work only to lanes that are up and have headroom; override any lane by hand below.</p>
      </div>
      <button type="button" class="btn btn-primary" data-open-add-lane>Add lane</button>
    </div>

    <div class="summary" id="lane-summary" aria-label="Lane status summary"></div>

    <section class="panel alerts-panel" id="alerts-panel" aria-labelledby="h-alerts" hidden>
      <h2 id="h-alerts">Operator alerts</h2>
      <p class="panel-note">A premium model became unavailable. Each alert is raised once per limit and closes itself when the limit resets or is cleared.</p>
      <div id="alerts-root"></div>
    </section>

    <section class="panel panel-flush" aria-labelledby="h-lane-table">
      <div class="panel-head">
        <h2 id="h-lane-table">All lanes</h2>
        <p class="panel-note">Enable, Disable and Auto go through the same control path as automatic sensing. Manage holds reset times, headroom, cost tier, models and max usage.</p>
      </div>
      <div id="root" class="table-wrap">Loading…</div>
    </section>
    <div class="grid-2">
      <section class="panel" aria-labelledby="h-scope">
        <h2 id="h-scope">Fleet scope</h2>
        <p class="panel-note">Each mark is a lane. Outer ring: up. Middle: degraded. Inner: out of credit or down. A hollow ring means an operator override.</p>
        <div class="scope-wrap"><div class="scope-stage" id="scope-stage">
          <div id="fleet-scope-root"></div>
          <svg class="scope-overlay" viewBox="0 0 200 200" aria-hidden="true" focusable="false"><g class="scope-sweep"><path d="M100 100 L55 22.06 A90 90 0 0 1 100 10 Z" fill="var(--hd-accent)" fill-opacity="0.14"/><line x1="100" y1="100" x2="100" y2="10" stroke="var(--hd-accent)" stroke-opacity="0.55" stroke-width="1.2"/></g></svg>
        </div></div>
        <div class="scope-legend">
          <span><svg class="legend-shape" viewBox="0 0 10 10" aria-hidden="true"><circle cx="5" cy="5" r="3.6" fill="var(--hd-status-up)"/></svg>up</span>
          <span><svg class="legend-shape" viewBox="0 0 10 10" aria-hidden="true"><path d="M5 0.6L9.4 5L5 9.4L0.6 5Z" fill="var(--hd-status-degraded)"/></svg>degraded</span>
          <span><svg class="legend-shape" viewBox="0 0 10 10" aria-hidden="true"><rect x="1.4" y="1.4" width="7.2" height="7.2" fill="var(--hd-status-credit)"/></svg>out of credit</span>
          <span><svg class="legend-shape" viewBox="0 0 10 10" aria-hidden="true"><path d="M1.6 1.6L8.4 8.4M8.4 1.6L1.6 8.4" stroke="var(--hd-status-down)" stroke-width="2" stroke-linecap="round"/></svg>down</span>
          <span><i class="legend-dot" style="background:var(--hd-status-off)"></i>no signal</span>
          <span><i class="legend-dot" style="border:1.3px solid var(--hd-status-off);background:transparent"></i>overridden</span>
        </div>
      </section>
      <section class="panel" aria-labelledby="h-swaps">
        <h2 id="h-swaps">Last swaps</h2>
        <p class="panel-note">Recent model swaps and swap-backs, newest first.</p>
        <div id="last-swaps-root"><div class="empty-state">Loading…</div></div>
      </section>
    </div>

    <section class="panel onboarding" id="agent-onboarding-panel" aria-label="Connect a coding agent">
      <div class="agent-onboarding-collapsed" id="agent-onboarding-collapsed" style="display:${onboardingCollapsedDisplay};">
        <span class="agent-onboarding-step-label">Connect a coding agent to this fleet.</span>
        <button type="button" id="agent-onboarding-show">Show steps</button>
      </div>
      <div id="agent-onboarding-expanded" style="display:${onboardingExpandedDisplay};">
        <div class="onboarding-grid">
          <div>
            <h2>Connect a coding agent</h2>
            <p class="panel-note">Give Claude Code or Codex this fleet's routing and lane tools. The installer detects your harness, registers the MCP server and adds four usage skills to <code>~/.claude/skills/</code>.</p>
          </div>
          <div>
            <div class="agent-onboarding-step-label">1. Install (<a href="https://github.com/mdostal/heimdall/blob/dev/scripts/install.sh">read the script first</a>)</div>
            <code class="agent-onboarding-cmd">curl -fsSL https://mdostal.github.io/heimdall/install.sh | bash</code>
            <div class="agent-onboarding-step-label">2. Already have the CLI? Re-run onboarding, or check without changing anything:</div>
            <code class="agent-onboarding-cmd">heimdall agent init
heimdall agent status</code>
          </div>
        </div>
        <div class="row" style="margin-top:0.5rem;justify-content:flex-end;">
          <a class="topbar-link" href="/docs">Read the docs</a>
          <button type="button" id="agent-onboarding-dismiss">Hide</button>
        </div>
      </div>
    </section>
  </section>

  <section class="view" data-view="fleet" aria-labelledby="h-fleet"${hiddenUnless("fleet")}>
    <div class="page-head">
      <div>
        <h1 id="h-fleet">Fleet</h1>
        <p class="page-sub">Machines, their workers, and whether each lane is actually being sensed.</p>
      </div>
    </div>
    <section class="panel" aria-labelledby="h-workers">
      <h2 id="h-workers">Worker fleet</h2>
      <p class="panel-note">Each machine and its workers: lane, provider, running / allowed now / capacity, and the lane's reset time. Heimdall decides the level; the machine guard and the dispatcher apply it.</p>
      <div id="worker-fleet-root"><div class="empty-state">Loading…</div></div>
    </section>
    <section class="panel" aria-labelledby="h-telemetry">
      <h2 id="h-telemetry">Telemetry</h2>
      <p class="panel-note">Heimdall's own local metrics from <code>GET /metrics</code> (Prometheus text). No external collector needed.</p>
      <div id="telemetry-root">Loading…</div>
    </section>
  </section>

  <section class="view" data-view="models" aria-labelledby="h-models"${hiddenUnless("models")}>
    <div class="page-head">
      <div>
        <h1 id="h-models">Models</h1>
        <p class="page-sub">What each provider can serve right now. When a lane's declared model is disabled or gone, <code>GET /available-route</code> substitutes the newest enabled one.</p>
      </div>
      <button type="button" class="btn btn-primary" data-open-add-lane>Add lane</button>
    </div>
    <section class="panel" aria-labelledby="h-catalog">
      <h2 id="h-catalog">Model catalog</h2>
      <div class="row" style="margin-top:0.75rem;">
        <button type="button" id="model-catalog-refresh">Refresh from providers</button>
        <span class="panel-note" style="margin:0;">Untick a model to stop routing to it. Create route prefills a new lane.</span>
      </div>
      <div id="model-catalog-banner"></div>
      <div id="model-catalog-root">Loading…</div>
    </section>
  </section>

  <section class="view" data-view="routing" aria-labelledby="h-routing"${hiddenUnless("routing")}>
    <div class="page-head">
      <div>
        <h1 id="h-routing">Routing</h1>
        <p class="page-sub">How Heimdall picks a lane for each request.</p>
      </div>
    </div>
    <section class="panel" aria-labelledby="h-strategy">
      <h2 id="h-strategy">Routing strategy</h2>
      <div id="routing-strategy-status">Loading…</div>
      <div class="row">
        <label class="field" style="flex:0 1 260px;"><span>Strategy</span><select id="routing-strategy-select"></select></label>
        <button type="button" id="routing-strategy-save" style="align-self:flex-end;">Save</button>
      </div>
      <div id="routing-strategy-banner"></div>
    </section>
    <section class="panel" aria-labelledby="h-policy">
      <h2 id="h-policy">Routing policy</h2>
      <p class="panel-note">Read-only view of <code>config/routing-policy.yaml</code>. Edit the file to change it.</p>
      <div id="routing-policy-root" class="table-wrap">Loading…</div>
    </section>
  </section>

  <section class="view" data-view="settings" aria-labelledby="h-settings"${hiddenUnless("settings")}>
    <div class="page-head">
      <div>
        <h1 id="h-settings">Settings</h1>
        <p class="page-sub">Appearance, the desktop app icon, and how fast Heimdall backs off a failing lane.</p>
        <p class="page-sub kbd-hint">Shortcuts: <kbd>g</kbd> then <kbd>l</kbd> Lanes, <kbd>f</kbd> Fleet, <kbd>m</kbd> Models, <kbd>r</kbd> Routing, <kbd>s</kbd> Settings.</p>
      </div>
    </div>
    <section class="panel" aria-labelledby="h-appearance">
      <h2 id="h-appearance">Theme</h2>
      <p class="panel-note">Applies immediately and is saved for every browser and the desktop app.</p>
      <div class="theme-picker" id="theme-picker"></div>
      <div class="settings-label">Desktop app icon</div>
      <div class="icon-picker" id="icon-picker"></div>
      <div class="settings-note" id="icon-settings-note"></div>
    </section>

    <section class="panel" aria-labelledby="h-backoff">
      <h2 id="h-backoff">Probe backoff</h2>
      <p class="panel-note">How fast Heimdall backs off re-probing a lane that keeps failing, against how quickly it notices a lane that healed itself.</p>
      <div class="option-cards" id="backoff-preset-picker"></div>
      <div id="backoff-preset-descriptions"></div>
      <details class="disclosure" id="backoff-advanced">
        <summary>Advanced values</summary>
        <div id="backoff-advanced-panel">
          <div class="settings-note">The raw values behind Balanced and Aggressive. Editing them changes what those presets do.</div>
          <div class="advanced-grid">
            <label class="field"><span>Progressive level cap (ticks until the delay holds flat)</span><input type="number" min="1" step="1" id="backoff-level-cap-input"><button type="button" id="backoff-level-cap-save">Save</button></label>
            <label class="field"><span>Exponential multiplier (delay growth per tick)</span><input type="number" min="1.01" step="0.1" id="backoff-multiplier-input"><button type="button" id="backoff-multiplier-save">Save</button></label>
            <label class="field"><span>Exponential ceiling in ms (hard cap on the delay)</span><input type="number" min="1" step="1000" id="backoff-ceiling-input"><button type="button" id="backoff-ceiling-save">Save</button></label>
          </div>
          <div id="backoff-advanced-banner"></div>
        </div>
      </details>
    </section>

    <section class="panel" aria-labelledby="h-provider-override">
      <h2 id="h-provider-override">Per-provider backoff</h2>
      <p class="panel-note">Replace the global preset for one provider's lanes. Choose "use global" to clear it.</p>
      <div id="backoff-provider-root" class="table-wrap">Loading…</div>
    </section>
  </section>
  </main>

  <dialog class="dialog" id="add-lane-dialog" aria-labelledby="h-add-lane">
    <div class="dialog-head">
      <h2 id="h-add-lane">Add a lane</h2>
      <button type="button" data-close-add-lane aria-label="Close">Close</button>
    </div>
    <p class="panel-note">A lane is one provider account serving one model. The token is stored server-side and never shown again. Heimdall starts probing the lane after a restart.</p>
    <form id="add-lane-form">
      <div class="field-grid">
        <label class="field"><span>Lane id</span><input type="text" name="lane_id" placeholder="gemini@ops" autocomplete="off" required></label>
        <label class="field"><span>Provider</span><input type="text" name="provider" placeholder="gemini" autocomplete="off" required></label>
        <label class="field"><span>Model</span><input type="text" name="model" placeholder="gemini-4-neon" autocomplete="off" required></label>
        <label class="field"><span>Token</span><span class="secret-field"><input type="password" name="token" placeholder="paste the provider token" autocomplete="new-password" required><button type="button" data-toggle-secret aria-pressed="false" aria-label="Show token">Show</button></span></label>
      </div>
      <div class="dialog-actions">
        <button type="button" data-close-add-lane>Cancel</button>
        <button type="submit">Add lane</button>
      </div>
    </form>
    <div id="add-lane-banner" aria-live="polite"></div>
  </dialog>
  <div class="toast" id="toast" role="status" aria-live="polite" hidden></div>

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
    var value = w.prompt("Heimdall needs the operator token to make changes. For a standalone install, read the token file shown at server startup (default: ~/.heimdall/operator-token). Paste it here (it is kept in this browser only):", "");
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

  // "in 2h 5m" / "4m ago" -- the absolute time stays in a tooltip or sub-line.
  function relativeTime(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    var diff = Math.round((d.getTime() - Date.now()) / 60000);
    var abs = Math.abs(diff);
    var text = abs < 1 ? "now" : abs < 60 ? abs + "m" : abs < 1440 ? Math.floor(abs / 60) + "h " + (abs % 60) + "m" : Math.round(abs / 1440) + "d";
    if (text === "now") return "just now";
    return diff > 0 ? "in " + text : text + " ago";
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
        "<button type='button' class='" + activeClass.trim() + "' aria-pressed='" + (current === state) + "' data-lane='" + laneAttr +
        "' data-state='" + state + "'>" + label + "</button>"
      );
    }
    return "<span class='override-controls' role='group' aria-label='Override " + laneAttr + "'>" +
      btn("enabled", "Enable") + btn("disabled", "Disable") + btn("auto", "Auto") + "</span>";
  }

  // hdl-override-reason: the reason input always renders (not just while
  // overridden) so a reason can be typed BEFORE clicking Enable/Disable —
  // the click handler reads this input's live value at click time. It now
  // lives in the row's Manage panel; the buttons stay in the row.
  function overrideExtras(lane) {
    var laneAttr = escapeHtml(lane.lane_id);
    var reasonInput =
      "<label>Reason <input type='text' class='override-reason-input' placeholder='optional' " +
      "data-lane='" + laneAttr + "' value='" + escapeHtml(lane.override_reason || "") + "'></label>";
    var untilInput =
      "<label>Until <input type='datetime-local' class='override-until-input' data-lane='" + laneAttr + "'></label>";
    var untilDisplay = lane.override_until
      ? "<div class='override-expiry reason'>Reverts to Auto at " + escapeHtml(formatResetAt(lane.override_until)) + "</div>" : "";
    var reasonDisplay = lane.override_reason
      ? "<div class='reason override-reason-note'>“" + escapeHtml(lane.override_reason) + "”</div>"
      : "";
    return "<div><h4>Override note</h4>" + reasonInput + " " + untilInput + reasonDisplay + untilDisplay +
      "<div class='settings-note'>Type a reason or expiry, then press Enable or Disable in the row.</div></div>";
  }

  function tokenChip(lane) {
    if (lane.credential_configured) return "<span class='chip'>configured</span>";
    if (lane.credential_state === "credential_unavailable") return "<span class='chip chip-missing'>credential source unreachable</span>";
    return "<span class='chip chip-missing'>token missing</span>";
  }

  function resetAtDisplay(lane) {
    var effective = lane.manual_reset_at || lane.reset_at;
    if (!effective) return "<span class='cell-sub'>none</span>";
    var manualBadge = lane.manual_reset_at ? "<span class='override-badge'>manual</span>" : "";
    return "<span class='cell-main'>" + escapeHtml(relativeTime(effective)) + manualBadge + "</span>" +
      "<span class='cell-sub'>" + escapeHtml(formatResetAt(effective)) + "</span>";
  }

  function resetAtControls(lane) {
    var effective = lane.manual_reset_at || lane.reset_at;
    var laneAttr = escapeHtml(lane.lane_id);
    var clearBtn = lane.manual_reset_at
      ? "<button type='button' data-lane='" + laneAttr + "' data-reset-clear='1'>Clear</button>"
      : "";
    return "<div><h4>Reset time</h4><div class='reset-at-controls'>" +
      "<input type='datetime-local' aria-label='Reset time for " + laneAttr + "' data-reset-input='1' data-lane='" + laneAttr + "' value='" + toDatetimeLocalValue(effective) + "'>" +
      "<button type='button' data-lane='" + laneAttr + "' data-reset-save='1'>Save</button>" + clearBtn +
      "</div></div>";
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
    return "<div>" + display + manualBadge + "</div>";
  }

  function headroomControls(lane) {
    var hasManual = lane.manual_headroom !== null && lane.manual_headroom !== undefined;
    var laneAttr = escapeHtml(lane.lane_id);
    var inputValue = hasManual ? String(lane.manual_headroom) : "";
    var clearBtn = hasManual
      ? "<button type='button' data-lane='" + laneAttr + "' data-headroom-clear='1'>Clear</button>"
      : "";
    return "<div><h4>Headroom</h4><div class='reset-at-controls'>" +
      "<input type='number' step='any' min='0' placeholder='auto' aria-label='Manual headroom for " + laneAttr + "' data-headroom-input='1' data-lane='" + laneAttr + "' value='" + inputValue + "'>" +
      "<button type='button' data-lane='" + laneAttr + "' data-headroom-save='1'>Save</button>" + clearBtn +
      "</div></div>";
  }

  // hdl-bp-06: per-lane cost tier, live-editable -- same pattern as
  // headroomCell above, a dropdown instead of a free-form number. Wired to
  // POST /lanes/:laneId/cost-tier {cost_tier} from hdl-bp-01 (the "auto"
  // option sends null, clearing back to the registry default).
  var COST_TIERS = ["low", "medium", "high"];

  function costTierControls(lane) {
    var current = lane.manual_cost_tier;
    var hasManual = current !== null && current !== undefined;
    var laneAttr = escapeHtml(lane.lane_id);
    var options = "<option value=''>auto</option>" + COST_TIERS.map(function (tier) {
      var selected = current === tier ? " selected" : "";
      return "<option value='" + tier + "'" + selected + ">" + tier + "</option>";
    }).join("");
    return "<div><h4>Cost tier</h4><div class='reset-at-controls'>" +
      "<span>" + escapeHtml(current || "auto") + (hasManual ? "<span class='override-badge'>manual</span>" : "") + "</span>" +
      "<select aria-label='Cost tier for " + laneAttr + "' data-cost-tier-select='1' data-lane='" + laneAttr + "'>" + options + "</select>" +
      "<button type='button' data-lane='" + laneAttr + "' data-cost-tier-save='1'>Save</button>" +
      "</div></div>";
  }

  // heimdall#142: each separate account limit (5-hour, weekly, per-model
  // weekly, credits, spend cap) with its state, percent and reset time. A
  // number the provider did not give reads "unknown", never an estimate.
  function limitsBlock(lane, withClear) {
    var limits = lane.limits || [];
    if (limits.length === 0) return "";
    var laneAttr = escapeHtml(lane.lane_id);
    return "<div class='limits'>" + limits.map(function (limit) {
      var known = limit.used_percent !== null && limit.used_percent !== undefined;
      var percent = known ? escapeHtml(String(limit.used_percent)) + "% used" : "usage unknown";
      var meter = known
        ? "<span class='meter' aria-hidden='true'><i style='width:" + Math.max(0, Math.min(100, Number(limit.used_percent))) + "%'></i></span>"
        : "";
      var reset = limit.resets_at ? "resets " + escapeHtml(relativeTime(limit.resets_at)) : "reset time unknown";
      var clear = withClear
        ? " <button type='button' data-lane='" + laneAttr + "' data-limit-kind='" + escapeHtml(limit.kind) + "' data-limit-clear='1'>Clear</button>"
        : "";
      return "<div class='limit-row limit-" + escapeHtml(limit.state) + "' title='" + escapeHtml((limit.reason || "") + " (" + limit.source + ")") + "'>" +
        "<span class='limit-chip'>" + escapeHtml(limit.kind) + "</span>" + meter +
        escapeHtml(limit.state) + " / " + percent + " / " + reset + clear +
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
  function lendingBlock(loan) {
    if (!loan) return "";
    return "<div><h4>Subscription lending</h4>Switch " + (loan.enabled ? "on" : "off") +
      " · " + (loan.lending ? "lending" : escapeHtml(loan.reason)) +
      ["weekly_all_models", "five_hour"].map(function (kind) {
        var limit = loan[kind] || {};
        return "<div>" + (kind === "five_hour" ? "5 hours" : "Week") + " · " +
          (limit.used_percent == null ? "unknown" : escapeHtml(String(limit.used_percent)) + "%") +
          " · resets " + (limit.resets_at ? escapeHtml(formatResetAt(limit.resets_at)) : "unknown") + "</div>";
      }).join("") + "</div>";
  }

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

  // UI overhaul: the row keeps what an operator scans (status, why, limits,
  // reset, headroom, token) and the one action they take most (override);
  // every rarely used per-lane control moved into the row's Manage panel.
  // The first cell stays a bare <td>lane_id</td> (tests and scripts key on it).
  // One polite status line for write outcomes (success and failure).
  var toastTimer = 0;
  function showToast(text, kind) {
    var toast = document.getElementById("toast");
    if (!toast) return;
    toast.textContent = text;
    toast.setAttribute("data-kind", kind || "info");
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.hidden = true; }, kind === "error" ? 8000 : 4000);
  }
  function failureText(res) {
    return res.json().then(function (body) {
      return (body && (body.error || body.message)) || "HTTP " + res.status;
    }, function () { return "HTTP " + res.status; });
  }

  function prefersReducedMotion() {
    return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches === true);
  }

  function renderRow(lane) {
    var laneAttr = escapeHtml(lane.lane_id);
    var effectiveStatus = hasNoSignal(lane) ? "no-signal" : lane.status;
    var updated = lane.last_updated ? relativeTime(lane.last_updated) : "never";
    return (
      "<tr>" +
      "<td>" + escapeHtml(lane.lane_id) + "</td>" +
      "<td data-label='Model'><span class='cell-main'>" + escapeHtml(lane.model || "") + priorityBadge(lane.priority) + "</span>" +
        "<span class='cell-sub'>" + escapeHtml(lane.provider) + "</span></td>" +
      "<td data-label='Status' data-status='" + escapeHtml(effectiveStatus) + "'>" + statusBadge(lane) + overrideBadge(lane.manual_override) +
        "<div class='reason'>" + errorCodeChip(lane) + escapeHtml(lane.reason) + "</div>" + limitsBlock(lane, false) +
        "<span class='cell-sub' title='Signal source: " + escapeHtml(lane.signal_source || "unknown") + "'>checked " + escapeHtml(updated) + "</span></td>" +
      "<td data-label='Resets'>" + resetAtDisplay(lane) + "</td>" +
      "<td data-label='Headroom'>" + headroomCell(lane) + "</td>" +
      "<td data-label='Token'>" + tokenChip(lane) + "</td>" +
      "<td data-label='Override'>" + overrideControls(lane) + "</td>" +
      "<td><details class='manage' data-manage-lane='" + laneAttr + "'><summary>Manage</summary><div class='manage-body'>" +
        overrideExtras(lane) + resetAtControls(lane) +
        "<div class='manage-headroom'><h4>Headroom now</h4>" + headroomCell(lane) + "</div>" +
        headroomControls(lane) + costTierControls(lane) +
        (lane.limits && lane.limits.length ? "<div><h4>Limits</h4>" + limitsBlock(lane, true) + "</div>" : "") +
        (lane.models && lane.models.length ? "<div><h4>Models</h4>" + laneModelsBlock(lane) + "</div>" : "") +
        lendingBlock(lane.lending) +
        (lane.max_usage ? "<div><h4>Max usage</h4>" + maxUsageBlock(lane) + "</div>" : "") +
        "<div class='cell-sub'>Last updated " + escapeHtml(lane.last_updated || "never") + "</div>" +
      "</div></details></td>" +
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
          "<td colspan=\\"8\\">" + escapeHtml(lane.provider) + " gateway — credential: " + escapeHtml(key) + "</td>" +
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

  // Each status has its own shape as well as its colour, so the radar reads
  // without colour vision: up = circle, degraded = diamond, out of credit =
  // square, down = cross.
  function blipShape(status, cx, cy, color) {
    var x = Number(cx), y = Number(cy);
    if (status === "degraded") {
      return "<path d='M" + x + " " + (y - 4.2) + "L" + (x + 4.2) + " " + y + "L" + x + " " + (y + 4.2) + "L" + (x - 4.2) + " " + y + "Z' fill='" + color + "'/>";
    }
    if (status === "out_of_credit") {
      return "<rect x='" + (x - 3.2).toFixed(2) + "' y='" + (y - 3.2).toFixed(2) + "' width='6.4' height='6.4' fill='" + color + "'/>";
    }
    if (status === "down") {
      return "<path d='M" + (x - 3.4) + " " + (y - 3.4) + "L" + (x + 3.4) + " " + (y + 3.4) + "M" + (x + 3.4) + " " + (y - 3.4) + "L" + (x - 3.4) + " " + (y + 3.4) + "' stroke='" + color + "' stroke-width='2' stroke-linecap='round'/>";
    }
    return "<circle cx='" + cx + "' cy='" + cy + "' r='3' fill='" + color + "'/>";
  }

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
          blipShape(lane.status, cx, cy, colorVar) +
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
      ? "<div class='empty-state'>No swaps yet. Heimdall records one each time it moves a lane to another model.</div>"
      : swaps.map(function (swap) {
        return "<div class='swap-row'><time title='" + escapeHtml(formatResetAt(swap.recordedAt)) + "'>" + escapeHtml(relativeTime(swap.recordedAt)) + "</time>" +
          "<span class='swap-text'>" + escapeHtml(swap.laneId) + ": " +
          escapeHtml(swap.event) + " " + escapeHtml(swap.fromModel) + " -> " + escapeHtml(swap.toModel) +
          (swap.cause ? " (" + escapeHtml(swap.cause) + ")" : "") + "</span></div>";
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
      return "<div class='machine-head'>" + head + "</div>" +
        "<div class='table-wrap'><table><thead><tr><th>Worker</th><th>Lane</th><th>Provider / account</th><th>Runtime / model</th><th>Lane status</th>" +
        "<th>Running / allowed / capacity</th><th>Reset at</th><th>State</th></tr></thead><tbody>" + rows + "</tbody></table></div>";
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

  var SUMMARY_ORDER = [
    { key: "up", label: "up", color: "--hd-status-up" },
    { key: "degraded", label: "degraded", color: "--hd-status-degraded" },
    { key: "out_of_credit", label: "out of credit", color: "--hd-status-credit" },
    { key: "down", label: "down", color: "--hd-status-down" },
    { key: "no-signal", label: "no signal", color: "--hd-status-off" }
  ];

  // Counts are numbers and labels are fixed strings, so this markup carries no lane data.
  function renderSummary(lanes) {
    var counts = {};
    (lanes || []).forEach(function (lane) {
      var key = hasNoSignal(lane) ? "no-signal" : lane.status;
      counts[key] = (counts[key] || 0) + 1;
    });
    var total = (lanes || []).length;
    document.getElementById("lane-summary").innerHTML = SUMMARY_ORDER.map(function (item) {
      var n = counts[item.key] || 0;
      var pressed = laneFilter === item.key;
      return "<button type='button' class='summary-tile' data-filter='" + item.key + "' aria-pressed='" + pressed + "'" +
        (n === 0 && !pressed ? " disabled" : "") + " data-zero='" + (n === 0) + "' title='Show only " + item.label + " lanes'>" +
        "<span class='swatch' style='background:var(" + item.color + ")'></span>" +
        "<span><span class='num'>" + n + "</span> <span class='lbl'>" + item.label + "</span></span></button>";
    }).join("");
    setLiveDetail(total ? (counts.up || 0) + "/" + total + " up" : "no lanes");
  }

  var pendingLanes = null;
  var laneFilter = null;
  var lastStatusByLane = {};
  function effectiveStatusOf(lane) { return hasNoSignal(lane) ? "no-signal" : lane.status; }
  function filterNote(shown, total) {
    var item = SUMMARY_ORDER.filter(function (it) { return it.key === laneFilter; })[0];
    return "<p class='filter-note' role='status'>Showing " + shown + " of " + total + " lanes: " + escapeHtml(item ? item.label : laneFilter) +
      ". <button type='button' class='btn-link' data-clear-filter='1'>Show all</button></p>";
  }
  function render(lanes) {
    lastLanes = lanes;
    var root = document.getElementById("root");
    renderFleetScope(lanes);
    renderSummary(lanes);
    // Never rebuild the table under an operator who is typing in it (a live
    // status change would wipe the field); render once focus leaves.
    var active = document.activeElement;
    if (active && /^(INPUT|SELECT|TEXTAREA)$/.test(String(active.tagName)) && root.contains(active) === true) {
      pendingLanes = lanes;
      return;
    }
    pendingLanes = null;
    if (!lanes || lanes.length === 0) {
      root.innerHTML = "<div class='empty-state' style='padding:24px 20px;'><strong>No lanes declared yet.</strong> Add one with <em>Add lane</em>, or declare lanes in <code>.env</code> and restart Heimdall. Getting Started in the <a href='/docs'>docs</a> walks through it.</div>";
      return;
    }
    var openLanes = [];
    var open = root.querySelectorAll ? root.querySelectorAll("details[open][data-manage-lane]") : [];
    for (var i = 0; i < open.length; i++) openLanes.push(open[i].getAttribute("data-manage-lane"));
    var changed = [];
    lanes.forEach(function (lane) {
      var now = effectiveStatusOf(lane);
      var before = lastStatusByLane[lane.lane_id];
      if (before && before !== now) changed.push(lane.lane_id);
      lastStatusByLane[lane.lane_id] = now;
    });
    var shown = laneFilter ? lanes.filter(function (lane) { return effectiveStatusOf(lane) === laneFilter; }) : lanes;
    var note = laneFilter ? filterNote(shown.length, lanes.length) : "";
    if (shown.length === 0) {
      root.innerHTML = note + "<div class='empty-state' style='padding:16px 20px;'>No lanes match this filter right now.</div>";
      return;
    }
    var rows = groupLanesByCredential(shown);
    root.innerHTML = note +
      "<table class='lanes-table'>" +
      "<thead><tr>" +
      "<th scope='col'>Lane</th><th scope='col'>Model</th><th scope='col'>Status</th><th scope='col'>Resets</th>" +
      "<th scope='col'>Headroom</th><th scope='col'>Token</th><th scope='col'>Override</th><th scope='col'><span class='sr-only'>Manage</span></th>" +
      "</tr></thead>" +
      "<tbody>" + rows + "</tbody>" +
      "</table>";
    openLanes.forEach(function (laneId) {
      var details = root.querySelector("details[data-manage-lane='" + CSS.escape(laneId) + "']");
      if (details) details.open = true;
    });
    // A lane whose status actually changed gets one short highlight on its
    // status cell (CSS removes it under prefers-reduced-motion).
    changed.forEach(function (laneId) {
      var details = root.querySelector("details[data-manage-lane='" + CSS.escape(laneId) + "']");
      var row = details && details.closest ? details.closest("tr") : null;
      var cell = row ? row.querySelector("td[data-status]") : null;
      if (cell && cell.classList) cell.classList.add("status-changed");
    });
  }

  document.getElementById("lane-summary").addEventListener("click", function (event) {
    var tile = event.target.closest("button[data-filter]");
    if (!tile) return;
    var key = tile.getAttribute("data-filter");
    laneFilter = laneFilter === key ? null : key;
    if (lastLanes) render(lastLanes);
  });
  document.getElementById("root").addEventListener("click", function (event) {
    if (!event.target.closest("button[data-clear-filter]")) return;
    laneFilter = null;
    if (lastLanes) render(lastLanes);
    var tile = document.querySelector("#lane-summary button");
    if (tile && typeof tile.focus === "function") tile.focus();
  });

  document.getElementById("root").addEventListener("focusout", function () {
    if (pendingLanes) setTimeout(function () { if (pendingLanes) render(pendingLanes); }, 0);
  });

  // Live status pill in the top bar: SSE connected, polling fallback, or offline.
  var liveState = "connecting";
  var liveDetail = "";
  function setLive(state) {
    liveState = state;
    paintLive();
  }
  function setLiveDetail(detail) {
    liveDetail = detail;
    paintLive();
  }
  function paintLive() {
    var pill = document.getElementById("live-indicator");
    if (!pill) return;
    pill.setAttribute("data-state", liveState);
    var label = { connecting: "Connecting", live: "Live", polling: "Polling every 5s", offline: "Offline" }[liveState] || liveState;
    document.getElementById("live-text").textContent = label + (liveDetail ? " · " + liveDetail : "");
  }

  // PANT-827: event-driven refresh. GET /events (SSE) pushes
  // lane.status_changed only when a lane actually changes; each event (and
  // each (re)connect, to catch anything missed while disconnected)
  // re-fetches GET /lanes. The old 5s poll survives only as a fallback when
  // SSE is unavailable or the stream is given up on.
  var fallbackPollTimer = null;
  function startFallbackPoll() {
    setLive("polling");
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
      setLive("live");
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
        setLive("offline");
        root.innerHTML = "<div class='empty-state' style='padding:24px 20px;'><strong>Cannot reach Heimdall.</strong> " + escapeHtml(err) +
          ". Check that the service is running, then <a href='/'>reload</a>.</div>";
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
        .then(function (res) {
          if (res && res.ok === false) {
            overrideBtn.disabled = false;
            return failureText(res).then(function (why) { showToast("Couldn't set " + laneId + " to " + state + ": " + why, "error"); });
          }
          showToast(laneId + (state === "auto" ? " is back on automatic sensing" : " is now forced " + (state === "enabled" ? "on" : "off")));
          return poll();
        })
        .catch(function (err) {
          overrideBtn.disabled = false;
          showToast("Couldn't reach Heimdall to change " + laneId + ": " + err, "error");
        });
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
        .then(function (res) {
          if (res && res.ok === false) {
            modelBtn.disabled = false;
            return failureText(res).then(function (why) { showToast("Couldn't change " + modelId + " on " + modelLaneId + ": " + why, "error"); });
          }
          return poll();
        })
        .catch(function (err) {
          modelBtn.disabled = false;
          showToast("Couldn't reach Heimdall to change " + modelId + ": " + err, "error");
        });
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
      var input = document.querySelector('input[data-reset-input][data-lane="' + CSS.escape(saveLaneId) + '"]');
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
    openAddLane();
    form.provider.value = button.getAttribute("data-use-provider");
    form.model.value = button.getAttribute("data-use-model");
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
    var html = "<h3>Sensing</h3><div class='table-wrap'><table><thead><tr><th>Lane</th><th>Probes</th><th>Last probe</th>" +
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
    html += "</tbody></table></div>";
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
    var html = renderSensingSummary(parsed) + "<details class='disclosure'><summary>All metrics (" + rows.length + " series)</summary>" +
      "<div class='table-wrap'><table><thead><tr><th>Metric</th><th>Labels</th><th>Value</th></tr></thead><tbody>";
    rows.forEach(function (row) {
      html +=
        "<tr><td>" + escapeHtml(row.name) + "</td><td>" + escapeHtml(row.labels) +
        "</td><td>" + escapeHtml(row.value) + "</td></tr>";
    });
    html += "</tbody></table></div></details>";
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
  var THEME_LABELS = { "mission-control": "Mission Control", "system": "Match system", "harbor-watch": "Harbor Watch", "terminal": "Terminal" };

  function renderThemePicker(data) {
    var picker = document.getElementById("theme-picker");
    picker.innerHTML = data.available
      .map(function (name) {
        var activeClass = name === data.active ? " active" : "";
        return "<button type='button' aria-pressed='" + (name === data.active) + "' class='theme-option" + activeClass + "' data-theme-choice='" +
          escapeHtml(name) + "'>" + escapeHtml(THEME_LABELS[name] || name) + "</button>";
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
    var rect = btn.getBoundingClientRect();
    var x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
    fetch("/theme", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ theme: theme })
    })
      .then(function (res) {
        return res.json().then(function (body) { return { ok: res.ok, status: res.status, body: body || {} }; },
          function () { return { ok: res.ok, status: res.status, body: {} }; });
      })
      .then(function (reply) {
        var result = reply.body;
        if (!reply.ok || !result.active) {
          showToast("Couldn't change the theme: " + (result.error || result.message || "HTTP " + reply.status), "error");
          return;
        }
        // Applied immediately, client-side -- no reload needed. Mission
        // Control needs the attribute REMOVED, not set to
        // "mission-control" (the CSS's bare :root already IS Mission
        // Control; a stray [data-theme="mission-control"] selector doesn't
        // even exist, so setting it would just silently do nothing wrong,
        // but removing it matches how the server-rendered HTML itself
        // decides whether to emit the attribute at all).
        var apply = function () {
          if (result.active === "mission-control") {
            document.documentElement.removeAttribute("data-theme");
          } else {
            document.documentElement.setAttribute("data-theme", result.active);
          }
          renderThemePicker({ active: result.active, available: Object.keys(THEME_LABELS) });
        };
        // A circular wipe from the pressed button (View Transitions); a plain
        // swap when unsupported or when the operator prefers reduced motion.
        if (typeof document.startViewTransition !== "function" || prefersReducedMotion()) { apply(); return; }
        var root = document.documentElement;
        root.classList.add("theme-wipe");
        var transition = document.startViewTransition(apply);
        transition.ready.then(function () {
          var r = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
          root.animate(
            { clipPath: ["circle(0px at " + x + "px " + y + "px)", "circle(" + r + "px at " + x + "px " + y + "px)"] },
            { duration: 460, easing: "cubic-bezier(0.2, 0, 0, 1)", pseudoElement: "::view-transition-new(root)" }
          );
        });
        transition.finished.then(function () { root.classList.remove("theme-wipe"); });
      })
      .catch(function (err) { showToast("Couldn't reach Heimdall to change the theme: " + err, "error"); });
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
      .then(function (res) {
        return res.json().then(function (body) { return { ok: res.ok, status: res.status, body: body || {} }; },
          function () { return { ok: res.ok, status: res.status, body: {} }; });
      })
      .then(function (reply) {
        var result = reply.body;
        if (!reply.ok || !result.active) {
          showToast("Couldn't change the app icon: " + (result.error || result.message || "HTTP " + reply.status), "error");
          return;
        }
        renderIconPicker({ active: result.active, available: Object.keys(ICON_LABELS) });
        // hdl-desktop-icon-settings: honest about the real Tauri v2/macOS
        // limitation -- there is no supported way to swap a running app's
        // Dock icon at runtime (confirmed via multiple open Tauri GitHub
        // issues, not assumed). The tray icon DOES update live on next
        // launch/refresh; the Dock icon needs an actual rebuild, same
        // "restart_required" pattern the Add lane form already uses.
        document.getElementById("icon-settings-note").textContent =
          "Preference saved. Tray icon updates next time you launch Heimdall; Dock icon needs a rebuild: cd app && cargo tauri build";
      })
      .catch(function (err) { showToast("Couldn't reach Heimdall to change the app icon: " + err, "error"); });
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
      return "<button type='button' aria-pressed='" + (preset.policy === active) + "' class='theme-option" + activeClass + "' data-backoff-preset='" +
        escapeHtml(preset.policy) + "'><strong>" + escapeHtml(preset.label) + (preset.policy === active ? " (active)" : "") + "</strong><span>" +
        escapeHtml(preset.description) + "</span></button>";
    }).join("");
    document.getElementById("backoff-preset-descriptions").innerHTML = "";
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

  // Advanced values (levelCap / multiplier / ceilingMs) sit in a native
  // <details id="backoff-advanced"> now: no toggle script needed.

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

  // Per-provider override — eight known providers (claude, codex, gemini,
  // kimi, openrouter, subq, grok, ollama), each independently GET/POST-able via
  // /backoff-policy/override/:provider (hdl-bp-05). "effective" is the
  // resolved override-or-global policy this provider's lanes actually use
  // right now, so the row never needs a second request to be meaningful.
  var BACKOFF_OVERRIDE_PROVIDERS = ["claude", "codex", "gemini", "kimi", "openrouter", "subq", "grok", "ollama"];

  function renderBackoffProviderOverrides(rows) {
    var html = "<table><thead><tr><th>Provider</th><th>Effective</th><th>Override</th></tr></thead><tbody>";
    rows.forEach(function (row) {
      var options = "<option value=''>use global</option>" + Object.keys(BACKOFF_POLICY_LABELS).map(function (policy) {
        var selected = row.override === policy ? " selected" : "";
        return "<option value=\\"" + policy + "\\"" + selected + ">" + BACKOFF_POLICY_LABELS[policy] + "</option>";
      }).join("");
      var effectiveLabel = BACKOFF_POLICY_LABELS[row.effective] || row.effective;
      var manualBadge = row.override ? "<span class=\\"override-badge\\">manual</span>" : "";
      html +=
        "<tr><td>" + escapeHtml(row.provider) + "</td>" +
        "<td>" + escapeHtml(effectiveLabel) + manualBadge + "</td>" +
        "<td><select aria-label='Backoff override for " + escapeHtml(row.provider) + "' data-provider-select='1' data-provider='" + escapeHtml(row.provider) + "'>" + options + "</select> " +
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

  // Add lane lives in a dialog, opened from the Lanes and Models headers and
  // by a model's "Create route" button.
  function openAddLane() {
    var dialog = document.getElementById("add-lane-dialog");
    if (dialog && typeof dialog.showModal === "function" && dialog.open !== true) dialog.showModal();
    // The token always opens masked, whatever it was left as last time.
    var secretToggle = dialog && dialog.querySelector ? dialog.querySelector("[data-toggle-secret]") : null;
    if (secretToggle && secretToggle.getAttribute("aria-pressed") === "true") secretToggle.click();
  }
  function closeAddLane() {
    var dialog = document.getElementById("add-lane-dialog");
    if (dialog && typeof dialog.close === "function") dialog.close();
  }
  document.addEventListener("click", function (event) {
    var target = event.target;
    if (!target || typeof target.closest !== "function") return;
    if (target.closest("[data-open-add-lane]")) {
      openAddLane();
      var form = document.getElementById("add-lane-form");
      if (form && form.lane_id) form.lane_id.focus();
      return;
    }
    var secretToggle = target.closest("[data-toggle-secret]");
    if (secretToggle) {
      var secretInput = secretToggle.parentNode.querySelector("input");
      var show = secretInput.type === "password";
      secretInput.type = show ? "text" : "password";
      secretToggle.textContent = show ? "Hide" : "Show";
      secretToggle.setAttribute("aria-pressed", String(show));
      secretToggle.setAttribute("aria-label", show ? "Hide token" : "Show token");
      return;
    }
    if (target.closest("[data-close-add-lane]")) {
      closeAddLane();
      return;
    }
    // Client-side view switch for the top-bar links (each view also has a
    // real URL the server renders, so reload and deep links work).
    var link = target.closest("a[data-view-link]");
    if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button) return;
    event.preventDefault();
    switchView(link.getAttribute("data-view-link"), true);
  });

  var VIEW_TITLES = { lanes: "Lanes", fleet: "Fleet", models: "Models", routing: "Routing", settings: "Settings" };
  function viewPath(view) { return view === "lanes" ? "/" : "/dashboard/" + view; }
  function viewFromPath(pathname) {
    var match = /^\\/dashboard\\/([a-z]+)\\/?$/.exec(String(pathname || ""));
    return match && VIEW_TITLES[match[1]] ? match[1] : "lanes";
  }
  function showView(view, push) {
    var sections = document.querySelectorAll("main > section.view");
    for (var i = 0; i < sections.length; i++) sections[i].hidden = sections[i].getAttribute("data-view") !== view;
    var links = document.querySelectorAll("a[data-view-link]");
    for (var j = 0; j < links.length; j++) {
      if (links[j].getAttribute("data-view-link") === view) links[j].setAttribute("aria-current", "page");
      else links[j].removeAttribute("aria-current");
    }
    document.body.setAttribute("data-view", view);
    document.title = VIEW_TITLES[view] + " · Heimdall";
    if (push) window.history.pushState({ view: view }, "", viewPath(view));
  }
  function switchView(view, push) {
    if (!VIEW_TITLES[view]) view = "lanes";
    if (typeof document.startViewTransition === "function" && !prefersReducedMotion()) {
      document.startViewTransition(function () { showView(view, push); });
    } else {
      showView(view, push);
    }
    window.scrollTo(0, 0);
    var main = document.getElementById("main");
    if (main && typeof main.focus === "function") main.focus({ preventScroll: true });
  }
  window.addEventListener("popstate", function () {
    switchView(viewFromPath(window.location && window.location.pathname), false);
  });

  // Keyboard: g then l / f / m / r / s jumps between views (ignored while typing).
  var VIEW_KEYS = { l: "lanes", f: "fleet", m: "models", r: "routing", s: "settings" };
  var gPressedAt = 0;
  document.addEventListener("keydown", function (event) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    var t = event.target;
    if (t && (/^(INPUT|SELECT|TEXTAREA)$/.test(String(t.tagName)) || t.isContentEditable === true)) return;
    if (event.key === "g") { gPressedAt = Date.now(); return; }
    var view = VIEW_KEYS[event.key];
    var armed = gPressedAt && Date.now() - gPressedAt < 1500;
    gPressedAt = 0;
    if (view && armed) {
      event.preventDefault();
      switchView(view, true);
    }
  });

  // Fleet scope sweep: runs only while the radar is on screen and the tab is visible.
  var scopeStage = document.getElementById("scope-stage");
  var scopeOnScreen = true;
  function paintScopePause() {
    if (scopeStage && scopeStage.classList) scopeStage.classList.toggle("scope-paused", !scopeOnScreen || document.hidden === true);
  }
  if (typeof IntersectionObserver === "function" && scopeStage) {
    new IntersectionObserver(function (entries) {
      scopeOnScreen = entries[entries.length - 1].isIntersecting;
      paintScopePause();
    }).observe(scopeStage);
  }
  document.addEventListener("visibilitychange", paintScopePause);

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
