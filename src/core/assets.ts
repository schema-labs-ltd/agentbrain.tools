/** A short, stable fingerprint of a static file, so its URL changes whenever its content does. */
export function fingerprint(s: string): string {
  // FNV-1a, 32-bit: enough to tell versions of one small file apart.
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** Static files that never depend on who is asking. */
export const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
export const FAVICON_CACHE = "public, max-age=604800";

export const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#2563eb"/><path d="M20 46 30 18h4l10 28h-6l-2.3-7h-11.4L22 46zm8-12h8l-4-12z" fill="#fff"/></svg>`;

export const FAVICON_LINK = `<link rel="icon" href="/favicon.svg" type="image/svg+xml">`;

/**
 * Speculation rules, sent with website pages in a Speculation-Rules header (so the
 * Content Security Policy needs no inline script). Supporting browsers fetch a
 * same-site page when the pointer rests on its link, so the click shows it at once.
 * Sign-in, sign-out, image bytes and download links are never prefetched.
 */
export const SPECULATION_RULES_URL = "/assets/speculation-rules.json";
export const SPECULATION_RULES = JSON.stringify({
  prefetch: [
    {
      source: "document",
      where: {
        and: [
          { href_matches: "/*" },
          { not: { href_matches: "/login*" } },
          { not: { href_matches: "/logout*" } },
          { not: { href_matches: "/brains/*/*/images/*/raw" } },
          { not: { href_matches: "/brains/*/*/*/*/links*" } },
          { not: { href_matches: "/brains/*/*/links*" } },
          { not: { href_matches: "/images/*" } },
          { not: { href_matches: "/i/*" } },
          { not: { href_matches: "/mcp*" } },
          { not: { href_matches: "/oauth/*" } },
        ],
      },
      eagerness: "moderate",
    },
  ],
});
