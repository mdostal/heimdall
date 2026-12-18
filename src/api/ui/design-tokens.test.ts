import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DESIGN_TOKENS, SELECTABLE_THEMES, themeCss } from "./design-tokens.js";

test(".pHive/brand/tokens.json is exactly DESIGN_TOKENS (regenerate it from design-tokens.ts after a change)", () => {
  const onDisk = JSON.parse(readFileSync(new URL("../../../.pHive/brand/tokens.json", import.meta.url), "utf8"));
  assert.deepEqual(onDisk, JSON.parse(JSON.stringify(DESIGN_TOKENS)));
});

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

for (const [name, theme] of Object.entries(DESIGN_TOKENS.theme)) {
  test(`theme ${name}: every text colour meets WCAG AA (4.5:1) on bg, surface and surface-2`, () => {
    const t = theme as unknown as Record<string, { $value: string }>;
    const backgrounds = ["bg", "surface", "surface-2"].map((k) => t[k].$value);
    const texts = ["text", "text-muted", "text-faint", "accent", "accent-strong", "status-up", "status-degraded", "status-credit", "status-down", "status-off"];
    for (const fg of texts) {
      for (const bg of backgrounds) {
        const ratio = contrast(t[fg].$value, bg);
        assert.ok(ratio >= 4.5, `${name}: ${fg} ${t[fg].$value} on ${bg} is ${ratio.toFixed(2)}:1`);
      }
    }
    // Status badges print the page background colour on the status colour.
    for (const status of ["status-up", "status-degraded", "status-credit", "status-down", "status-off"]) {
      assert.ok(contrast(t.bg.$value, t[status].$value) >= 4.5, `${name}: badge text on ${status}`);
    }
    assert.ok(contrast(t["on-accent-fill"].$value, t["accent-fill"].$value) >= 4.5, `${name}: primary button text`);
  });
}

test("themeCss emits every selectable theme, with system following the OS into Daylight", () => {
  const css = themeCss();
  for (const theme of SELECTABLE_THEMES) {
    if (theme === "mission-control" || theme === "system") continue;
    assert.match(css, new RegExp(`:root\\[data-theme="${theme}"\\]`));
  }
  assert.match(css, /@media \(prefers-color-scheme: light\) \{\s*:root\[data-theme="system"\]/);
  assert.match(css, /--hd-bg: #0a1122;/);
});
