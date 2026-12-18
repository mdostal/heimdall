// Heimdall's mark: two rails (the gateposts Heimdall watches over) joined by
// a lane that changes track through a mint junction -- work moving from one
// lane to a healthier one. Hand-drawn on a 64-unit grid from the selected
// logo exploration (.pHive/brand/logo-explorations/20261218T032628Z,
// direction 1, candidate 2); docs/assets/brand/ has the standalone files.

/** Inline mark for the dashboard: rails follow the text colour, the lane uses the theme accent. */
export const BRAND_MARK_SVG =
  '<svg class="brand-mark" viewBox="0 0 64 64" width="28" height="28" aria-hidden="true" focusable="false">' +
  '<path fill="currentColor" d="M12 12h7v40h-7zM45 12h7v40h-7z"/>' +
  '<path fill="var(--hd-mark-lane, #5b84ff)" d="M12 33h14v7H12zM38 26h14v7H38z"/>' +
  '<path fill="#50ebc3" d="M26 33h2l7-7h3v7h-2l-7 7h-3z"/>' +
  "</svg>";

/** The favicon tile (same art as docs/assets/brand/favicon.svg), as a data URI. */
export const FAVICON_DATA_URI =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
      '<rect width="64" height="64" rx="14" fill="#101e38"/>' +
      '<path fill="#e9eef8" d="M14 13h7v38h-7zM43 13h7v38h-7z"/>' +
      '<path fill="#5b84ff" d="M14 33h12v7H14zM38 26h12v7H38z"/>' +
      '<path fill="#50ebc3" d="M26 33h2l7-7h3v7h-2l-7 7h-3z"/>' +
      "</svg>",
  );
