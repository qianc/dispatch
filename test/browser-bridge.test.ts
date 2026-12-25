// DISP-317: the script that Dispatch adds to a page: it tells the app what the owner taps in
// comment mode, keeps the page still meanwhile, and shows the pins.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Frame, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PagePin } from '../src/shared/types.ts';
import { crops } from '../src/worker/browser.ts';
import { exe, jpegSize, standIn } from './browser-helpers.ts';
import { startServer } from './helpers.ts';
import { planned, type Server } from './plan-helpers.ts';

type Said = { dispatch: string; pin?: PagePin; id?: number };

describe.skipIf(!exe)('comment mode in a page', () => {
  let s: Server;
  let p: Awaited<ReturnType<typeof planned>>;
  let browser: Browser;
  let page: Page;
  let frame: Frame;
  let errors: string[];
  beforeAll(async () => {
    s = await startServer({ WEB_DIST: standIn(), DATA_DIR: mkdtempSync(join(tmpdir(), 'dsp-data-')) });
    p = await planned(s);
    browser = await chromium.launch({ executablePath: exe });
  });
  afterAll(async () => {
    await browser?.close();
    await p?.w.close();
    await s?.app.close();
  });

  let n = 0;
  async function open(body: string, first?: () => void) {
    const { id } = await p.publish(`Page ${++n}`, `<!doctype html>${body}`);
    await page?.close();
    page = await browser.newPage({ hasTouch: true });
    if (first) await page.addInitScript(first);
    errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await page.goto(`${s.base}/${id}`);
    await expect.poll(() => said()).toContainEqual({ dispatch: 'ready' });
    frame = page.frames()[1];
    await frame.waitForLoadState();
  }
  const said = async (what?: string) => ((await page.evaluate('got')) as Said[]).filter((m) => !what || m.dispatch === what);
  const tell = (m: unknown) => page.evaluate(`tell(${JSON.stringify(m)})`);
  const mode = async (m: 'use' | 'comment') => {
    await tell({ dispatch: 'mode', mode: m });
    // the message is there before the next tap: messages keep their order
    await frame.evaluate(() => new Promise((r) => setTimeout(r, 50)));
  };
  const picks = async () => (await said('pick')).map((m) => m.pin!);

  const APP = `<style>body { margin: 0 } button { display: block; margin: 20px; width: 200px; height: 50px }</style>
    <main><section data-screen="login"><h1>Sign in</h1><button>First</button><button onclick="count()"><b>Continue</b></button><button disabled>Later</button><input placeholder="Email"></section></main>
    <script>window.n = 0; const count = () => { n++ }; for (const t of ['pointerdown', 'mousedown', 'touchstart', 'click']) { addEventListener(t, count, true); document.addEventListener(t, count) }</script>`;

  it('leaves the page alone in use mode', async () => {
    await open(APP);
    await frame.click('text=Continue');
    expect(await frame.evaluate('n')).toBeGreaterThan(0);
    expect(await picks()).toEqual([]);
    await mode('comment');
    await mode('use');
    const before = await frame.evaluate('n') as number;
    await frame.click('text=Continue');
    expect(await frame.evaluate('n')).toBeGreaterThan(before);
    expect(await picks()).toEqual([]);
  });

  it('says what was tapped in comment mode, and the page does not notice', async () => {
    await open(APP);
    await mode('comment');
    await frame.click('text=Continue');
    await frame.tap('text=Continue');
    await expect.poll(picks).toHaveLength(2);
    expect(await frame.evaluate('n')).toBe(0);
    const [pin] = await picks();
    expect(pin).toMatchObject({ text: 'button "Continue"', view: 'login', width: 390 });
    // the middle, give or take the few pixels of Playwright's own rounding
    expect(Math.max(Math.abs(pin.x - 0.5), Math.abs(pin.y - 0.5))).toBeLessThan(0.1);
    // the same element after a reload
    await page.reload();
    frame = page.frames()[1];
    await expect.poll(async () => frame.evaluate((sel) => document.querySelector(sel)?.textContent, pin.selector!)).toBe('Continue');
  });

  it('also takes what a page does not react to: a disabled button, a field, plain text', async () => {
    await open(APP);
    await mode('comment');
    const box = async (sel: string) => (await (await frame.$(sel))!.boundingBox())!;
    for (const sel of ['text=Later', 'input', 'h1']) {
      const b = await box(sel);
      await page.mouse.click(b.x + 5, b.y + 5);
    }
    await expect.poll(picks).toHaveLength(3);
    expect((await picks()).map((x) => x.text)).toEqual(['button "Later"', 'field "Email"', 'heading "Sign in"']);
    // it did not go into the field
    expect(await frame.evaluate(() => document.activeElement?.tagName)).toBe('BODY');
  });

  // WebKit on a phone sends no click for plain text, only the pointer events
  it('takes a tap that brings no click, and not a scroll or a pinch', async () => {
    // before the bridge listens: it gets no click, and we see if the browser made one
    await open(`<style>body { margin: 0; height: 3000px }</style><p id="x">Text</p>`, () => {
      Object.assign(window, { clicks: 0 });
      addEventListener('click', (e) => { (window as unknown as { clicks: number }).clicks++; e.stopImmediatePropagation(); }, true);
    });
    await mode('comment');
    const f = (await (await page.$('iframe'))!.boundingBox())!;
    const touch = await page.context().newCDPSession(page);
    const send = (type: string, points: [number, number][]) => touch.send('Input.dispatchTouchEvent', { type: type as 'touchStart', touchPoints: points.map(([x, y], id) => ({ x: f.x + 2 + x, y: f.y + 2 + y, id })) });
    await send('touchStart', [[20, 25]]);
    await send('touchEnd', []);
    await expect.poll(picks).toHaveLength(1);
    // a late click would hit the sheet that opens over the page
    await page.waitForTimeout(400);
    expect(await frame.evaluate('clicks')).toBe(0);
    // a finger that moves
    await send('touchStart', [[20, 300]]);
    for (const y of [280, 200, 100]) await send('touchMove', [[20, y]]);
    await send('touchEnd', []);
    // two fingers
    await send('touchStart', [[20, 200], [120, 200]]);
    await send('touchEnd', []);
    await page.waitForTimeout(200);
    expect(await frame.evaluate('scrollY')).toBeGreaterThan(0);
    expect(await picks()).toHaveLength(1);
  });

  it('names the screen: the nearest data-screen, else the hash, else the first visible heading', async () => {
    const view = async (body: string, before?: string) => {
      await open(body);
      if (before) await frame.evaluate(before);
      await mode('comment');
      await frame.click('p');
      await expect.poll(picks).toHaveLength(1);
      return (await picks())[0].view;
    };
    expect(await view('<div data-screen="outer"><div data-screen="inner"><p>x</p></div></div><h1>H</h1>')).toBe('inner');
    expect(await view('<h1>H</h1><p>x</p>', "location.hash = 'items%20list'")).toBe('items list');
    expect(await view('<h1 hidden>Not this</h1><div style="display: none"><h1>Nor this</h1></div><h1>This\n one</h1><p>x</p>')).toBe('This one');
    expect(await view('<p>x</p>')).toBe('');
  });

  it('names a deep element in at most 200 characters', async () => {
    await open(`${'<div>'.repeat(30)}<p>One</p><p>Two</p>${'</div>'.repeat(30)}<p>Three</p>`);
    await mode('comment');
    await frame.click('text=Two');
    await expect.poll(picks).toHaveLength(1);
    const { selector } = (await picks())[0];
    expect(selector!.length).toBeLessThanOrEqual(200);
    expect(await frame.evaluate((q) => document.querySelector(q)!.textContent, selector!)).toBe('Two');
  });

  const pin = (id: number, selector: string | null) => ({ id, n: id, selector, x: 0.5, y: 0.5 });
  const tapAt = async (x: number, y: number) => {
    await page.waitForTimeout(100);
    const f = (await (await page.$('iframe'))!.boundingBox())!;
    await page.mouse.click(f.x + 2 + x, f.y + 2 + y);
    await page.waitForTimeout(100);
    return (await said('pin')).map((m) => m.id);
  };

  it('draws the pins on their elements, and none for an element that is gone', async () => {
    await open(`<style>body { margin: 0; height: 3000px } #a { margin-top: 300px; width: 200px; height: 100px; background: #eee }</style><div id="a">Here</div><div id="b" hidden>Hidden</div>`);
    await tell({ dispatch: 'pins', pins: [pin(1, '#a'), pin(2, '#gone'), pin(3, '#b'), pin(4, 'not [a selector'), pin(5, null)] });
    // it is on the top right corner: a tap there says which it is; elsewhere there is none
    expect(await tapAt(200, 300)).toEqual([1]);
    expect(await tapAt(100, 350)).toEqual([1]);
    // it follows the element
    await frame.evaluate(() => scrollTo(0, 200));
    expect(await tapAt(200, 100)).toEqual([1, 1]);
    expect(await tapAt(200, 300)).toEqual([1, 1]);
    await tell({ dispatch: 'pins', pins: [] });
    expect(await tapAt(200, 100)).toEqual([1, 1]);
    // in comment mode a pin is still a pin
    await tell({ dispatch: 'pins', pins: [pin(1, '#a')] });
    await mode('comment');
    expect(await tapAt(200, 100)).toEqual([1, 1, 1]);
    expect(await picks()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('keeps a pin inside the page, beside the others, and off a small element', async () => {
    await open(`<style>body { margin: 0; height: 3000px } header { height: 60px; background: #eee } #small { position: absolute; left: 100px; top: 200px; width: 24px; height: 24px } #two { position: absolute; left: 50px; top: 300px; width: 200px; height: 60px }</style>
      <header>Top</header><button id="small" onclick="small = 1">x</button><div id="two"><p id="in" style="margin: 0; height: 60px">Text</p></div>`);
    await tell({ dispatch: 'pins', pins: [pin(1, 'header'), pin(2, '#small'), pin(3, '#two'), pin(4, '#two'), pin(5, '#in')] });
    const wide = await frame.evaluate(() => document.documentElement.clientWidth);
    // as wide as the page: its corner is the page's corner, and the pin is whole
    expect(await tapAt(wide - 14, 14)).toEqual([1]);
    expect(await tapAt(wide - 40, 40)).toEqual([1, 1]);
    // the small element takes a tap itself, and so does its pin
    expect(await tapAt(124, 200)).toEqual([1, 1, 2]);
    expect(await tapAt(106, 217)).toEqual([1, 1, 2]);
    expect(await frame.evaluate('small')).toBe(1);
    // more on one corner: side by side
    expect(await tapAt(250, 300)).toEqual([1, 1, 2, 3]);
    expect(await tapAt(218, 300)).toEqual([1, 1, 2, 3, 4]);
    expect(await tapAt(186, 300)).toEqual([1, 1, 2, 3, 4, 5]);
  });

  it('works on a page with names of its own, and does not show it our messages', async () => {
    await open(`<script>var dispatch = 1, mode = 2, pins = 3, seen = []; addEventListener('message', (e) => seen.push(e.data));</script><p id="x">Text</p>`);
    await mode('comment');
    await frame.click('p');
    await expect.poll(picks).toHaveLength(1);
    expect((await picks())[0]).toMatchObject({ selector: '#x', text: 'text "Text"' });
    expect(await frame.evaluate('[dispatch, mode, pins, seen.length]')).toEqual([1, 2, 3, 0]);
    // only the app tells it what to do
    await frame.evaluate("postMessage({ dispatch: 'mode', mode: 'use' }, '*')");
    await frame.click('p');
    await expect.poll(picks).toHaveLength(2);
    expect(errors).toEqual([]);
  });

  it('cuts a picture of what a comment is about', async () => {
    const pin = (selector: string | null, extra: Partial<PagePin> = {}): PagePin => ({ selector, text: '', view: '', x: 0.5, y: 0.5, width: 390, ...extra });
    const out = await crops(exe, `<!doctype html><style>body { margin: 0; height: 9000px }</style><div style="margin: 3000px 0 0 50px; width: 100px; height: 40px" id="a">A</div><p id="b" hidden>B</p>`, [pin('#a'), pin('#gone'), pin('#b'), pin(null), pin('not [a selector'), pin('body', { width: 1280, y: 0.9 })]);
    expect(out.map((b) => !!b)).toEqual([true, false, false, false, false, true]);
    const small = jpegSize(out[0]!);
    expect(small.width).toBeGreaterThan(100);
    expect(small.width).toBeLessThan(390);
    expect(small.height).toBeLessThan(200);
    expect(jpegSize(out[5]!).width).toBe(1280);
  });
});
