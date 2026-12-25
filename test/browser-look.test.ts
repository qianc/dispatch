// DISP-317: `look`, a planning session's eyes: screenshots and errors of a screen on this machine.
import { once } from 'node:events';
import { connect, createServer, type AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { look, type LookInput } from '../src/worker/browser.ts';
import { planTools } from '../src/worker/mcp.ts';
import { children, exe, html, jpegSize, site } from './browser-helpers.ts';

describe.skipIf(!exe)('look', { timeout: 60_000 }, () => {
  let dir: string;
  let sites: { close: () => Promise<unknown> }[];
  const serve = async (...a: Parameters<typeof site>) => {
    const s = await site(...a);
    sites.push(s);
    return s;
  };
  const file = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    return name;
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dsp-look-'));
    sites = [];
  });
  afterEach(async () => {
    for (const s of sites) await s.close();
    expect(children()).toEqual([]);
  });

  it('gives a shot at phone and desktop width, of a server on this machine and of a file', async () => {
    const s = await serve((_req, res) => html(res, '<h1>Hello</h1>'));
    const r = await look(exe, dir, { target: s.url });
    expect(r.shots.map((x) => [x.width, jpegSize(x.jpeg).width])).toEqual([['phone', 390], ['desktop', 1280]]);
    expect(r.errors).toEqual([]);
    expect((await look(exe, dir, { target: s.url.replace('localhost', '127.0.0.1'), widths: ['phone'] })).shots).toHaveLength(1);
    const f = await look(exe, dir, { target: file('page.html', '<h1>File</h1>'), widths: ['desktop'] });
    expect(f.shots.map((x) => jpegSize(x.jpeg).width)).toEqual([1280]);
    expect(f.errors).toEqual([]);
  });

  it('shows the whole page, up to 4000 pixels, and no wider than the screen', async () => {
    const shot = async (style: string) => jpegSize((await look(exe, dir, { target: file('p.html', `<body style="margin:0"><div style="${style}"></div>`), widths: ['phone'] })).shots[0].jpeg);
    expect(await shot('height:2500px')).toEqual({ width: 390, height: 2500 });
    expect(await shot('height:9000px;width:900px')).toEqual({ width: 390, height: 4000 });
  });

  it("gives the page's errors: a throw, console.error, and what did not load", async () => {
    const s = await serve((req, res) => (req.url === '/' ? html(res, '<img src="/gone.png"><script>console.error("no data"); setTimeout(() => { throw new Error("it broke") })</script>') : void res.writeHead(404).end()));
    const { errors } = await look(exe, dir, { target: `${s.url}/`, widths: ['phone', 'desktop'] });
    // once each, although it was opened at two widths
    expect(errors.filter((e) => e.includes('it broke'))).toHaveLength(1);
    expect(errors).toContain('no data');
    expect(errors.some((e) => e.includes('404') && e.includes('/gone.png'))).toBe(true);
    expect(errors).toHaveLength(3);
  });

  it('does steps before the shot, and says which one failed', async () => {
    const page = file('steps.html', `<body style="margin:0"><input id="name"><button id="go">Go</button><div id="out"></div>
      <script>go.onclick = () => setTimeout(() => { out.innerHTML = name.value === 'Ann' ? '<p id="hi" style="height:3000px">Hi</p>' : 'who?' }, 200); let name = document.getElementById('name');
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') console.error('closed') })</script>`);
    const done = await look(exe, dir, { target: page, widths: ['phone'], steps: [{ do: 'type', selector: '#name', text: 'Ann' }, { do: 'click', selector: '#go' }, { do: 'wait', selector: '#hi' }, { do: 'press', text: 'Escape' }, { do: 'wait', ms: 50 }] });
    expect(jpegSize(done.shots[0].jpeg).height).toBeGreaterThan(3000);
    expect(done.errors).toEqual(['closed']);
    const failed = await look(exe, dir, { target: page, widths: ['phone'], steps: [{ do: 'type', selector: '#name', text: 'Bob' }, { do: 'click', selector: '#gone' }] });
    expect(failed.shots).toHaveLength(1);
    expect(failed.errors).toEqual([expect.stringMatching(/^Step 2 \(click #gone\) failed: /)]);
  });

  it("answers the app's API calls from a file of sample data", async () => {
    const s = await serve((req, res) => (req.url === '/' ? html(res, `<script>
      const get = (u, o) => fetch(u, o).then((r) => r.status + ' ' + (r.ok ? '' : 'refused')).catch(() => 'failed');
      fetch('/api/items').then((r) => r.json()).then(async (items) => console.error([items[0].title, await get('/api/items', { method: 'POST' }), await get('/real')].join(', ')));
    </script>`) : void res.writeHead(200).end('real')));
    file('api.json', JSON.stringify([{ url: '**/api/items', method: 'GET', status: 200, json: [{ title: 'Made up' }] }, { url: '**/api/**', status: 409, json: {} }]));
    const { errors } = await look(exe, dir, { target: `${s.url}/`, widths: ['phone'], api: 'api.json' });
    expect(errors).toContain('Made up, 409 refused, 200 ');
    expect(s.asked).toEqual(['/', '/real']);
    file('bad.json', '{"url": 1}');
    await expect(look(exe, dir, { target: `${s.url}/`, api: 'bad.json' })).rejects.toThrow(/bad\.json/);
    await expect(look(exe, dir, { target: `${s.url}/`, api: '../api.json' })).rejects.toThrow(/session folder/);
  });

  it('opens nothing but this machine and the session folder', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'dsp-look-out-'));
    writeFileSync(join(outside, 'secret.html'), 'secret');
    symlinkSync(join(outside, 'secret.html'), join(dir, 'link.html'));
    symlinkSync(outside, join(dir, 'linked'));
    mkdirSync(join(dir, 'folder'));
    for (const target of ['https://example.com/', 'http://localhost.example.com/', 'http://localhost@example.com/', 'http://192.168.1.1/', 'http://0.0.0.0/', 'ftp://localhost/', 'chrome://version', 'data:text/html,x', 'javascript:1',
      join(outside, 'secret.html'), `file://${outside}/secret.html`, '../secret.html', 'link.html', 'linked/secret.html', 'folder', 'gone.html', '', ' ']) {
      await expect(look(exe, dir, { target, widths: ['phone'] }), target).rejects.toThrow(/session folder|this machine/);
    }
  });

  it('comes back within 30 seconds from a page that never finishes, and says so', async () => {
    const s = await serve((req, res) => (req.url === '/' ? html(res, '<h1>Half</h1><img src="/never.png">') : undefined));
    const timed = async (input: LookInput) => {
      const started = Date.now();
      const r = await look(exe, dir, input);
      expect(Date.now() - started, input.target).toBeLessThan(30_000);
      return r;
    };
    file('stuck.html', '<script>setTimeout(() => { for (;;); }, 100)</script>');
    file('ok.html', 'ok');
    const [half, none, stuck, slow] = await Promise.all([
      timed({ target: `${s.url}/` }),
      timed({ target: `${s.url}/silent`, widths: ['phone'] }),
      timed({ target: 'stuck.html', widths: ['phone'] }),
      timed({ target: 'ok.html', widths: ['phone'], steps: Array.from({ length: 10 }, () => ({ do: 'wait' as const, ms: 9_000 })) }),
    ]);
    expect(half.errors).toEqual([expect.stringMatching(/did not finish loading/)]);
    expect(half.shots).toHaveLength(2);
    // nothing at all; a page that blocks the browser's tab; steps that take too long
    expect([none.shots, none.errors]).toEqual([[], [expect.stringMatching(/did not finish loading/)]]);
    expect([stuck.shots, stuck.errors]).toEqual([[], [expect.stringMatching(/endless loop/)]]);
    expect([slow.shots, slow.errors]).toEqual([[], [expect.stringMatching(/within 30 seconds/)]]);
  });

  it('says when nothing answers', async () => {
    // the client end of a connection: nobody listens on its port, and no other test can get it meanwhile
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const client = connect((server.address() as AddressInfo).port, '127.0.0.1');
    await once(client, 'connect');
    try {
      await expect(look(exe, dir, { target: `http://127.0.0.1:${client.localPort}/` })).rejects.toThrow(/ERR_CONNECTION_REFUSED/);
    } finally {
      client.destroy();
      server.close();
    }
  });

  it('is a tool that gives the images, then the errors as text', async () => {
    const tools = planTools(async () => undefined, dir);
    const run = (args: Record<string, unknown>) => (tools.find((t) => t.name === 'look')!.handler as (a: unknown, e: unknown) => Promise<{ content: { type: string; text?: string; mimeType?: string }[]; isError?: boolean }>)(args, {});
    const good = await run({ target: file('ok.html', '<p>ok') });
    expect(good.content.map((c) => c.type)).toEqual(['text', 'image', 'text', 'image', 'text']);
    expect(good.content[1].mimeType).toBe('image/jpeg');
    expect(good.content.at(-1)!.text).toBe('No errors on the page.');
    expect((await run({ target: file('bad.html', '<script>nope()</script>') })).content.at(-1)!.text).toMatch(/^Errors on the page:\n- .*nope is not defined/);
    expect(await run({ target: 'https://example.com' })).toMatchObject({ isError: true });
  });
});

describe("a planning session's tools", () => {
  it('reads the tracker, looks at screens and publishes pages; none of them changes an item', () => {
    expect(planTools(async () => undefined, '/tmp').map((t) => t.name)).toEqual(['list_projects', 'list_items', 'get_item', 'view_image', 'look', 'publish_page', 'page_comments', 'answer_comment', 'set_plan_info', 'set_phases', 'note_phase', 'close_note', 'propose_phase_removal', 'propose_finish', 'restore_page']);
  });
});
