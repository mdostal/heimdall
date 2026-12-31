// Shared chrome for every page the service renders (dashboard views and the
// in-app docs): design tokens, base styles, the top bar with the brand mark,
// and the view routing helpers. One source, so the docs viewer can't drift
// from the dashboard's theme or navigation again.

import { themeCss, SELECTABLE_THEMES } from "./design-tokens.js";
import { BRAND_MARK_SVG, FAVICON_DATA_URI } from "./brand-mark.js";

export const KNOWN_THEMES: readonly string[] = SELECTABLE_THEMES;

/** Validated data-theme attribute ("" for the default, Mission Control). */
export function themeAttribute(activeTheme: string): string {
  const safe = KNOWN_THEMES.includes(activeTheme) ? activeTheme : "mission-control";
  return safe !== "mission-control" ? ` data-theme="${safe}"` : "";
}

// UI overhaul (ui-overhaul-1218): the one long dashboard page became five
// views, each with its own URL so it can be bookmarked, reloaded and linked.
export const DASHBOARD_VIEWS = ["lanes", "fleet", "models", "routing", "settings"] as const;
export type DashboardView = (typeof DASHBOARD_VIEWS)[number];

export const VIEW_LABELS: Record<DashboardView, string> = {
  lanes: "Lanes",
  fleet: "Fleet",
  models: "Models",
  routing: "Routing",
  settings: "Settings",
};

export function dashboardViewPath(view: DashboardView): string {
  return view === "lanes" ? "/" : `/dashboard/${view}`;
}

/** Resolves a request path to a dashboard view, or null when it isn't one. */
export function dashboardViewForPath(pathname: string): DashboardView | null {
  if (pathname === "/" || pathname === "/dashboard" || pathname === "/dashboard/") return "lanes";
  const match = pathname.match(/^\/dashboard\/([a-z]+)\/?$/);
  if (!match) return null;
  return (DASHBOARD_VIEWS as readonly string[]).includes(match[1]) ? (match[1] as DashboardView) : null;
}

export const FAVICON_LINK = `<link rel="icon" type="image/svg+xml" href="${FAVICON_DATA_URI}">`;

export const SHELL_CSS = `
  ${themeCss()}
  :root { --hd-mark-lane: #5b84ff; --hd-topbar-h: 56px; }
  :root[data-theme="harbor-watch"] { --hd-mark-lane: #2452cc; }
  @media (prefers-color-scheme: light) { :root[data-theme="system"] { --hd-mark-lane: #2452cc; } }

  *, *::before, *::after { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body {
    font-family: var(--hd-font-ui);
    font-size: var(--hd-fs-md);
    line-height: 1.5;
    background: var(--hd-bg);
    color: var(--hd-text);
    margin: 0;
  }
  [hidden] { display: none !important; }
  code { font-family: var(--hd-font-mono); font-size: max(0.75rem, 0.92em); }
  a { color: var(--hd-accent); text-underline-offset: 2px; }
  a:hover { color: var(--hd-accent-strong); }
  :focus-visible { outline: 2px solid var(--hd-accent); outline-offset: 2px; border-radius: 2px; }
  .skip-link {
    position: absolute; left: var(--hd-space-3); top: -48px; z-index: 50;
    background: var(--hd-accent-fill); color: var(--hd-on-accent-fill);
    padding: var(--hd-space-2) var(--hd-space-3); border-radius: var(--hd-radius);
  }
  .skip-link:focus { top: var(--hd-space-2); }

  /* ---------- Top bar ---------- */
  .topbar {
    position: sticky; top: 0; z-index: 20;
    background: color-mix(in srgb, var(--hd-bg) 88%, transparent);
    backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--hd-border);
  }
  .topbar-inner {
    max-width: 1240px; margin: 0 auto; padding: 0 var(--hd-space-5);
    min-height: var(--hd-topbar-h);
    display: flex; align-items: center; gap: var(--hd-space-5);
  }
  .brand {
    display: inline-flex; align-items: center; gap: var(--hd-space-2);
    color: var(--hd-text); text-decoration: none; font-weight: 700; font-size: var(--hd-fs-base);
    letter-spacing: -0.01em; flex: none;
  }
  .brand:hover { color: var(--hd-text); }
  .viewnav { display: flex; gap: var(--hd-space-1); flex: 1 1 auto; min-width: 0; }
  .viewnav a {
    color: var(--hd-text-muted); text-decoration: none; font-weight: 500;
    padding: 6px 12px; border-radius: 999px; white-space: nowrap;
  }
  .viewnav a:hover { color: var(--hd-text); background: var(--hd-surface-2); }
  .viewnav a[aria-current="page"] { color: var(--hd-text); background: var(--hd-accent-soft); box-shadow: inset 0 0 0 1px var(--hd-border-strong); }
  .topbar-end { display: flex; align-items: center; gap: var(--hd-space-4); flex: none; }
  .topbar-link { display: inline-flex; align-items: center; min-height: 24px; color: var(--hd-text-muted); text-decoration: none; font-weight: 500; }
  .topbar-link:hover { color: var(--hd-text); }
  .live-pill {
    display: inline-flex; align-items: center; gap: 6px; font-size: var(--hd-fs-sm);
    color: var(--hd-text-muted); white-space: nowrap;
  }
  .live-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--hd-status-off); display: inline-block; }
  .live-pill[data-state="live"] .live-dot { background: var(--hd-status-up); box-shadow: 0 0 0 3px var(--hd-status-up-bg); }
  .live-pill[data-state="polling"] .live-dot { background: var(--hd-status-degraded); }
  .live-pill[data-state="offline"] .live-dot { background: var(--hd-status-down); }

  @media (max-width: 760px) {
    .topbar-inner { flex-wrap: wrap; gap: 0 var(--hd-space-3); padding: 0 var(--hd-space-4); }
    .brand { min-height: 48px; }
    .topbar-end { margin-left: auto; }
    .viewnav { order: 3; flex-basis: 100%; overflow-x: auto; padding-bottom: var(--hd-space-2); scrollbar-width: none; }
    .viewnav a { padding: 8px 12px; }
  }
  @media (pointer: coarse), (max-width: 760px) {
    .viewnav a, .topbar-link, .skip-link { min-height: 44px; min-width: 44px; display: inline-flex; align-items: center; }
  }
`;

/** The top bar: brand, the five dashboard views, live status and Docs. */
export function renderTopbar(current: DashboardView | "docs"): string {
  const links = DASHBOARD_VIEWS.map((name) => {
    const here = name === current ? ' aria-current="page"' : "";
    return `<a href="${dashboardViewPath(name)}" data-view-link="${name}"${here}>${VIEW_LABELS[name]}</a>`;
  }).join("");
  const docsHere = current === "docs" ? ' aria-current="page"' : "";
  const live = current === "docs"
    ? ""
    : `<span class="live-pill" id="live-indicator" data-state="connecting" role="status"><i class="live-dot" aria-hidden="true"></i><span id="live-text">Connecting</span></span>`;
  return `<a class="skip-link" href="#main">Skip to content</a>
  <header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="/">${BRAND_MARK_SVG}<span>Heimdall</span></a>
      <nav class="viewnav" aria-label="Dashboard">${links}</nav>
      <div class="topbar-end">
        ${live}
        <a class="topbar-link" href="/docs"${docsHere}>Docs</a>
      </div>
    </div>
  </header>`;
}
