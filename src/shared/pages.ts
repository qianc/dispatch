// The pages of a planning session (DISP-317): what the worker checks and the server serves alike.

/** One version of a page: an HTML file or an image. */
export const MAX_PAGE_BYTES = 10 * 1024 * 1024;

/** The widths a screen or a page is looked at, in CSS pixels. */
export const WIDTHS = { phone: 390, desktop: 1280 } as const;
export type Width = keyof typeof WIDTHS;

/**
 * The policy a page is served and checked with. Its content is untrusted: scripts run, in an origin
 * of the page's own, with no network, storage, forms or popups. What this cannot stop is a page that
 * sends itself to another address; only a frame inside Dispatch does (APP_CSP's frame-src), so the
 * server gives a page to a frame only.
 */
export const PAGE_CSP = [
  'sandbox allow-scripts', "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  'img-src data: blob:', 'font-src data:', 'media-src data: blob:', "form-action 'none'", "base-uri 'none'",
  "webrtc 'block'", "frame-ancestors 'self'",
].join('; ');
