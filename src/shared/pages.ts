// The pages of a planning session (DISP-317): what the worker checks and the server serves alike.
import { sniffImage } from './chatImages.ts';

/** One version of a page: an HTML file or an image. */
export const MAX_PAGE_BYTES = 10 * 1024 * 1024;

/** Is a tag the first thing in it, but for space and comments? A loop: a pattern for this can take for ever on many comments. */
function startsWithTag(text: string): boolean {
  const space = /\s*/y;
  for (let at = 0; ;) {
    space.lastIndex = at;
    space.test(text);
    at = space.lastIndex;
    if (!text.startsWith('<!--', at)) return /^<(!doctype html|[a-z])/i.test(text.slice(at, at + 20));
    const end = text.indexOf('-->', at + 4);
    if (end < 0) return false;
    at = end + 3;
  }
}

/** What a page's file is, from its content; null when it is no page. */
export function pageKind(data: Uint8Array): 'html' | 'image' | null {
  if (sniffImage(data)) return 'image';
  try {
    // the decoder drops a byte order mark
    return startsWithTag(new TextDecoder('utf-8', { fatal: true }).decode(data)) ? 'html' : null;
  } catch {
    return null; // not text
  }
}

/** Why a file of this size cannot be a page; null when it can. */
export const pageTooLarge = (bytes: number) =>
  bytes > MAX_PAGE_BYTES ? `A page is at most ${MAX_PAGE_BYTES / (1024 * 1024)} MB, and this one is ${(bytes / (1024 * 1024)).toFixed(1)} MB. Make its images smaller, or split it.` : null;

/** Why a file cannot be a page; null when it can. */
export function pageProblem(data: Uint8Array): string | null {
  const large = pageTooLarge(data.length);
  if (large) return large;
  return pageKind(data) ? null : 'A page is one HTML file or an image (PNG, JPEG, GIF or WebP). Publish a PDF or slides as images, one page per sheet.';
}

/** The widths a screen or a page is looked at, in CSS pixels. */
export const WIDTHS = { phone: 390, desktop: 1280 } as const;
export type Width = keyof typeof WIDTHS;

/**
 * The policy a page is served and checked with, together with `sealed`. Its content is untrusted:
 * scripts run, in an origin of the page's own, with no network (but see PAGE_SEAL), storage, forms or
 * popups. What this cannot stop is a page that sends itself to another address; only a frame inside
 * Dispatch does (APP_CSP's frame-src), so the server gives a page to a frame only.
 */
export const PAGE_CSP = [
  'sandbox allow-scripts', "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  'img-src data: blob:', 'font-src data:', 'media-src data: blob:', "form-action 'none'", "base-uri 'none'",
  "frame-ancestors 'self'", "require-trusted-types-for 'script'",
].join('; ');

/**
 * What the policy leaves open, closed by a script that runs before the page's own. No browser has a
 * policy for WebRTC, which can send to any server. So its constructors go, and so does every way to a
 * window that has them again:
 * - a frame inside the page (srcdoc and javascript: frames escape `default-src 'none'`): removed, also
 *   from the shadow roots that a script makes;
 * - a shadow root that the HTML parser makes, or a copy of one: no script sees into it, so there are
 *   none. `sealed` renames the attribute that declares them, and all that parses more HTML than
 *   innerHTML does goes (document.write, *HTMLUnsafe, XSLT);
 * - a javascript: address that gives a string, which Chrome opens as a new page: it gives nothing
 *   (require-trusted-types-for in PAGE_CSP asks our policy first). WebKit refuses these addresses.
 * The page may change every global after this, so it keeps the functions it uses.
 *
 * This is a block list in a script, not a policy of the browser: every way we know of is tested
 * (test/browser-page.test.ts), but a page written to attack may find another. What it could send then is
 * what is in the page or typed into it.
 * Not closed, and we know of no full fix: a page can make the browser look up a host name of its choice
 * (<link rel=dns-prefetch> or preconnect; in Safari a preconnect also connects). Nothing is asked of that
 * host, but the name itself can carry a little data, such as what was typed in the page.
 * The owner accepted both limits on 2026-12-25 (the design, "Known limits").
 * A nuisance only: in Safari a page can call history.back(), which takes the app a page back.
 */
const PAGE_SEAL = `(() => {
  for (const name of Object.getOwnPropertyNames(window)) {
    if (/^(webkit|moz)?RTC|^XSLTProcessor$/.test(name)) delete window[name];
    const made = Object.getOwnPropertyDescriptor(window, name)?.value;
    if (typeof made !== 'function') continue;
    // by pattern: browsers add more of them
    for (const on of [made, made.prototype]) if (on) for (const key of Object.getOwnPropertyNames(on)) if (/HTMLUnsafe$/.test(key)) delete on[key];
  }
  for (const key of ['write', 'writeln']) delete Document.prototype[key];
  if (window.trustedTypes) trustedTypes.createPolicy('default', {
    createHTML: (text) => text,
    createScriptURL: (text) => text,
    createScript: (text, type, sink) => sink === 'Location href' ? text + '\\n;void 0' : text,
  });
  const bound = (f) => Function.prototype.call.bind(f);
  const Observer = MutationObserver;
  const remove = bound(Element.prototype.remove), error = console.error.bind(console), is = bound(Element.prototype.matches);
  const watch = (root, find) => {
    const clear = () => {
      const found = find(root, 'iframe, frame, template[shadowroot_mode]');
      for (let i = 0; found[i]; i++) {
        remove(found[i]);
        error(is(found[i], 'template') ? 'A page cannot declare a shadow root in its HTML (shadowrootmode): make it in a script, with attachShadow.' : 'A page cannot hold another frame.');
      }
    };
    observe(new Observer(clear), root, { __proto__: null, childList: true, subtree: true });
  };
  const observe = bound(Observer.prototype.observe);
  const inShadow = bound(DocumentFragment.prototype.querySelectorAll);
  const attach = bound(Element.prototype.attachShadow);
  // a root that is made and then not watched stays with the page. So what watch does is done first, on
  // nothing and with less stack left: a full stack throws while there is no root yet. No options here
  // have a prototype, which the page could give a value that makes observe throw
  const Spare = DocumentFragment;
  const rehearse = (deeper) => {
    if (deeper) rehearse(deeper - 1);
    else watch(new Spare(), inShadow);
  };
  Object.defineProperty(Element.prototype, 'attachShadow', { value(init) {
    const own = { __proto__: null, ...init, clonable: false };
    rehearse(50);
    const root = attach(this, own);
    watch(root, inShadow);
    return root;
  } });
  watch(document, bound(Document.prototype.querySelectorAll));
  document.currentScript.remove();
})();`;

/**
 * The HTML as a browser gets it: our script (and `more`) first, whatever the page starts with. The browser
 * ignores a second doctype, and gives the attributes of a late <html> to the document all the same.
 * An attribute name has no escapes in HTML, so the text itself finds every declared shadow root. The new
 * name is a valid one in a script too: libraries have `shadowRootMode` as a key, and still agree with themselves.
 */
export const sealed = (html: string, more = '') => `<!doctype html><script>${PAGE_SEAL}${more}</script>${html.replace(/shadowrootmode/gi, 'shadowroot_mode')}`;
