// Heimdall design tokens (W3C Design Tokens Community Group format).
//
// The single source for the dashboard's CSS custom properties: themeCss()
// below emits every --hd-* variable the dashboard stylesheet uses, for each
// of the three operator-selectable themes. .pHive/brand/tokens.json is this
// same object serialized (design-tokens.test.ts keeps the two identical), so
// the brand guide, the token preview and the running UI cannot drift apart.
//
// Brand: Ink #101e38, Signal #2452cc, Mint #50ebc3, Ice #f4f7fc (see
// .pHive/brand/brand-system.yaml). Mission Control, the default theme, is the
// brand's dark expression; Harbor Watch and Terminal keep their own
// personalities. Every text/background pair here meets WCAG AA (4.5:1).

type Token = { $type: string; $value: string; $description?: string };
type Group = { [key: string]: Token | Group | string | undefined; $description?: string };

const c = (value: string, description?: string): Token =>
  description ? { $type: "color", $value: value, $description: description } : { $type: "color", $value: value };
const font = (value: string): Token => ({ $type: "fontFamily", $value: value });
const dim = (value: string): Token => ({ $type: "dimension", $value: value });
const shadow = (value: string): Token => ({ $type: "shadow", $value: value });
const duration = (value: string): Token => ({ $type: "duration", $value: value });
const easing = (value: string): Token => ({ $type: "cubicBezier", $value: value });

const UI_FONT = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif';
const MONO_FONT = 'ui-monospace, "SF Mono", "Cascadia Mono", "Roboto Mono", "JetBrains Mono", Menlo, Consolas, monospace';

export const DESIGN_TOKENS = {
  $description: "Heimdall design tokens. Generated from src/api/ui/design-tokens.ts; edit there, not here.",
  color: {
    brand: {
      ink: c("#101e38", "Headings, rails of the mark, navigation on light surfaces"),
      signal: c("#2452cc", "Active routes and primary actions"),
      "signal-bright": c("#7d9bff", "Signal on dark surfaces (links, focus)"),
      mint: c("#50ebc3", "Healthy signal; the lane-change junction in the mark"),
      ice: c("#f4f7fc", "Workspace background on light surfaces"),
    },
  },
  theme: {
    "mission-control": {
      $description: "Default. The brand's dark expression: ink surfaces, signal accent, mint for healthy lanes.",
      "color-scheme": { $type: "string", $value: "dark" },
      bg: c("#0a1122"),
      surface: c("#101a30"),
      "surface-2": c("#16223c"),
      border: c("#22304d"),
      "border-strong": c("#33456b"),
      text: c("#e9eef8"),
      "text-muted": c("#a3b1c9"),
      "text-faint": c("#8c9bb6"),
      accent: c("#7d9bff"),
      "accent-strong": c("#a5b9ff"),
      "accent-soft": c("rgba(91, 132, 255, 0.16)"),
      "accent-fill": c("#2452cc"),
      "on-accent-fill": c("#ffffff"),
      "font-ui": font(UI_FONT),
      "font-mono": font(MONO_FONT),
      "font-display": font(UI_FONT),
      "status-up": c("#50ebc3"),
      "status-up-bg": c("rgba(80, 235, 195, 0.13)"),
      "status-degraded": c("#f2b443"),
      "status-degraded-bg": c("rgba(242, 180, 67, 0.14)"),
      "status-credit": c("#f070b2"),
      "status-credit-bg": c("rgba(240, 112, 178, 0.14)"),
      "status-down": c("#ff7070"),
      "status-down-bg": c("rgba(255, 112, 112, 0.14)"),
      "status-off": c("#8f9db5"),
      "status-off-bg": c("rgba(143, 157, 181, 0.14)"),
      radius: dim("6px"),
      shadow: shadow("0 1px 2px rgba(0, 0, 0, 0.4), 0 8px 24px -16px rgba(0, 0, 0, 0.6)"),
    },
    daylight: {
      $description: "The brand's light expression (Ice, Ink, Signal). Used by the \"system\" theme when the OS asks for light.",
      "color-scheme": { $type: "string", $value: "light" },
      bg: c("#f4f7fc"),
      surface: c("#ffffff"),
      "surface-2": c("#eaf0fa"),
      border: c("#d5deec"),
      "border-strong": c("#b8c5da"),
      text: c("#101e38"),
      "text-muted": c("#475775"),
      "text-faint": c("#5a6a88"),
      accent: c("#2452cc"),
      "accent-strong": c("#1a3c99"),
      "accent-soft": c("#e3eafc"),
      "accent-fill": c("#2452cc"),
      "on-accent-fill": c("#ffffff"),
      "font-ui": font(UI_FONT),
      "font-mono": font(MONO_FONT),
      "font-display": font(UI_FONT),
      "status-up": c("#11795d"),
      "status-up-bg": c("#dcf7ef"),
      "status-degraded": c("#8a5c06"),
      "status-degraded-bg": c("#fbf1de"),
      "status-credit": c("#a8326e"),
      "status-credit-bg": c("#fbe6f1"),
      "status-down": c("#b42318"),
      "status-down-bg": c("#fde8e6"),
      "status-off": c("#5a6a88"),
      "status-off-bg": c("#e9edf4"),
      radius: dim("6px"),
      shadow: shadow("0 1px 2px rgba(16, 30, 56, 0.05), 0 8px 24px -16px rgba(16, 30, 56, 0.18)"),
    },
    "harbor-watch": {
      $description: "Light theme: harbour teal on paper, serif display headings.",
      "color-scheme": { $type: "string", $value: "light" },
      bg: c("#F5F7F6"),
      surface: c("#FFFFFF"),
      "surface-2": c("#EEF2F1"),
      border: c("#DCE4E2"),
      "border-strong": c("#C3CFCC"),
      text: c("#101E22"),
      "text-muted": c("#56676A"),
      "text-faint": c("#5f7073"),
      accent: c("#146B67"),
      "accent-strong": c("#0E4F4C"),
      "accent-soft": c("#E4F1EE"),
      "accent-fill": c("#146B67"),
      "on-accent-fill": c("#ffffff"),
      "font-ui": font('system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif'),
      "font-mono": font('ui-monospace, "SF Mono", "Cascadia Mono", "Roboto Mono", Menlo, Consolas, monospace'),
      "font-display": font('Georgia, "Iowan Old Style", "Palatino Linotype", "Book Antiqua", serif'),
      "status-up": c("#2a7448"),
      "status-up-bg": c("#E4F3E9"),
      "status-degraded": c("#8a5c06"),
      "status-degraded-bg": c("#FBF1DE"),
      "status-credit": c("#8A2E3E"),
      "status-credit-bg": c("#F8E8EA"),
      "status-down": c("#56676A"),
      "status-down-bg": c("#E9EDEC"),
      "status-off": c("#56676A"),
      "status-off-bg": c("#E9EDEC"),
      radius: dim("6px"),
      shadow: shadow("0 1px 2px rgba(16, 30, 34, 0.04), 0 6px 20px -12px rgba(16, 30, 34, 0.10)"),
    },
    terminal: {
      $description: "Monospace everything, warm paper-on-charcoal.",
      "color-scheme": { $type: "string", $value: "dark" },
      bg: c("#12151A"),
      surface: c("#181C22"),
      "surface-2": c("#1F242B"),
      border: c("#2B313A"),
      "border-strong": c("#3a424d"),
      text: c("#E7E4DC"),
      "text-muted": c("#9198A3"),
      "text-faint": c("#8b929d"),
      accent: c("#6FBDB5"),
      "accent-strong": c("#8FD4CC"),
      "accent-soft": c("rgba(111, 189, 181, 0.12)"),
      "accent-fill": c("#2f6f69"),
      "on-accent-fill": c("#ffffff"),
      "font-ui": font('ui-monospace, "JetBrains Mono", "Berkeley Mono", "Cascadia Code", "SF Mono", "IBM Plex Mono", Menlo, Consolas, "Liberation Mono", monospace'),
      "font-mono": font('ui-monospace, "JetBrains Mono", "Berkeley Mono", "Cascadia Code", "SF Mono", "IBM Plex Mono", Menlo, Consolas, "Liberation Mono", monospace'),
      "font-display": font('ui-monospace, "JetBrains Mono", "Berkeley Mono", "Cascadia Code", "SF Mono", "IBM Plex Mono", Menlo, Consolas, "Liberation Mono", monospace'),
      "status-up": c("#5FB88B"),
      "status-up-bg": c("rgba(95, 184, 139, 0.14)"),
      "status-degraded": c("#E0A63D"),
      "status-degraded-bg": c("rgba(224, 166, 61, 0.14)"),
      "status-credit": c("#D9678C"),
      "status-credit-bg": c("rgba(217, 103, 140, 0.14)"),
      "status-down": c("#E06A6A"),
      "status-down-bg": c("rgba(224, 106, 106, 0.14)"),
      "status-off": c("#8D93A0"),
      "status-off-bg": c("rgba(141, 147, 160, 0.14)"),
      radius: dim("2px"),
      shadow: shadow("0 1px 3px rgba(0, 0, 0, 0.35)"),
    },
  },
  space: {
    "1": dim("4px"), "2": dim("8px"), "3": dim("12px"), "4": dim("16px"),
    "5": dim("24px"), "6": dim("32px"), "7": dim("48px"), "8": dim("64px"),
  },
  "font-size": {
    xs: dim("12px"), sm: dim("13px"), md: dim("14px"), base: dim("16px"),
    lg: dim("20px"), xl: dim("24px"), "2xl": dim("32px"),
  },
  motion: {
    "duration-fast": duration("120ms"),
    "duration-base": duration("200ms"),
    "duration-slow": duration("360ms"),
    "ease-standard": easing("cubic-bezier(0.2, 0, 0, 1)"),
    "ease-spring": easing("cubic-bezier(0.34, 1.56, 0.64, 1)"),
  },
} as const;

export type ThemeName = keyof typeof DESIGN_TOKENS.theme;

function isToken(value: unknown): value is Token {
  return typeof value === "object" && value !== null && "$value" in value;
}

function declarations(group: Group, prefix: string): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(group)) {
    if (key.startsWith("$") || value === undefined || typeof value === "string") continue;
    if (isToken(value)) out.push(`${prefix}${key}: ${value.$value};`);
    else out.push(...declarations(value as Group, `${prefix}${key}-`));
  }
  return out;
}

/** The themes an operator can pick, in picker order. "system" follows the OS: Mission Control when it asks for dark, Daylight when it asks for light. */
export const SELECTABLE_THEMES = ["mission-control", "system", "harbor-watch", "terminal"] as const;

function themeBlock(selector: string, name: ThemeName): string {
  const { "color-scheme": scheme, ...rest } = DESIGN_TOKENS.theme[name] as unknown as Group & { "color-scheme": Token };
  return `${selector} {\n    color-scheme: ${scheme.$value};\n    ${declarations(rest as Group, "--hd-").join("\n    ")}\n  }`;
}

/**
 * The theme stylesheet: Mission Control on the bare :root (the server only
 * sets data-theme for the other themes, and "system" in dark mode is
 * Mission Control too), each other theme on :root[data-theme="<name>"],
 * plus the theme-independent scales.
 */
export function themeCss(): string {
  const scales = [
    ...declarations(DESIGN_TOKENS.space as unknown as Group, "--hd-space-"),
    ...declarations(DESIGN_TOKENS["font-size"] as unknown as Group, "--hd-fs-"),
    ...declarations(DESIGN_TOKENS.motion as unknown as Group, "--hd-"),
    ...declarations(DESIGN_TOKENS.color.brand as unknown as Group, "--hd-brand-"),
  ];
  return [
    `:root {\n    ${scales.join("\n    ")}\n  }`,
    themeBlock(":root", "mission-control"),
    themeBlock(':root[data-theme="harbor-watch"]', "harbor-watch"),
    themeBlock(':root[data-theme="terminal"]', "terminal"),
    `@media (prefers-color-scheme: light) {\n  ${themeBlock(':root[data-theme="system"]', "daylight")}\n  }`,
  ].join("\n  ");
}
