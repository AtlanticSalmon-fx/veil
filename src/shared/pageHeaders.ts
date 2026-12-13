// Security headers for the web app's pages, in one place for both ways a page
// is served:
//   - as a static asset: vite.config.ts writes them into dist/_headers, which
//     Workers static assets (and workerd for self-hosting) read;
//   - through the Worker: the start page and the about page (src/server/page.ts)
//     add share-card details first, and a response the Worker makes does not
//     get the _headers ones, so it sets these itself.
//
// Veil is end-to-end encrypted in the page itself, so the page must run only
// the scripts this deployment shipped: no inline scripts, no eval, no other
// origins, and it must not be framed by other sites.
// challenges.cloudflare.com: the Turnstile human check on the register page
// (only loaded where the deployment uses it).
// connect-src allows https: because @AI can call a provider the user picks
// (any OpenAI-compatible URL) or a local model on localhost.
// camera=(self): scanning the other person's safety-number QR code (only
// when they press the scan button; frames never leave the page).
export const PAGE_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self' https: http://localhost:* http://127.0.0.1:*; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(self), microphone=(self), geolocation=(), payment=(), usb=()",
  "Cross-Origin-Opener-Policy": "same-origin",
};

/** dist/_headers (Cloudflare's format: a path, then its headers indented). */
export function headersFile(): string {
  const page = Object.entries(PAGE_HEADERS).map(([k, v]) => `  ${k}: ${v}`);
  return [
    "# Written by vite.config.ts from src/shared/pageHeaders.ts: change them there.",
    "/*",
    ...page,
    "",
    "# Built files have a hash of their content in the name: a new build has new",
    "# names, so browsers may keep these for good instead of asking again each load.",
    "/assets/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
    "# The service worker: always asked for afresh, so a new release is found.",
    "/sw.js",
    "  Cache-Control: no-cache",
    "",
  ].join("\n");
}
