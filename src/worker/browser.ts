// The browser a planning session looks at screens and pages with (DISP-317): one that is installed
// on the worker. Dispatch installs none itself.
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, errors as playwrightErrors, type Browser, type Frame, type Page } from 'playwright-core';
import { z } from 'zod';
import { PAGE_CSP, WIDTHS, sealed, type Width } from '../shared/pages.ts';
import type { PagePin } from '../shared/types.ts';

const isProgram = (file: string) => {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** The full Chromium builds that Playwright downloaded, newest first. */
function playwrightChromiums(home: string): string[] {
  const cache = join(home, '.cache', 'ms-playwright');
  let dirs: string[] = [];
  try {
    dirs = readdirSync(cache);
  } catch {
    return []; // none downloaded
  }
  return dirs.flatMap((d) => (/^chromium-\d+$/.test(d) ? [Number(d.slice('chromium-'.length))] : [])).sort((a, b) => b - a)
    .flatMap((n) => ['chrome-linux64', 'chrome-linux'].map((sub) => join(cache, `chromium-${n}`, sub, 'chrome')));
}

/**
 * The Chrome or Chromium of this worker, or null: BROWSER_PATH (and only that, when it is set), one
 * on PATH, or the newest one that Playwright downloaded.
 */
export function findBrowser(env: NodeJS.ProcessEnv, home = homedir()): string | null {
  if (env.BROWSER_PATH) return isProgram(env.BROWSER_PATH) ? env.BROWSER_PATH : null;
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const onPath = ['google-chrome', 'chromium', 'chromium-browser'].flatMap((name) => dirs.map((d) => join(d, name)));
  return [...onPath, ...playwrightChromiums(home)].find(isProgram) ?? null;
}

// ---------- looking at a screen ----------

export type LookStep = { do: 'click' | 'type' | 'press' | 'wait'; selector?: string; text?: string; ms?: number };
export interface LookInput {
  /** an http address on this machine, or a file in the session folder */
  target: string;
  /** default: both */
  widths?: Width[];
  steps?: LookStep[];
  /** a JSON file in the session folder with answers for the app's API calls */
  api?: string;
}
export interface LookResult { shots: { width: Width; jpeg: Buffer }[]; errors: string[] }

/** A whole `look` ends within 30 seconds: this, and the time to start and close the browser. */
const LOOK_MS = 25_000;
const LOAD_MS = 8_000;
const STEP_MS = 5_000;
const SHOT_MS = 8_000;
const MAX_SHOT_HEIGHT = 4_000;
const VIEW_HEIGHT: Record<Width, number> = { phone: 844, desktop: 800 };
const MAX_ERRORS = 30;

/** Playwright's message without its call log and terminal colours. */
const short = (e: unknown) => (e as Error).message.replace(/\x1b\[\d+m/g, '').split('\n')[0].slice(0, 500);

/** A file that a tool names, inside the session folder also after its symlinks. */
export async function sessionFile(dir: string, path: string): Promise<string> {
  const refused = new Error(`${path || '(nothing)'} is not a file in the session folder. Give the path of a file there, e.g. _plan/mockup.html.`);
  const root = await realpath(dir);
  let real: string;
  try {
    real = await realpath(resolve(root, path));
  } catch {
    throw refused;
  }
  if (!real.startsWith(root + sep) || !(await stat(real)).isFile()) throw refused;
  return real;
}

/** The address of what to look at: an http server on this machine, or a file in the session folder. */
async function address(dir: string, target: string): Promise<string> {
  const t = target.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(t)) {
    const url = URL.canParse(t) ? new URL(t) : null;
    if (url && /^https?:$/.test(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return url.href;
    throw new Error(`${t} is not on this machine. Give an http address on localhost, or the path of a file in the session folder.`);
  }
  return pathToFileURL(await sessionFile(dir, t)).href;
}

const apiSchema = z.array(z.object({
  url: z.string().min(1), method: z.string().optional(), status: z.number().int().min(200).max(599).default(200), json: z.unknown(),
}));

async function apiAnswers(dir: string, path: string) {
  const text = await readFile(await sessionFile(dir, path), 'utf8');
  try {
    return apiSchema.parse(JSON.parse(text));
  } catch (e) {
    throw new Error(`${path} is not a list of answers like [{ "url": "**/api/items", "method": "GET", "status": 200, "json": [] }]: ${e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ') : short(e)}`);
  }
}

/** Run `fn` with a browser of its own, closed in the end whatever happens. */
async function withBrowser<T>(exe: string, fn: (b: Browser) => Promise<T>): Promise<T> {
  // the worker has its own signal handlers; Playwright kills the browser when this process exits
  const browser = await chromium.launch({ executablePath: exe, timeout: 15_000, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
  try {
    return await fn(browser);
  } finally {
    await browser.close();
  }
}

/** Collect what goes wrong on a page: uncaught errors, console errors, and what did not load. */
function watchErrors(page: Page, add: (error: string) => void) {
  page.on('pageerror', (e) => add(e.message.split('\n')[0]));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const at = m.location().url;
    // the browser asks for it by itself
    if (at.endsWith('/favicon.ico')) return;
    // Chrome's own line does not say what did not load
    add(m.text().startsWith('Failed to load resource') ? `${m.text()} (${at})` : m.text());
  });
}

const settled = (page: Page, ms: number) => page.waitForLoadState('networkidle', { timeout: ms }).catch(() => undefined);

async function step(page: Page, s: LookStep) {
  const need = (v: string | undefined, what: string) => {
    if (!v) throw new Error(`it needs a ${what}`);
    return v;
  };
  const timeout = STEP_MS;
  switch (s.do) {
    case 'click': return page.click(need(s.selector, 'selector'), { timeout });
    case 'type': return page.fill(need(s.selector, 'selector'), s.text ?? '', { timeout });
    case 'press': return s.selector ? page.press(s.selector, need(s.text, 'key in text'), { timeout }) : page.keyboard.press(need(s.text, 'key in text'));
    case 'wait':
      if (s.selector) await page.waitForSelector(s.selector, { timeout });
      else await page.waitForTimeout(Math.min(s.ms ?? 500, 10_000));
  }
}

/** Screenshots of a screen, and the errors on it. A page that does not finish is shown as far as it came. */
export async function look(exe: string, dir: string, input: LookInput): Promise<LookResult> {
  const url = await address(dir, input.target);
  const api = input.api ? await apiAnswers(dir, input.api) : [];
  const errors = new Set<string>();
  let over = false; // what fails after that, fails because the browser closes
  const add = (e: string) => void (!over && errors.size < MAX_ERRORS && errors.add(e.slice(0, 500)));
  const shots: LookResult['shots'] = [];
  const one = async (browser: Browser, width: Width) => {
    const page = await browser.newPage({ viewport: { width: WIDTHS[width], height: VIEW_HEIGHT[width] }, deviceScaleFactor: 1, hasTouch: width === 'phone', ignoreHTTPSErrors: true, serviceWorkers: 'block' });
    watchErrors(page, add);
    // the first answer in the file that fits wins; Playwright asks the last route first
    for (const a of api.toReversed()) {
      await page.route(a.url, (route) => (a.method && a.method.toUpperCase() !== route.request().method() ? route.fallback() : route.fulfill({ status: a.status, json: a.json ?? null })));
    }
    try {
      await page.goto(url, { timeout: LOAD_MS });
      // what it loads after that; an app with a live stream is never idle
      await settled(page, 2_000);
    } catch (e) {
      if (!(e instanceof playwrightErrors.TimeoutError)) throw new Error(`Could not open ${input.target}: ${short(e)}`);
      add(`The page did not finish loading in ${LOAD_MS / 1000} seconds.`);
      if (page.url() === 'about:blank') return; // not even its first bytes came: nothing to show
    }
    for (const [i, s] of (input.steps ?? []).entries()) {
      try {
        await step(page, s);
      } catch (e) {
        add(`Step ${i + 1} (${[s.do, s.selector ?? s.text].filter(Boolean).join(' ')}) failed: ${short(e)}`);
        break;
      }
    }
    if (input.steps?.length) await settled(page, 1_000);
    try {
      shots.push({ width, jpeg: await page.screenshot({ type: 'jpeg', quality: 80, scale: 'css', fullPage: true, clip: { x: 0, y: 0, width: WIDTHS[width], height: MAX_SHOT_HEIGHT }, timeout: SHOT_MS }) });
    } catch (e) {
      if (!(e instanceof playwrightErrors.TimeoutError)) throw e;
      add(`No picture at ${width} width: the page did not answer in ${SHOT_MS / 1000} seconds. It may be in an endless loop.`);
    }
  };
  await withBrowser(exe, async (browser) => {
    const all = [...new Set(input.widths?.length ? input.widths : (['phone', 'desktop'] as const))].map((w) => one(browser, w));
    // a page that keeps the browser's tab busy answers nothing any more, whatever the timeouts above
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((r) => (timer = setTimeout(r, LOOK_MS, 'late')));
    const work = Promise.all(all);
    // the browser closes under what still runs then
    for (const p of [work, ...all]) p.catch(() => undefined);
    try {
      if ((await Promise.race([work, late])) === 'late') add('The page did not answer within 30 seconds: it may be in an endless loop, or the steps take too long.');
    } finally {
      over = true;
      clearTimeout(timer);
    }
  });
  shots.sort((a, b) => WIDTHS[a.width] - WIDTHS[b.width]);
  return { shots, errors: [...errors] };
}

// ---------- a page before it is published ----------

/** Stands for Dispatch; nothing here goes to the network. */
const APP = 'https://dispatch.test';

/** Open a page the way the owner sees it: sealed off, in a frame of an app that lets frames go nowhere else. */
async function openSealed(browser: Browser, html: string, width: number, add: (error: string) => void): Promise<Page> {
  const phone = width < 700;
  const page = await browser.newPage({ viewport: { width, height: VIEW_HEIGHT[phone ? 'phone' : 'desktop'] }, deviceScaleFactor: 1, hasTouch: phone });
  watchErrors(page, add);
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url === `${APP}/`) return route.fulfill({ contentType: 'text/html', headers: { 'content-security-policy': "frame-src 'self'" }, body: `<!doctype html><style>body { margin: 0 } iframe { display: block; border: 0; width: 100vw; height: 100vh }</style><iframe sandbox="allow-scripts" src="/page"></iframe>` });
    if (url === `${APP}/page`) return route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'content-security-policy': PAGE_CSP }, body: sealed(html) });
    return route.abort();
  });
  try {
    await page.goto(`${APP}/`, { timeout: LOAD_MS });
    await settled(page, 2_000);
  } catch (e) {
    if (!(e instanceof playwrightErrors.TimeoutError)) throw e;
    add(`The page did not finish loading in ${LOAD_MS / 1000} seconds. It may be in an endless loop.`);
  }
  return page;
}

/** What goes wrong on a page once it is sealed off: script errors, console errors and refused loads. */
export async function checkPage(exe: string, html: string): Promise<string[]> {
  const errors = new Set<string>();
  await withBrowser(exe, async (b) => void (await openSealed(b, html, WIDTHS.phone, (e) => void (errors.size < MAX_ERRORS && errors.add(e.slice(0, 500))))));
  return [...errors];
}

/** Space around an element in its picture, and how much of a tall one is in it, in CSS pixels. */
const CROP_MARGIN = 40;

/**
 * A picture of what each comment on a page is about, with a ring where it is pinned; null when the
 * element is not there, or not shown on the page's first screen.
 */
export async function crops(exe: string, html: string, pins: PagePin[]): Promise<(Buffer | null)[]> {
  const out: (Buffer | null)[] = pins.map(() => null);
  const deadline = Date.now() + LOOK_MS;
  await withBrowser(exe, async (browser) => {
    for (const width of new Set(pins.map((p) => p.width))) {
      const size = Math.min(1920, Math.max(320, width));
      const page = await openSealed(browser, html, size, () => undefined);
      const frame = page.frames()[1];
      for (const [i, pin] of pins.entries()) {
        if (pin.width !== width || !pin.selector || !frame || Date.now() > deadline) continue;
        out[i] = await crop(page, frame, pin, size).catch(() => null); // gone, hidden, or no selector at all
      }
      await page.close();
    }
  });
  return out;
}

async function crop(page: Page, frame: Frame, pin: PagePin, width: number): Promise<Buffer | null> {
  const timeout = 2_000;
  const el = await frame.waitForSelector(`css=${pin.selector}`, { timeout: 500 });
  const box = await el.evaluate((e, { x, y }) => {
    e.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = e.getBoundingClientRect();
    const at = r.top + r.height * y;
    // a tall element: the place that was tapped, not its middle
    if (at < 0 || at > innerHeight) scrollBy({ top: at - innerHeight / 2, behavior: 'instant' });
    const b = e.getBoundingClientRect();
    return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, x: b.left + b.width * x, y: b.top + b.height * y, height: innerHeight };
  }, { x: pin.x, y: pin.y });
  const left = Math.max(0, box.left - CROP_MARGIN);
  const top = Math.max(0, box.top - CROP_MARGIN);
  const clip = { x: left, y: top, width: Math.min(width, box.right + CROP_MARGIN) - left, height: Math.min(box.height, box.bottom + CROP_MARGIN) - top };
  if (clip.width <= 0 || clip.height <= 0) return null;
  // in the app's page, around the frame: the page itself stays as it is
  const ring = await page.evaluateHandle(({ x, y }) => {
    const d = document.createElement('div');
    d.style.cssText = `position: fixed; left: ${x - 12}px; top: ${y - 12}px; width: 18px; height: 18px; border: 3px solid #e0245e; border-radius: 50%; box-shadow: 0 0 0 1px #fff`;
    document.body.append(d);
    return d;
  }, box);
  try {
    return await page.screenshot({ type: 'jpeg', quality: 85, scale: 'css', clip, timeout });
  } finally {
    await ring.evaluate((d) => d.remove()).catch(() => undefined);
  }
}
