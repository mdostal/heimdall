// In-app docs + diagram viewer (hdl-docs-viewer) — "see and navigate the docs
// and work with the diagrams" from inside the running service itself, not
// just on GitHub/GitHub Pages. Same "no build step" philosophy as
// dashboard.ts: markdown is rendered server-side (marked), Mermaid diagrams
// are rendered client-side against a locally-vendored copy of mermaid.js
// (served from node_modules at request time — no CDN, no network call, same
// "no external network calls" principle the dashboard already holds to).
//
// The doc list is a fixed, explicit manifest — not a live directory scan —
// so GET /docs/:slug can validate against a known-safe allowlist instead of
// reading an arbitrary caller-supplied path off disk.

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { marked, type Tokens } from "marked";
import { FAVICON_LINK, SHELL_CSS, renderTopbar, themeAttribute } from "./shell.js";

export interface DocEntry {
  slug: string;
  title: string;
  /** Relative to the repo root. */
  path: string;
}

// hdl-docs-viewer: the explicit, known-safe doc manifest. Add a new entry
// here when a new docs/*.md file is meant to be browsable in-app — this is
// the one seam, mirroring routing-strategies/registry.ts's "add a file,
// register it here, touch nothing else" pattern.
export const DOC_ENTRIES: readonly DocEntry[] = [
  { slug: "index", title: "Overview", path: "docs/overview.md" },
  { slug: "vision", title: "Vision & Roadmap", path: "docs/vision.md" },
  { slug: "architecture", title: "Architecture", path: "docs/architecture.md" },
  { slug: "north-star", title: "North Star", path: "docs/north-star.md" },
  { slug: "heimdall-role-and-actuation", title: "Role & Actuation", path: "docs/heimdall-role-and-actuation.md" },
  { slug: "scheduler-constraints", title: "Scheduler Constraints", path: "docs/scheduler-constraints.md" },
  { slug: "security", title: "Security", path: "docs/security.md" },
  { slug: "token-rotation-setup", title: "Token Rotation Setup", path: "docs/ops/token-rotation-setup.md" },
  { slug: "dec-429-corroboration", title: "DEC: 429 Corroboration", path: "docs/decisions/DEC-hdl-429-corroboration.md" },
  { slug: "dec-local-build-verification", title: "DEC: Local Build Verification", path: "docs/decisions/DEC-hdl-local-build-verification.md" },
  { slug: "dec-portunus-deferral", title: "DEC: Portunus Deferral", path: "docs/decisions/DEC-hdl-portunus-deferral.md" },
  { slug: "dec-reason-aware-recovery", title: "DEC: Reason-Aware Recovery", path: "docs/decisions/DEC-hdl-reason-aware-recovery.md" },
  { slug: "dec-role-actuation", title: "DEC: Role & Actuation", path: "docs/decisions/DEC-hdl-role-actuation.md" },
  { slug: "dec-scheduler-backend", title: "DEC: Scheduler Backend", path: "docs/decisions/DEC-hdl-scheduler-backend.md" },
  { slug: "client-checkin-out", title: "Client Check-in/out", path: "docs/decisions/client-checkin-out.md" },
];

function getDocBySlug(slug: string): DocEntry | null {
  return DOC_ENTRIES.find((doc) => doc.slug === slug) ?? null;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

// hdl-docs-viewer: routes fenced ```mermaid blocks to a <pre class="mermaid">
// element mermaid.js's startOnLoad picks up automatically; every other
// fenced language renders as an ordinary escaped <pre><code> block.
const docRenderer = {
  code({ text, lang }: Tokens.Code): string {
    if (lang === "mermaid") {
      return `<pre class="mermaid">${escapeHtml(text)}</pre>`;
    }
    const langClass = lang ? ` class="language-${escapeHtml(lang)}"` : "";
    return `<pre><code${langClass}>${escapeHtml(text)}</code></pre>`;
  },
};
marked.use({ renderer: docRenderer });

/** Reads and renders one doc's markdown to HTML. Returns null if the file genuinely isn't on disk (never throws). */
export function renderDocMarkdown(doc: DocEntry, repoRoot: string): string | null {
  const fullPath = join(repoRoot, doc.path);
  if (!existsSync(fullPath)) return null;
  const raw = readFileSync(fullPath, "utf8");
  return marked.parse(raw, { async: false }) as string;
}

// ui-overhaul-1218: the docs share the dashboard's tokens, top bar and the
// operator's chosen theme (they used to be an unstyled page whose default
// link colours failed contrast in dark mode).
const PAGE_STYLE = `
  ${SHELL_CSS}
  .docs-layout { max-width: 1240px; margin: 0 auto; display: grid; grid-template-columns: 240px minmax(0, 1fr); gap: var(--hd-space-6); padding: var(--hd-space-5); }
  .docs-nav { position: sticky; top: calc(var(--hd-topbar-h) + var(--hd-space-4)); align-self: start; max-height: calc(100vh - 96px); overflow-y: auto; }
  .docs-nav h2 { font-size: var(--hd-fs-xs); text-transform: uppercase; letter-spacing: 0.06em; color: var(--hd-text-muted); margin: 0 0 var(--hd-space-2); }
  .docs-nav ul { list-style: none; margin: 0 0 var(--hd-space-5); padding: 0; }
  .docs-nav a { display: block; padding: 6px 10px; border-radius: var(--hd-radius); color: var(--hd-text-muted); text-decoration: none; font-size: var(--hd-fs-sm); }
  .docs-nav a:hover { color: var(--hd-text); background: var(--hd-surface-2); }
  .docs-nav a[aria-current="page"] { color: var(--hd-text); background: var(--hd-accent-soft); font-weight: 600; }
  .doc { line-height: 1.65; max-width: 78ch; min-width: 0; }
  .doc h1 { font-family: var(--hd-font-display); font-size: var(--hd-fs-2xl); line-height: 1.2; margin: 0 0 var(--hd-space-4); }
  .doc h2 { font-family: var(--hd-font-display); font-size: var(--hd-fs-lg); margin: var(--hd-space-6) 0 var(--hd-space-3); }
  .doc h3 { font-size: var(--hd-fs-base); margin: var(--hd-space-5) 0 var(--hd-space-2); }
  .doc pre { background: var(--hd-surface); border: 1px solid var(--hd-border); padding: 0.9rem 1rem; border-radius: var(--hd-radius); overflow-x: auto; }
  .doc pre.mermaid { background: transparent; border: 0; text-align: center; }
  .doc code { font-family: var(--hd-font-mono); font-size: 0.88em; }
  .doc :not(pre) > code { background: var(--hd-surface-2); padding: 0.1em 0.35em; border-radius: 4px; }
  .doc table { border-collapse: collapse; width: 100%; margin: 1rem 0; display: block; overflow-x: auto; }
  .doc th, .doc td { text-align: left; padding: 0.45rem 0.75rem; border-bottom: 1px solid var(--hd-border); font-size: var(--hd-fs-sm); }
  .doc blockquote { border-left: 3px solid var(--hd-accent); margin: 0 0 1rem; padding: 0.1rem 1rem; color: var(--hd-text-muted); }
  .doc-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: var(--hd-space-3); padding: 0; list-style: none; }
  .doc-cards a { display: block; padding: var(--hd-space-3) var(--hd-space-4); border: 1px solid var(--hd-border); border-radius: calc(var(--hd-radius) * 2); background: var(--hd-surface); text-decoration: none; color: var(--hd-text); font-weight: 600; }
  .doc-cards a:hover { border-color: var(--hd-accent); }
  .doc-cards span { display: block; font-weight: 400; color: var(--hd-text-muted); font-size: var(--hd-fs-sm); }
  @media (max-width: 760px) {
    .docs-layout { grid-template-columns: minmax(0, 1fr); padding: var(--hd-space-4); gap: var(--hd-space-3); }
    .docs-nav { position: static; max-height: none; }
    .docs-nav details > summary { cursor: pointer; font-weight: 600; padding: var(--hd-space-2) 0; min-height: 44px; display: flex; align-items: center; }
  }
`;

const GROUPS: { title: string; match: (doc: DocEntry) => boolean }[] = [
  { title: "Guides", match: (doc) => !doc.slug.startsWith("dec-") && doc.slug !== "client-checkin-out" },
  { title: "Decision records", match: (doc) => doc.slug.startsWith("dec-") || doc.slug === "client-checkin-out" },
];

function docsNav(currentSlug: string | null): string {
  const groups = GROUPS.map((group) => {
    const items = DOC_ENTRIES.filter(group.match).map((doc) => {
      const here = doc.slug === currentSlug ? ' aria-current="page"' : "";
      return `<li><a href="/docs/${encodeURIComponent(doc.slug)}"${here}>${escapeHtml(doc.title)}</a></li>`;
    }).join("\n");
    return `<h2>${group.title}</h2><ul>${items}</ul>`;
  }).join("\n");
  // On phones the list folds away behind a summary so the page starts with content.
  return `<nav class="docs-nav" aria-label="Documentation"><details open id="docs-nav-details"><summary class="sr-only-desktop">All docs</summary>${groups}</details></nav>
<script>(function(){var d=document.getElementById("docs-nav-details");if(d&&window.matchMedia&&window.matchMedia("(max-width: 760px)").matches)d.open=false;})();</script>`;
}

function docsHead(title: string): string {
  return `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Heimdall</title>
${FAVICON_LINK}
<style>${PAGE_STYLE}
  @media (min-width: 761px) { .sr-only-desktop { display: none; } }
</style>`;
}

export function renderDocsIndexHtml(activeTheme: string = "mission-control"): string {
  const cards = DOC_ENTRIES.filter(GROUPS[0].match).map(
    (doc) => `<li><a href="/docs/${encodeURIComponent(doc.slug)}">${escapeHtml(doc.title)}</a></li>`,
  ).join("\n");
  return `<!doctype html>
<html lang="en"${themeAttribute(activeTheme)}>
<head>
${docsHead("Docs")}
</head>
<body>
${renderTopbar("docs")}
<div class="docs-layout">
${docsNav(null)}
<main id="main" class="doc">
  <h1>Heimdall documentation</h1>
  <p>The same pages that ship in <code>docs/</code>, rendered by this service with live diagrams and no network calls. Start with the overview, or jump to a guide.</p>
  <ul class="doc-cards">${cards}</ul>
  <p><a href="/">Back to the dashboard</a></p>
</main>
</div>
</body>
</html>`;
}

export function renderDocPageHtml(doc: DocEntry, bodyHtml: string, activeTheme: string = "mission-control"): string {
  return `<!doctype html>
<html lang="en"${themeAttribute(activeTheme)}>
<head>
${docsHead(escapeHtml(doc.title))}
</head>
<body>
${renderTopbar("docs")}
<div class="docs-layout">
${docsNav(doc.slug)}
<main id="main" class="doc">
${bodyHtml}
</main>
</div>
<script src="/vendor/mermaid.min.js"></script>
<script>
  if (window.mermaid) {
    var scheme = getComputedStyle(document.documentElement).colorScheme || "";
    mermaid.initialize({ startOnLoad: true, theme: scheme.indexOf("light") === 0 ? "default" : "dark" });
  }
</script>
</body>
</html>`;
}

export { getDocBySlug };
