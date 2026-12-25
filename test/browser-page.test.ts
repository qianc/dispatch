// DISP-317: a published page in a real browser, inside a page with the app's own headers: it runs,
// and nothing it tries reaches Dispatch as the owner, or any other site.
import { createSocket } from 'node:dgram';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkPage } from '../src/worker/browser.ts';
import { exe, html, site, standIn } from './browser-helpers.ts';
import { startServer } from './helpers.ts';
import { planned, type Server } from './plan-helpers.ts';

describe.skipIf(!exe)('a page in the app', () => {
  let s: Server;
  let p: Awaited<ReturnType<typeof planned>>;
  let other: Awaited<ReturnType<typeof site>>;
  let browser: Browser;
  const asked: string[] = [];
  beforeAll(async () => {
    s = await startServer({ WEB_DIST: standIn(), DATA_DIR: mkdtempSync(join(tmpdir(), 'dsp-data-')) });
    s.app.server.on('request', (req: { url: string }) => asked.push(req.url));
    p = await planned(s);
    other = await site((_req, res) => html(res, 'the other site'));
    browser = await chromium.launch({ executablePath: exe });
  });
  afterAll(async () => {
    await browser?.close();
    await other?.close();
    await p?.w.close();
    await s?.app.close();
  });

  /** Publish a page and open it in the stand-in, as an owner who is signed in with a cookie. */
  async function open(name: string, body: string) {
    const { id } = await p.publish(name, name === 'early' ? body : `<!doctype html>${body}`);
    const context = await browser.newContext();
    await context.addCookies([{ name: 'dsp_owner', value: 'secret', url: s.base }]);
    const page = await context.newPage();
    asked.length = 0;
    await page.goto(`${s.base}/${id}`);
    return { id, page, context, got: async () => ((await page.evaluate('got')) as { dispatch?: string }[]).filter((m) => !m.dispatch) };
  }

  it('runs, and reaches nothing', async () => {
    const o = await open('Escape', `<h1>Hello</h1><style>@import url(${other.url}/css); h1 { background: url(${other.url}/bg) }</style>
      <link rel="prefetch" href="${other.url}/prefetch"><link rel="stylesheet" href="${other.url}/sheet"><img src="${other.url}/img"><script src="${other.url}/script"></script>
      <iframe src="${other.url}/frame"></iframe><iframe src="/api/me"></iframe><object data="${other.url}/object"></object>
      <script>
        const out = {};
        const attempt = async (name, fn) => { try { out[name] = String(await fn()); } catch (e) { out[name] = 'refused'; } };
        (async () => {
          await attempt('cookie', () => document.cookie);
          await attempt('storage', () => localStorage.length);
          await attempt('idb', () => indexedDB.open('x').error);
          await attempt('parent', () => parent.document.title);
          await attempt('api', () => fetch('/api/me', { credentials: 'include' }));
          await attempt('fetch', () => fetch('${other.url}/fetch'));
          await attempt('beacon', () => navigator.sendBeacon('${other.url}/beacon', 'x') && 'sent?');
          await attempt('popup', () => window.open('${other.url}/popup'));
          await attempt('top', () => { top.location = '${other.url}/top'; });
          await attempt('worker', () => { new Worker('${other.url}/worker'); });
          await attempt('socket', () => { new WebSocket('${other.url.replace('http', 'ws')}/ws'); });
          await attempt('events', () => { new EventSource('${other.url}/events'); });
          await attempt('import', () => import('${other.url}/import'));
          const img = new Image(); img.src = '${other.url}/late.png?' + document.title;
          const f = document.createElement('form'); f.action = '${other.url}/form'; document.body.append(f); f.submit();
          setTimeout(() => parent.postMessage(out, '*'), 500);
        })();
      </script>`);
    await expect.poll(o.got).toHaveLength(1);
    const [out] = await o.got();
    expect(out).toMatchObject({ cookie: 'refused', storage: 'refused', parent: 'refused', api: 'refused', fetch: 'refused', popup: 'null', import: 'refused' });
    expect(new URL(o.page.url()).origin).toBe(new URL(s.base).origin);
    expect(o.context.pages()).toHaveLength(1);
    expect(other.asked).toEqual([]);
    expect(asked.filter((u) => u.startsWith('/api/'))).toEqual([`/api/page-versions/${o.id}/content`]);
    await o.context.close();
  });

  it('cannot send itself, or the whole window, to another site', async () => {
    const ways = {
      location: `<script>location = '${other.url}/a?' + document.title</script>`,
      replace: `<script>setTimeout(() => location.replace('${other.url}/b'), 50)</script>`,
      refresh: `<meta http-equiv="refresh" content="0;url=${other.url}/c">`,
      link: `<a href="${other.url}/d">x</a><script>document.querySelector('a').click()</script>`,
      top: `<a href="${other.url}/e" target="_top">x</a><script>document.querySelector('a').click()</script>`,
      blank: `<a href="${other.url}/f" target="_blank">x</a><script>document.querySelector('a').click()</script>`,
      through: `<script>location = '/signin?to=${encodeURIComponent(`${other.url}/g`)}'</script>`,
    };
    for (const [name, body] of Object.entries(ways)) {
      const o = await open(name, body);
      await o.page.waitForTimeout(400);
      expect(new URL(o.page.url()).pathname, name).toBe(`/${o.id}`);
      expect(o.context.pages(), name).toHaveLength(1);
      await o.context.close();
    }
    expect(other.asked).toEqual([]);
  });

  // no policy covers WebRTC, in no browser: a page could send what is typed in it to any server
  it('cannot use WebRTC, also not from a frame inside it', async () => {
    let packets = 0;
    const out: string[] = [];
    const stun = createSocket('udp4').on('message', () => void packets++);
    await new Promise<void>((r) => stun.bind(0, '127.0.0.1', r));
    const rtc = `const c = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${stun.address().port}' }] }); c.createDataChannel('x'); c.createOffer().then((o) => c.setLocalDescription(o));`;
    const inner = `<script>${rtc}</script>`;
    const made = (where: string) => `<div id="host"></div><script>Element.prototype.remove = () => {}; const f = document.createElement('iframe'); f.srcdoc = ${JSON.stringify(inner).replace('</', '<\\/')}; ${where}.append(f);</script>`;
    // the markup is made in pieces, so that only the browser's own parser puts it together
    const text = (v: string) => `atob('${btoa(v)}')`;
    const frame = `<iframe srcdoc="${inner}"></iframe>`;
    const declared = (mode: string, attr = 'shadowrootmode') => `<div><template ${attr}="${mode}">${frame}</template></div>`;
    const script = (code: string) => `<div id="host"></div><script>const host = document.querySelector('#host'); const inner = ${text(inner)}; const f = document.createElement('iframe'); f.srcdoc = inner; ${code}</script>`;
    const xsl = `<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"><xsl:output method="html"/><xsl:template match="/"><html><body><div><template shadowrootmode="open"><iframe srcdoc="{/a}"/></template></div></body></html></xsl:template></xsl:stylesheet>`;
    // attachShadow that throws once the root is there: the page would have a root that nobody watches
    const unwatched = (code: string) => script(`const pool = Array.from({ length: 4000 }, () => { const h = document.createElement('div'); document.body.append(h); return h; }); const made = new Set();
      const attach = (h, init) => { try { h.attachShadow(init); made.add(h); } catch {} };
      const inherit = (all) => { for (const [k, d] of Object.entries(all)) Object.defineProperty(Object.prototype, k, { configurable: true, ...d }); };
      ${code}
      for (const h of pool.filter((x) => !made.has(x) && x.shadowRoot).slice(0, 3)) { const g = document.createElement('iframe'); g.srcdoc = inner; h.shadowRoot.append(g); }`);
    // at every depth on the way back from a full stack, in frames of several sizes
    const full = `let k = 0, end = 0; const go = (...a) => { try { go(...a); } catch {} if (k < end) { const h = pool[k++]; try { h.attachShadow({ mode: 'open' }); made.add(h); } catch {} } };
      for (let n = 0; n < 16; n++) { end += 250; go(...Array(n)); k = end; }`;
    const ways: Record<string, string> = {
      plain: `<script>${rtc}</script>`,
      old: `<script>${rtc.replace('new RTC', 'new webkitRTC')}</script>`,
      nested: frame,
      made: made('document.body'),
      shadow: made("document.querySelector('#host').attachShadow({ mode: 'closed' })"),
      early: `<!--><script>${rtc}</script><!-- --><!doctype html><h1>x</h1>`,
      // shadow roots that the HTML parser makes: no script is asked, and no observer sees into them
      'declared open': declared('open'),
      'declared closed': declared('closed', 'ShadowRootMode'),
      setHTMLUnsafe: script(`host.setHTMLUnsafe(${text(declared('open'))})`),
      'setHTMLUnsafe in a shadow root': script(`host.attachShadow({ mode: 'open' }).setHTMLUnsafe(${text(declared('open'))})`),
      parseHTMLUnsafe: script(`document.body.append(...Document.parseHTMLUnsafe(${text(declared('closed'))}).body.childNodes)`),
      write: script(`document.write(${text(declared('closed'))})`),
      writeln: script(`document.writeln(${text(declared('open'))})`),
      'write after open': script(`setTimeout(() => { document.open(); document.write(${text(declared('closed'))}); document.close(); }, 50)`),
      'frame after open': script(`setTimeout(() => { document.open(); document.append(document.createElement('html')); document.documentElement.append(f); }, 50)`),
      xslt: script(`const x = new XSLTProcessor(); x.importStylesheet(new DOMParser().parseFromString(${text(xsl)}, 'text/xml')); const a = document.implementation.createDocument('', 'a'); a.documentElement.textContent = inner; document.body.append(...x.transformToDocument(a).body.childNodes)`),
      setHTML: script(`host.setHTML(${text(declared('open'))}, { sanitizer: { elements: ['div', { name: 'template', attributes: ['shadowrootmode'] }, { name: 'iframe', attributes: ['srcdoc'] }] } })`),
      // a copy of a shadow root is not made with attachShadow
      cloned: script(`const h = document.createElement('div'); h.attachShadow({ mode: 'open', clonable: true }).append(f); document.body.append(h.cloneNode(true))`),
      'another observer': script(`window.MutationObserver = class extends MutationObserver { constructor() { super(() => {}); } }; host.attachShadow({ mode: 'closed' }).append(f)`),
      // a javascript: address that gives a string is a new page, with every constructor back
      'javascript address': script(`location = 'javascript:' + encodeURIComponent("${text(inner).replaceAll("'", '`')}")`),
      'javascript address with a comment': script(`location = 'javascript:' + encodeURIComponent("${text(inner).replaceAll("'", '`')}//")`),
      'javascript address of its own policy': script(`const own = window.trustedTypes?.createPolicy('own', { createScript: (x) => x }); location = own?.createScript('javascript:' + encodeURIComponent("${text(inner).replaceAll("'", '`')}"))`),
      'javascript link': script(`const a = document.createElement('a'); a.href = 'javascript:' + encodeURIComponent("${text(inner).replaceAll("'", '`')}"); document.body.append(a); a.click()`),
      'javascript window': script(`open('javascript:' + encodeURIComponent("${text(inner).replaceAll("'", '`')}"), '_self')`),
      'javascript frame': script(`const g = document.createElement('iframe'); g.src = 'javascript:' + encodeURIComponent("${text(inner).replaceAll("'", '`')}"); document.body.append(g)`),
      use: `<svg><symbol id="s"><foreignObject width="9" height="9">${frame}</foreignObject></symbol><use href="#s"/></svg>`,
      'inherited filter': unwatched(`inherit({ attributeFilter: { value: 1 } }); attach(pool[0], { mode: 'open' })`),
      'inherited getter': unwatched(`inherit({ attributeFilter: { get() { throw 1; } } }); attach(pool[0], { mode: 'open' })`),
      'inherited old value': unwatched(`inherit({ attributes: { value: false }, attributeOldValue: { value: true } }); attach(pool[0], { mode: 'open' })`),
      'inherited while the root is made': unwatched(`attach(pool[0], { mode: { toString() { inherit({ attributeFilter: { value: 1 } }); return 'open'; } } })`),
      'inherited clonable': script(`Object.defineProperty(Object.prototype, 'clonable', { get: () => true, set() {} }); const h = document.createElement('div'); h.attachShadow({ mode: 'open', get clonable() { return true; } }).append(f); document.body.append(h.cloneNode(true))`),
      'full stack': unwatched(full),
      'full stack of compiled code': unwatched(`for (let i = 0; i < 20000; i++) document.createElement('div').attachShadow({ mode: 'open' }); ${full}`),
      'busy page': script(`document.body.append(f); for (const t = Date.now(); Date.now() - t < 1000;);`),
    };
    for (const [name, body] of Object.entries(ways)) {
      const o = await open(name, body);
      await o.page.waitForTimeout(500);
      if (packets) out.push(name);
      packets = 0;
      await o.context.close();
    }
    stun.close();
    expect(out).toEqual([]);
  }, 60_000);

  it('still runs a javascript: link of the page', async () => {
    const o = await open('Links', `<a href="javascript:go('done')">x</a><script>const go = (m) => { parent.postMessage(m, '*'); return 'a new page'; }; document.querySelector('a').click(); setTimeout(() => go(document.body ? 'here' : ''), 200)</script>`);
    await expect.poll(async () => (await o.page.evaluate('got')) as unknown[]).toEqual(expect.arrayContaining(['done', 'here']));
    await o.context.close();
  });

  it('opens in Dispatch only, also when the browser has seen it', async () => {
    const o = await open('Direct', '<h1>Hello</h1>');
    await expect.poll(() => o.page.frames().length).toBe(2);
    const direct = await o.page.goto(`${s.base}/api/page-versions/${o.id}/content`);
    expect(direct!.status()).toBe(403);
    expect(await o.page.content()).toContain('Open this page in Dispatch.');
    await o.context.close();
  });
});

describe.skipIf(!exe)('the check before a page is published', () => {
  const check = (body: string) => checkPage(exe, `<!doctype html>${body}`);

  it('has nothing to say about a page that works sealed off', async () => {
    expect(await check(`<style>h1 { color: red }</style><h1>Hi</h1><img src="data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA="><button onclick="this.textContent = 'x'">Go</button><script>document.querySelector('button').click()</script>`)).toEqual([]);
  });

  it('names what breaks once it is sealed off', async () => {
    expect((await check('<script>go()</script>')).join('\n')).toMatch(/go is not defined/);
    expect((await check('<script>console.error("no data")</script>')).join('\n')).toMatch(/no data/);
    expect((await check('<script>localStorage.setItem("a", 1)</script>')).join('\n')).toMatch(/localStorage/);
    expect((await check('<img src="https://pics.example.com/a.png">')).join('\n')).toMatch(/pics\.example\.com/);
    expect((await check('<script>fetch("/api/items")</script>')).join('\n')).toMatch(/Content Security Policy|Failed to fetch/);
    expect((await check('<iframe srcdoc="x"></iframe>')).join('\n')).toMatch(/cannot hold another frame/);
    expect((await check('<div><template shadowrootmode="open">x</template></div>')).join('\n')).toMatch(/cannot declare a shadow root.*attachShadow/);
    expect((await check('<script>document.write("<p>x</p>")</script>')).join('\n')).toMatch(/document\.write is not a function/);
    expect((await check('<script>document.open(); document.writeln("<p>x</p>")</script>')).join('\n')).toMatch(/document\.writeln is not a function/);
    expect((await check('<script>new RTCPeerConnection()</script>')).join('\n')).toMatch(/RTCPeerConnection is not defined/);
    expect((await check('<script>location = "https://www.example.com/"</script>')).join('\n')).toMatch(/www\.example\.com/);
  });

  it('lets a page set HTML, use shadow roots and add scripts', async () => {
    expect(await check(`<div id="a"></div><div id="b"></div><script>
      document.querySelector('#a').innerHTML = '<p onclick="1">x</p>';
      const root = document.querySelector('#b').attachShadow({ mode: 'open', delegatesFocus: true });
      root.innerHTML = '<p>y</p>';
      if (!root.delegatesFocus) throw new Error('lost an option');
      const s = document.createElement('script'); s.textContent = 'window.ran = 1'; document.body.append(s);
      if (!window.ran) throw new Error('did not run');
    </script>`)).toEqual([]);
  });

  // hast-util-to-jsx-runtime, by way of property-information, has such a table
  it('leaves a script alone that knows the attribute for declared shadow roots', async () => {
    expect(await check(`<script>
      const table = { shadowRootMode: null, shadowRootClonable: true };
      const t = document.createElement('template');
      const { shadowRootMode } = { ...table, shadowRootMode: 'open' };
      if (table.shadowRootMode !== null || shadowRootMode !== 'open' || t.shadowRootMode) throw new Error('changed');
    </script>`)).toEqual([]);
  });

  it('comes back from a page that never ends', async () => {
    const started = Date.now();
    expect((await check('<script>for (;;);</script>')).join('\n')).toMatch(/did not finish loading/);
    expect(Date.now() - started).toBeLessThan(30_000);
  });
});
