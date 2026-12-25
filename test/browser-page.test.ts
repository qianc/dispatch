// DISP-317: a published page in a real browser, inside a page with the app's own headers: it runs,
// and nothing it tries reaches Dispatch as the owner, or any other site.
import { createSocket } from 'node:dgram';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkPage } from '../src/worker/browser.ts';
import { exe, html, site } from './browser-helpers.ts';
import { startServer } from './helpers.ts';
import { planned, type Server } from './plan-helpers.ts';

describe.skipIf(!exe)('a page in the app', () => {
  let s: Server;
  let p: Awaited<ReturnType<typeof planned>>;
  let other: Awaited<ReturnType<typeof site>>;
  let browser: Browser;
  const asked: string[] = [];
  beforeAll(async () => {
    // stands in for the app: one page with a frame, from the real server with its real headers. The
    // app's frame has a sandbox of its own as well; this one has not, so the page's policy is on its own
    const web = mkdtempSync(join(tmpdir(), 'dsp-web-'));
    writeFileSync(join(web, 'index.html'), '<!doctype html><title>Dispatch</title><iframe></iframe><script src="/app.js"></script>');
    writeFileSync(join(web, 'app.js'), `window.got = [];
      addEventListener('message', (e) => window.got.push(e.data));
      document.querySelector('iframe').src = '/api/page-versions/' + location.pathname.slice(1) + '/content';`);
    s = await startServer({ WEB_DIST: web, DATA_DIR: mkdtempSync(join(tmpdir(), 'dsp-data-')) });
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
    return { id, page, context, got: () => page.evaluate(() => (window as unknown as { got: unknown[] }).got) };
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
    const [out] = (await o.got()) as Record<string, string>[];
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
    const ways = {
      plain: `<script>${rtc}</script>`,
      old: `<script>${rtc.replace('new RTC', 'new webkitRTC')}</script>`,
      nested: `<iframe srcdoc="${inner}"></iframe>`,
      made: made('document.body'),
      shadow: made("document.querySelector('#host').attachShadow({ mode: 'closed' })"),
      early: `<!--><script>${rtc}</script><!-- --><!doctype html><h1>x</h1>`,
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
    expect((await check('<script>new RTCPeerConnection()</script>')).join('\n')).toMatch(/RTCPeerConnection is not defined/);
    expect((await check('<script>location = "https://www.example.com/"</script>')).join('\n')).toMatch(/www\.example\.com/);
  });

  it('comes back from a page that never ends', async () => {
    const started = Date.now();
    expect((await check('<script>for (;;);</script>')).join('\n')).toMatch(/did not finish loading/);
    expect(Date.now() - started).toBeLessThan(30_000);
  });
});
