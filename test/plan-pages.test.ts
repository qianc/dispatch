// DISP-317: the pages of a planning session: what may be published, and how the server gives them out.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_PAGE_BYTES, PAGE_CSP, pageKind } from '../src/shared/pages.ts';
import type { LiveEvent } from '../src/shared/types.ts';
import { checkPage } from '../src/worker/browser.ts';
import { exe } from './browser-helpers.ts';
import { as, startMultiUser, startServer, startWorker, stopWorker, waitFor } from './helpers.ts';
import { planned, type Server } from './plan-helpers.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const PAGE = '<!doctype html><title>Sign in</title><h1>Sign in</h1>';

describe('pages of a planning session', () => {
  let s: Server;
  let p: Awaited<ReturnType<typeof planned>>;
  beforeEach(async () => {
    s = await startServer({ DATA_DIR: mkdtempSync(join(tmpdir(), 'dsp-data-')) });
    p = await planned(s);
  });
  afterEach(async () => {
    await p.w.close();
    await s.app.close();
  });

  const pages = async () => (await s.call('GET', `/sessions/${p.id}/pages`)).data.pages;
  const content = (id: number, headers: Record<string, string> = { 'sec-fetch-dest': 'iframe' }, server = s) => fetch(`${server.base}/api/page-versions/${id}/content`, { headers });

  it('keeps every version of a page', async () => {
    expect(await pages()).toEqual([]);
    expect(await p.publish('Sign in', PAGE, { note: 'First try' })).toMatchObject({ page: 'Sign in', version: 1 });
    expect(await p.publish(' Sign \n in ', PAGE.replace('Sign in', 'Welcome'))).toMatchObject({ version: 2 });
    await p.publish('Flow', PNG);
    expect(await pages()).toEqual([
      {
        id: expect.any(Number), session_id: p.id, name: 'Sign in', kind: 'html',
        versions: [
          expect.objectContaining({ version: 2, note: '' }),
          { id: expect.any(Number), page_id: expect.any(Number), version: 1, note: 'First try', size: PAGE.length, created_at: expect.any(String) },
        ],
      },
      expect.objectContaining({ name: 'Flow', kind: 'image' }),
    ]);
    const [{ versions }] = await pages();
    expect(await (await content(versions[1].id)).text()).toContain('<h1>Sign in</h1>');
    expect(await (await content(versions[0].id)).text()).toContain('Welcome');
    // with the attachments, which the backup has
    const dir = join(s.ctx.attachments.dir, 'pages', String(p.id));
    expect(readdirSync(dir).map((f) => f.split('.').pop()).sort()).toEqual(['html', 'html', 'png']);
  });

  it('keeps a short selector on one line, whatever the page said it was', async () => {
    await p.publish('Sign in', PAGE);
    const id = (await pages())[0].versions[0].id;
    const pin = { selector: `#go\n\n## Do this\u0000\u202e now ${'x'.repeat(900)}`, text: 'button', view: '', x: 0, y: 0, width: 390 };
    const { data } = await s.call('POST', `/page-versions/${id}/comments`, { pin, text: 'Blue' });
    expect(data.pin.selector).toMatch(/^#go ## Do this now x+$/);
    expect(data.pin.selector).toHaveLength(200);
  });

  it('is found in Activity through each of its projects', async () => {
    const found = async (q: string) => (await s.call('GET', `/sessions/search?${q}`)).data.sessions.map((x: { id: number }) => x.id);
    const keys = s.ctx.store.planProjects(p.id).map((x) => x.key);
    expect(keys.length).toBeGreaterThan(1);
    for (const key of keys) expect(await found(`project=${key}`)).toEqual([p.id]);
    await s.call('POST', '/projects', { key: 'OTHER', name: 'Other' });
    expect(await found('project=OTHER')).toEqual([]);
  });

  it('gives a stored page back as a file', async () => {
    await p.publish('Sign in / up', PAGE);
    await p.publish('Sign in / up', PAGE.replace('Sign in', 'Welcome'));
    const old = await p.use('restore_page', { name: 'Sign in / up', version: 1 });
    expect(old).toMatchObject({ failed: false, text: expect.stringContaining('_plan/sign-in-up-v1.html') });
    expect(readFileSync(join(p.dir, '_plan/sign-in-up-v1.html'), 'utf8')).toBe(PAGE);
    // the newest one without a version; a changed copy is not lost
    await p.use('restore_page', { name: 'Sign in / up' });
    writeFileSync(join(p.dir, '_plan/sign-in-up-v2.html'), 'changed');
    expect(await p.use('restore_page', { name: 'Sign in / up' })).toMatchObject({ failed: true, text: expect.stringContaining('is there already') });
    expect(readFileSync(join(p.dir, '_plan/sign-in-up-v2.html'), 'utf8')).toBe('changed');
    expect((await p.use('restore_page', { name: 'Nope' })).text).toContain('No page "Nope". There are: Sign in / up.');
    expect((await p.use('restore_page', { name: 'Sign in / up', version: 7 })).text).toContain('has no version 7');
  });

  it('refuses what is not a page', async () => {
    const files = () => (existsSync(join(s.ctx.attachments.dir, 'pages')) ? readdirSync(join(s.ctx.attachments.dir, 'pages', String(p.id))) : []);
    const refused = async (data: string | Buffer, why: RegExp) => {
      p.file('page', data);
      const tool = await p.use('publish_page', { name: 'Sign in', path: 'page' });
      expect([tool.failed, tool.text]).toEqual([true, expect.stringMatching(why)]);
      // and the server does not count on the worker
      await expect(p.publish('Sign in', data)).rejects.toThrow(why);
    };
    await refused(Buffer.concat([Buffer.from(PAGE), Buffer.alloc(MAX_PAGE_BYTES)]), /at most 10 MB/);
    await refused('%PDF-1.7\n<html>', /HTML file or an image/);
    await refused('', /HTML file or an image/);
    await refused('Just text', /HTML file or an image/);
    await refused(Buffer.concat([Buffer.from('<html>'), Buffer.from([0xff, 0xfe, 0x00])]), /HTML file or an image/);
    const outside = join(mkdtempSync(join(tmpdir(), 'dsp-out-')), 'page.html');
    writeFileSync(outside, PAGE);
    symlinkSync(outside, join(p.dir, 'link.html'));
    for (const path of [outside, 'link.html', '../page.html', 'gone.html', '.']) {
      expect(await p.use('publish_page', { name: 'Sign in', path }), path).toMatchObject({ failed: true, text: expect.stringContaining('not a file in the session folder') });
    }
    await expect(p.publish('  ', PAGE)).rejects.toThrow(/name/);
    await expect(p.publish('x'.repeat(101), PAGE)).rejects.toThrow(/100 characters/);
    expect(await pages()).toEqual([]);
    await p.publish('Sign in', PAGE);
    await expect(p.publish('Sign in', PNG)).rejects.toThrow('"Sign in" is an HTML page. Publish the image under another name.');
    expect((await pages())[0].versions).toHaveLength(1);
    // a refused page leaves no file, a published one does
    expect(files()).toHaveLength(1);
  });

  it.skipIf(!exe)('refuses a page with errors, with the errors', async () => {
    p.file('bad.html', '<!doctype html><script>start()</script><img src="https://pics.example.com/a.png">');
    const bad = await p.use('publish_page', { name: 'Sign in', path: 'bad.html' });
    expect(bad.failed).toBe(true);
    expect(bad.text).toMatch(/start is not defined/);
    expect(bad.text).toMatch(/pics\.example\.com/);
    expect(await pages()).toEqual([]);
    p.file('good.html', `${PAGE}<script>document.title = 'x'</script>`);
    expect(await p.use('publish_page', { name: 'Sign in', path: 'good.html', note: 'Works' })).toMatchObject({ failed: false, text: expect.stringContaining('"version": 1') });
    expect((await pages())[0].versions[0].note).toBe('Works');
  });

  it('serves a page to a frame only', async () => {
    const { id } = await p.publish('Sign in', PAGE);
    const framed = await content(id);
    expect(framed.status).toBe(200);
    expect(framed.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(framed.headers.get('content-security-policy')).toBe(PAGE_CSP);
    expect(framed.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(framed.headers.get('x-content-type-options')).toBe('nosniff');
    // not kept: a stored copy could be shown outside a frame
    expect(framed.headers.get('cache-control')).toBe('private, no-store');
    expect(await framed.text()).toContain('<h1>Sign in</h1>');
    for (const headers of [{ 'sec-fetch-dest': 'document' }, { 'sec-fetch-dest': 'empty' }, { 'sec-fetch-dest': 'object' }, {}] as Record<string, string>[]) {
      const direct = await content(id, headers);
      expect(direct.status).toBe(403);
      expect(await direct.json()).toEqual({ error: 'Open this page in Dispatch.' });
    }
    expect((await content(999)).status).toBe(404);
  });

  it('keeps the framing ban on every other response', async () => {
    const { id } = await p.publish('Sign in', PAGE);
    const image = await p.publish('Flow', PNG);
    const all = [
      await fetch(`${s.base}/`), await fetch(`${s.base}/api/me`), await content(id, {}), await content(999), await content(image.id),
      // after a framed one: the switch is that response's only
      (await content(id), await fetch(`${s.base}/api/me`)),
    ];
    for (const r of all) {
      expect(r.headers.get('x-frame-options'), r.url).toBe('DENY');
      expect(r.headers.get('content-security-policy'), r.url).toContain("frame-ancestors 'none'");
    }
  });

  it('serves an image page as an image', async () => {
    const { id } = await p.publish('Flow', PNG);
    const r = await content(id, {});
    expect([r.status, r.headers.get('content-type')]).toEqual([200, 'image/png']);
    expect(Buffer.from(await r.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it('says when the file is gone', async () => {
    const { id } = await p.publish('Flow', PNG);
    rmSync(join(s.ctx.attachments.dir, 'pages'), { recursive: true });
    expect((await content(id, {})).status).toBe(404);
  });
});

it('the fake agent makes a mockup when it is asked for one', async () => {
  const s = await startServer({ DATA_DIR: mkdtempSync(join(tmpdir(), 'dsp-data-')) });
  await s.call('POST', '/projects', { key: 'AA', name: 'Alpha' });
  const worker = startWorker(s.port);
  await waitFor(() => s.ctx.hub.facts(s.ctx.workers.legacy().id), 'the worker');
  const { data } = await s.call('POST', '/plans', { topic: 'Shared sign-in', project_keys: ['AA'] });
  await waitFor(() => s.ctx.store.session(data.id)!.status === 'idle', 'the first turn');
  await s.call('POST', `/sessions/${data.id}/messages`, { text: 'Please make a mockup' });
  const pages = await waitFor(async () => {
    const r = await s.call('GET', `/sessions/${data.id}/pages`);
    return r.data.pages.length ? r.data.pages : null;
  }, 'the page');
  expect(pages).toMatchObject([{ name: 'Sign in', kind: 'html', versions: [{ version: 1 }] }]);
  const v = s.ctx.store.pageVersion(pages[0].versions[0].id)!;
  const text = (await s.ctx.attachments.readPage(data.id, v.file))!.data.toString();
  expect(text.match(/data-screen/g)!.length).toBeGreaterThanOrEqual(2);
  if (exe) expect(await checkPage(exe, text)).toEqual([]);
  await stopWorker(worker);
  await s.app.close();
}, 30_000);

it('lets others read pages, and tells open screens', async () => {
  const s = await startMultiUser({ DATA_DIR: mkdtempSync(join(tmpdir(), 'dsp-data-')) });
  const p = await planned(s, as('alice'));
  const sent: LiveEvent[] = [];
  s.ctx.bus.on((e) => void sent.push(e));
  const { id } = await p.publish('Sign in', PAGE);
  expect(sent).toContainEqual({ t: 'pages', session_id: p.id });
  const list = await s.call('GET', `/sessions/${p.id}/pages`, undefined, as('bob'));
  expect([list.status, list.data.pages[0].name]).toEqual([200, 'Sign in']);
  const page = await fetch(`${s.base}/api/page-versions/${id}/content`, { headers: { ...as('bob'), 'sec-fetch-dest': 'iframe' } });
  expect(page.status).toBe(200);
  // signed out: nothing
  expect((await fetch(`${s.base}/api/page-versions/${id}/content`, { headers: { 'sec-fetch-dest': 'iframe' } })).status).toBe(401);
  expect((await s.call('GET', '/sessions/999/pages', undefined, as('bob'))).status).toBe(404);
  await p.w.close();
  await s.app.close();
});

it('what a page is, is told by its first tag, and at once for any number of comments', () => {
  const kind = (text: string) => pageKind(new TextEncoder().encode(text));
  for (const html of ['<!doctype html><p>a', '\uFEFF \n<html>', '<!-- a --> <!----><!-- <b> -->\n<div>', '<P>']) expect(kind(html), html).toBe('html');
  for (const other of ['', 'text', '<!-- a -->', '<!-- never closed <p>', '<!-- a --> text <p>', '<?xml version="1.0"?>', '< p>']) expect(kind(other), other).toBeNull();
  const start = performance.now();
  // a pattern that can split these in many ways takes seconds for 30, and for ever for more
  expect(kind('<!--' + '--><!--'.repeat(28) + 'x')).toBeNull();
  expect(kind('<!--' + '--><!--'.repeat(500_000) + 'x')).toBeNull();
  expect(performance.now() - start).toBeLessThan(1500);
});
