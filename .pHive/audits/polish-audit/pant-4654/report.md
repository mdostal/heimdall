## Work Report: Polish Audit — 2026-12-31T02:07:43.784721Z

Scope: Heimdall app and landing page. Prior implementation audit: `.pHive/audits/ui-audit/pant-4654.md` (verdict: `acceptable-with-notes`).

Synthesis follows `plugin-hive/hive/references/ui-prompts/polish-audit.md`, using the animations-specialist findings. These are optional refinement opportunities, not required defects or a replacement for the prior audit notes. Existing visual identity and interaction patterns remain the design baseline.

## Findings

- `src/api/ui/dashboard.ts:1012` — **Toast dismissal.** Use a 120ms opacity exit with ease-in. Cancel a pending exit when a newer message arrives; preserve reading time and live-region semantics. Reduced motion: show final text, color, and state immediately without animation. [effort: medium] [impact: medium]
- `docs/index.html:495` — **Quickstart panel entrance.** Use a 160ms opacity entrance with cubic-bezier(.2,0,0,1). Apply keyboard state immediately and avoid animating height. Reduced motion: show final text, color, and state immediately without animation. [effort: low] [impact: medium]
- `docs/index.html:578` — **Route-result action emphasis.** Emphasize the explicit route-result action once with a 180ms opacity transition; keep the result and action immediately available. Reduced motion: show final text, color, and state immediately without animation. [effort: medium] [impact: high]

## Changes Made

## Remaining Issues

- Confirm interaction timing and existing feedback conventions before choosing implementation scope; no new UI code or branding is included in this discovery pass.
- Preserve the prior audit’s contextual notes on inline links, layered-background contrast, and first-run onboarding height. Those notes are separate from these optional motion recommendations.
- Evidence limits: Normal-motion observations included hd-rise and a 200ms view transition in the app, plus sweep/travel on the page. Reduced-motion samples showed no active animations. These are observations, not frame-rate, performance, interruption, accessibility, or full functional certification; the proposed copy/status/error/checkmark sequences were not specifically verified.
- Mobile offscreen navigation elements belong to scrolling navigation; those observations do not establish document overflow.

## Summary

Heimdall has three bounded opportunities to make feedback and transitions clearer while retaining the acceptable-with-notes implementation baseline. The priority matrix favors useful action/status feedback and small opacity changes; larger sequencing work should follow explicit interaction decisions. Every proposal must retain immediate meaningful state under reduced motion. These recommendations do not require a redesign.

## Priority Matrix

| Opportunity | File | Effort | Impact | Recommendation |
|-------------|------|--------|--------|----------------|
| Toast dismissal | `src/api/ui/dashboard.ts:1012` | medium | medium | Consider after toast lifetime behavior is specified |
| Quickstart panel entrance | `docs/index.html:495` | low | medium | Small optional refinement after interaction checks |
| Route-result action emphasis | `docs/index.html:578` | medium | high | Prioritize if result-action discoverability needs improvement |
