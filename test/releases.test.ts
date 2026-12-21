import { execFileSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { labelReleased, matchesRepo } from '../src/server/releases.ts';
import { MANY_RELEASE_ITEMS } from '../src/shared/release.ts';
import type { ReleaseCapability, Repo } from '../src/shared/types.ts';
import { releasePrompt } from '../src/worker/prompts.ts';
import { DEFAULT_RUN_OPTIONS } from '../src/shared/types.ts';
import { startServer, startWorker, stopWorker, waitFor, OWNER } from './helpers.ts';

type Version = { tag?: string | null; tag_date?: string | null; file?: string | null; file_date?: string | null; file_tagged?: boolean; fetch_error?: string | null; tags?: { name: string; commit: string; date: string }[]; head?: string };
type Range = { from: string | null; to: string; list_to: string; items: { key: string; shas: string[] }[] };
type Msg = { t: string; req_id?: string; cmd?: { c: string } & Partial<Range>; spec?: { session_id: number; kind: string; branch: string | null; repos: Repo[]; release?: { version: string } } };

/** A hand-driven worker that answers release_version with `version`, and release_range with `range`. */
async function rawWorker(port: number, token: string, releases: ReleaseCapability[] | undefined, version: Version | Error = {}, range?: (r: Range) => unknown) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/worker`, { headers: { 'x-worker-token': token } });
  const got: Msg[] = [];
  ws.on('message', (d) => {
    const m = JSON.parse(String(d)) as Msg;
    got.push(m);
    if (m.t === 'cmd' && m.cmd?.c === 'release_version') {
      ws.send(JSON.stringify(version instanceof Error ? { t: 'cmd_result', req_id: m.req_id, ok: false, error: version.message } : { t: 'cmd_result', req_id: m.req_id, ok: true, data: version }));
    }
    if (m.t === 'cmd' && m.cmd?.c === 'release_range' && range) ws.send(JSON.stringify({ t: 'cmd_result', req_id: m.req_id, ok: true, data: range(m.cmd as Range) }));
  });
  await new Promise((r) => ws.once('open', r));
  const facts = releases === undefined ? undefined : { os: 'linux', hostname: 'h', slots: 3, free_slots: 3, claude_accounts: [], github_accounts: [], local_repo_dirs: [], releases };
  ws.send(JSON.stringify({ t: 'hello', live: [], ...(facts ? { facts } : { claude_accounts: [] }) }));
  return { ws, got, starts: () => got.filter((m) => m.t === 'start').map((m) => m.spec!) };
}

const cap = (repo: string, over: Partial<ReleaseCapability> = {}): ReleaseCapability => ({ repo, label_prefix: 'rel:', command: './release.sh {version} --yes', notes: null, ...over });

describe('matching a worker release to a repo', () => {
  const gh = (id: number, owner: string, name: string): Repo => ({ id, project_id: 1, github_owner: owner, github_name: name, default_branch: 'main', check_command: null, local_path: null, worktree_from: null, setup_command: null, kind: 'github' });
  const local: Repo = { ...gh(3, 'local', 'tool'), kind: 'local', local_path: '/home/me/tool', worker_id: 7 };
  const hosted: Repo = { ...gh(4, 'hosted', 'srv'), kind: 'hosted' };

  it('matches owner/name, a unique repo name, or a local path on the same worker; never hosted', () => {
    const repos = [gh(1, 'me', 'app'), gh(2, 'other', 'lib'), local, hosted];
    expect(matchesRepo(cap('ME/App'), repos[0], 7, repos)).toBe(true);
    expect(matchesRepo(cap('app'), repos[0], 7, repos)).toBe(true);
    expect(matchesRepo(cap('me/lib'), repos[1], 7, repos)).toBe(false);
    expect(matchesRepo(cap('/home/me/tool/'), local, 7, repos)).toBe(true);
    expect(matchesRepo(cap('/home/me/tool'), local, 8, repos)).toBe(false);
    expect(matchesRepo(cap('tool'), local, 7, repos)).toBe(true);
    expect(matchesRepo(cap('srv'), hosted, 7, repos)).toBe(false);
    const twins = [gh(1, 'me', 'x'), gh(2, 'other', 'x')];
    expect(matchesRepo(cap('x'), twins[0], 7, twins)).toBe(false);
    expect(matchesRepo(cap('other/x'), twins[1], 7, twins)).toBe(true);
  });

  it('tells the release agent the version, label, command, items and when to label', () => {
    const text = releasePrompt({
      session_id: 1, kind: 'release', project_key: 'HC', project_name: 'Home', importance_scale: [], effort_scale: [], title: 't', branch: null,
      repos: [gh(1, 'me', 'app')], items: [{ key: 'HC-1', type: 'backlog', title: 'Dark mode', modules: [] } as never], source: null, prompt: '', force_plan: false,
      options: DEFAULT_RUN_OPTIONS, claude_account: null, github_account: null, resume: null, resume_note: null,
      release: { repo_id: 1, cap_repo: 'me/app', version: 'v1.5.0', label_prefix: 'rel:', command: './release.sh {version} --yes', notes: 'Credential is here.', last_version: 'v1.4.2' },
    }, [{ label: '.dispatch.md from /x', text: 'Changelog rules' }]);
    expect(text).toContain('`./release.sh v1.5.0 --yes`');
    expect(text).toContain('`rel:v1.5.0`');
    expect(text).toContain('last release: `v1.4.2`');
    expect(text).toContain('HC-1 · backlog · Dark mode');
    expect(text).toContain('Only after the release succeeded');
    expect(text).toContain('Credential is here.');
    expect(text).toContain('Changelog rules');
  });

  it('tells a release line its tag and version file (DISP-309)', () => {
    const text = releasePrompt({
      session_id: 1, kind: 'release', project_key: 'HC', project_name: 'Home', importance_scale: [], effort_scale: [], title: 't', branch: null,
      repos: [gh(1, 'me', 'server')], items: [], source: null, prompt: '', force_plan: false,
      options: DEFAULT_RUN_OPTIONS, claude_account: null, github_account: null, resume: null, resume_note: null,
      release: { repo_id: 1, cap_repo: 'me/server', version: '0.3.1', label_prefix: 'skill-rel:', command: null, notes: null, last_version: '0.3.0', tag_prefix: 'skill-v', version_file: 'skill/VERSION' },
    });
    expect(text).toContain('its tags are `skill-vX.Y.Z` (this one: `skill-v0.3.1`) and its version file is `skill/VERSION`');
    expect(text).toContain('tag the changelog commit `skill-v0.3.1`');
  });

  it('tells an edge release its channel and commit, and to label nothing (DISP-279)', () => {
    const text = releasePrompt({
      session_id: 1, kind: 'release', project_key: 'HC', project_name: 'Home', importance_scale: [], effort_scale: [], title: 't', branch: null,
      repos: [gh(1, 'me', 'app')], items: [], source: null, prompt: '', force_plan: false,
      options: DEFAULT_RUN_OPTIONS, claude_account: null, github_account: null, resume: null, resume_note: null,
      release: { repo_id: 1, cap_repo: 'me/app', version: 'v0.19.0-edge.3', label_prefix: 'rel:', command: './release.sh {version} --channel {channel} --commit {commit} --yes', notes: null, last_version: 'v0.19.0-edge.2', channel: 'edge', commit: 'abc1234', labels: false, changelog: 'CHANGELOG-edge.md' },
    });
    expect(text).toContain('`./release.sh v0.19.0-edge.3 --channel edge --commit abc1234 --yes`');
    expect(text).toContain('It packages commit `abc1234`');
    expect(text).toContain('`CHANGELOG-edge.md`');
    expect(text).toContain('never call `release_items`');
    expect(text).not.toContain('Only after the release succeeded');
  });
});

describe('releases from the interface', () => {
  let s: Awaited<ReturnType<typeof startServer>>;
  let b: { id: number; secret: string };
  const done = (title: string, type: 'backlog' | 'bug' = 'backlog', labels: string[] = []) => {
    return s.ctx.store.createItem(s.ctx.store.projectByKey('REL')!.id, { title, type, body_md: '', status: 'done', importance: 2, effort: null, source_id: null, labels });
  };
  beforeEach(async () => {
    s = await startServer();
    await s.call('POST', '/projects', { key: 'REL', name: 'Releases' });
    await s.call('POST', '/projects/REL/repos', { github_owner: 'me', github_name: 'app' });
    const made = s.ctx.workers.create('b', 'the release machine', OWNER);
    b = { id: made.worker.id, secret: made.secret };
  });
  afterEach(() => s.app.close());

  it('lists only connected workers whose config offers a release of a repo; old workers offer none', async () => {
    const old = await rawWorker(s.port, 'test-token', undefined);
    await waitFor(() => s.ctx.hub.connectedIds().length === 1, 'old worker');
    expect((await s.call('GET', '/projects/REL/releases')).data).toEqual([]);
    const wb = await rawWorker(s.port, b.secret, [cap('me/app'), cap('me/other')]);
    await waitFor(() => s.ctx.hub.connectedIds().length === 2, 'worker b');
    expect((await s.call('GET', '/projects/REL/releases')).data).toEqual([
      { worker_id: b.id, worker: 'b', repo_id: expect.any(Number), repo: 'me/app', cap_repo: 'me/app', label_prefix: 'rel:', command: './release.sh {version} --yes', notes: null, tag_prefix: null, version_file: null, channels: [] },
    ]);
    wb.ws.close();
    await waitFor(() => s.ctx.hub.connectedIds().length === 1, 'b gone');
    expect((await s.call('GET', '/projects/REL/releases')).data).toEqual([]);
    old.ws.close();
  });

  it('proposes the next version from the tag, the VERSION file or the labels', async () => {
    const wb = await rawWorker(s.port, b.secret, [cap('me/app')], { tag: 'v1.4.2', file: null });
    await waitFor(() => s.ctx.hub.isConnected(b.id), 'b');
    const repo_id = s.ctx.store.repos(s.ctx.store.projectByKey('REL')!.id)[0].id;
    done('Old', 'backlog', ['rel:v1.4.2']);
    done('Fix', 'bug');
    const q = `/projects/REL/releases/proposal?worker_id=${b.id}&repo_id=${repo_id}`;
    expect((await s.call('GET', q)).data).toMatchObject({ last: { version: 'v1.4.2', from: 'tag' }, proposed: 'v1.4.3', bump: 'patch', items: [{ title: 'Fix', type: 'bug' }] });
    done('Feature');
    expect((await s.call('GET', q)).data).toMatchObject({ proposed: 'v1.5.0', bump: 'minor' });
    wb.ws.close();

    // the tags cannot be read: the labels still say where the last release was
    const wc = await rawWorker(s.port, b.secret, [cap('me/app')], new Error('no network'));
    await waitFor(() => s.ctx.hub.isConnected(b.id), 'b again');
    done('Later', 'backlog', ['rel:v2.0.0']);
    done('After it');
    const res = (await s.call('GET', q)).data;
    expect(res).toMatchObject({ last: { version: 'v2.0.0', from: 'label' }, proposed: 'v2.1.0' });
    expect(res.warning).toMatch(/no network/);
    expect((await s.call('GET', `/projects/REL/releases/proposal?worker_id=${b.id}&repo_id=999`)).status).toBe(400);
    wc.ws.close();
  });

  it('offers each release line of a repo, and reads a line by its tag prefix and version file (DISP-309)', async () => {
    const skill = cap('me/app', { label_prefix: 'skill-rel:', tag_prefix: 'skill-v', version_file: 'skill/VERSION' });
    const since = new Date(Date.now() - 5 * 86_400_000).toISOString();
    const wb = await rawWorker(s.port, b.secret, [cap('me/app'), skill], { tag: '0.3.0', tag_date: since, file: '0.3.0', file_date: since, file_tagged: true });
    await waitFor(() => s.ctx.hub.isConnected(b.id), 'b');
    const opts = (await s.call('GET', '/projects/REL/releases')).data;
    expect(opts.map((o: { label_prefix: string }) => o.label_prefix)).toEqual(['rel:', 'skill-rel:']);
    expect(opts[1]).toMatchObject({ tag_prefix: 'skill-v', version_file: 'skill/VERSION' });
    const old = done('Before the skill release');
    s.ctx.store.db.run('UPDATE items SET done_at = ? WHERE id = ?', new Date(Date.now() - 9 * 86_400_000).toISOString(), old.id);
    done('Skill fix', 'bug');
    const q = `/projects/REL/releases/proposal?worker_id=${b.id}&repo_id=${opts[1].repo_id}&label_prefix=skill-rel:`;
    expect((await s.call('GET', q)).data).toMatchObject({ last: { version: '0.3.0', from: 'tag' }, proposed: '0.3.1', items: [{ title: 'Skill fix' }], older: 1, label_prefix: 'skill-rel:' });
    expect(wb.got.find((m) => m.cmd?.c === 'release_version')!.cmd).toMatchObject({ tag_prefix: 'skill-v', version_file: 'skill/VERSION' });
    wb.ws.close();
  });

  describe('the items of a release', () => {
    const past = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const age = (id: number, days: number) => s.ctx.store.db.run('UPDATE items SET done_at = ? WHERE id = ?', past(days), id);
    const worker = async (version: Version) => {
      const w = await rawWorker(s.port, b.secret, [cap('me/app')], version);
      await waitFor(() => s.ctx.hub.isConnected(b.id), 'b');
      const repo_id = s.ctx.store.repos(s.ctx.store.projectByKey('REL')!.id)[0].id;
      return { w, repo_id, q: `/projects/REL/releases/proposal?worker_id=${b.id}&repo_id=${repo_id}` };
    };

    it('holds only the items done since the last release, and says how many older ones have no label', async () => {
      const date = past(5);
      const { w, repo_id, q } = await worker({ tag: 'v0.20.0', tag_date: past(9), file: '0.21.0', file_date: date, file_tagged: true });
      age(done('Long ago').id, 30);
      const fresh = done('Fresh', 'bug');
      const res = (await s.call('GET', q)).data;
      expect(res).toMatchObject({ last: { version: '0.21.0', from: 'file', date }, proposed: '0.21.1', items: [{ title: 'Fresh' }], older: 1 });
      expect(res.warning).toBeUndefined();

      const started = await s.call('POST', '/projects/REL/releases', { worker_id: b.id, repo_id, version: '0.21.1' });
      expect(started.data.item_ids).toEqual([fresh.id]);
      w.ws.close();
    });

    it('dates a release known only from labels by those labels', async () => {
      const { w, q } = await worker({ tag: null, file: null });
      const shipped = done('Shipped', 'backlog', ['rel:v1.0.0']);
      s.ctx.store.db.run('UPDATE items SET updated_at = ? WHERE id = ?', past(5), shipped.id);
      age(done('Before').id, 9);
      done('After');
      expect((await s.call('GET', q)).data).toMatchObject({ last: { version: 'v1.0.0', from: 'label', date: s.ctx.store.item(shipped.id)!.updated_at }, items: [{ title: 'After' }], older: 1 });
      w.ws.close();
    });

    it('warns when the list cannot be bounded, the tags cannot be fetched, or VERSION has no tag', async () => {
      const { w, q } = await worker({ tag: null, file: '0.21.0', file_date: null, file_tagged: false, fetch_error: 'no route to host' });
      age(done('Long ago').id, 30);
      const res = (await s.call('GET', q)).data;
      expect(res).toMatchObject({ last: { version: '0.21.0', date: null }, items: [{ title: 'Long ago' }], older: 0 });
      expect(res.warning).toMatch(/no route to host/);
      expect(res.warning).toMatch(/VERSION file says 0\.21\.0, but b has no tag/);
      expect(res.warning).toMatch(/every done item/);
      w.ws.close();
    });

    it('leaves out items of another release line, and items merged only into another repo', async () => {
      const { w, repo_id, q } = await worker({ tag: 'v1.0.0', tag_date: past(5) });
      const store = s.ctx.store;
      const project = store.projectByKey('REL')!;
      const other = (await s.call('POST', '/projects/REL/repos', { github_owner: 'me', github_name: 'convert' })).data;
      const merge = (repo: number, number: number, state: 'merged' | 'open', ...items: { id: number }[]) => {
        const session = store.createSession({ started_by: OWNER, project_id: project.id, kind: 'work', title: 't', status: 'completed', force_plan: false, branch: `b${number}`, initial_prompt: 'x', source_id: null, item_ids: items.map((i) => i.id), options: DEFAULT_RUN_OPTIONS, claude_account: null, worker_id: b.id });
        store.db.run("INSERT INTO pull_requests (session_id, repo_id, number, url, state, head_ref) VALUES (?, ?, ?, '', ?, 'b')", session.id, repo, number, state);
      };
      done('Shipped in convert', 'backlog', ['convert:v0.3.0']);
      merge(other.id, 1, 'merged', done('Only in convert'));
      merge(other.id, 2, 'open', done('Convert, not merged yet'));
      const here = done('In app');
      merge(repo_id, 3, 'merged', here);
      const both = done('In both');
      merge(repo_id, 4, 'merged', both);
      merge(other.id, 5, 'merged', both);
      done('No pull request');
      const titles = (await s.call('GET', q)).data.items.map((i: { title: string }) => i.title);
      expect(titles.sort()).toEqual(['Convert, not merged yet', 'In app', 'In both', 'No pull request']);
      const started = await s.call('POST', '/projects/REL/releases', { worker_id: b.id, repo_id, version: 'v1.1.0' });
      expect(started.data.item_ids).toHaveLength(4);
      w.ws.close();
    });

    it('starts the items at the newest release that labelled items, not at a pre-release tag (DISP-278)', async () => {
      const c = 'a'.repeat(40);
      const { w, repo_id, q } = await worker({
        tag: 'v0.19.0-edge.2', tag_date: past(2), file: 'v0.19.0-edge.2', file_date: past(2), head: c,
        tags: [{ name: 'v0.18.0', commit: c, date: past(20) }, { name: 'v0.19.0-edge.1', commit: c, date: past(10) }, { name: 'v0.19.0-edge.2', commit: c, date: past(2) }],
      });
      age(done('Before the Beta').id, 30);
      const one = done('In edge.1');
      age(one.id, 15);
      const two = done('In edge.2', 'bug');
      age(two.id, 5);
      const after = done('After edge.2', 'bug');
      const res = (await s.call('GET', q)).data;
      expect(res).toMatchObject({ last: { version: 'v0.19.0-edge.2', from: 'tag' }, since: { version: 'v0.18.0', from: 'tag' }, proposed: 'v0.19.0', bump: 'release', older: 1, channel: null });
      expect(res.items.map((i: { title: string }) => i.title).sort()).toEqual(['After edge.2', 'In edge.1', 'In edge.2']);
      const post = (version: string) => s.call('POST', '/projects/REL/releases', { worker_id: b.id, repo_id, version });
      expect((await post('v0.19.0-edge.2')).status).toBe(409); // still the last one: a version at or below it is refused
      expect((await post('v0.18.5')).status).toBe(409);
      expect((await post('v0.19.0')).data.item_ids.sort()).toEqual([one.id, two.id, after.id].sort());
      w.ws.close();
    });

    it('asks for confirmation before it labels many items', async () => {
      const { w, repo_id } = await worker({ tag: 'v1.0.0', tag_date: past(5) });
      for (let i = 0; i <= MANY_RELEASE_ITEMS; i++) done(`Item ${i}`, 'bug');
      const refused = await s.call('POST', '/projects/REL/releases', { worker_id: b.id, repo_id, version: 'v1.0.1' });
      expect(refused.status).toBe(409);
      expect(refused.data.error).toMatch(new RegExp(`label ${MANY_RELEASE_ITEMS + 1} items`));
      expect((await s.call('POST', '/projects/REL/releases', { worker_id: b.id, repo_id, version: 'v1.0.1', confirm_many: true })).status).toBe(200);
      w.ws.close();
    });

    it('keeps the date an item became done through edits, and a new date when it is done again', async () => {
      const store = s.ctx.store;
      const it = done('Item');
      expect(it.done_at).toBeTruthy();
      age(it.id, 3);
      const before = store.item(it.id)!.done_at;
      expect(store.updateItem(it.id, { labels: ['x'] }).done_at).toBe(before);
      expect(store.updateItem(it.id, { status: 'todo' }).done_at).toBeNull();
      const again = store.updateItem(it.id, { status: 'done' }).done_at!;
      expect(Date.parse(again)).toBeGreaterThan(Date.parse(before!));
      const open = store.createItem(store.projectByKey('REL')!.id, { title: 'Open', type: 'bug', body_md: '', status: 'todo', importance: 2, effort: null, source_id: null, labels: [] });
      expect(open.done_at).toBeNull();
    });
  });

  describe('labelling without keys', () => {
    const past = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const age = (it: { id: number }, days: number) => {
      s.ctx.store.db.run('UPDATE items SET done_at = ? WHERE id = ?', past(days), it.id);
      return it;
    };
    const shipped = (version: string, days: number) => {
      const it = done(`In ${version}`, 'backlog', [`rel:${version}`]);
      s.ctx.store.db.run('UPDATE items SET updated_at = ? WHERE id = ?', past(days), it.id);
      return it;
    };
    const label = (version: string, since?: string, keys?: { id: number }[]) => {
      const items = keys?.map((k) => s.ctx.store.item(k.id)!);
      return labelReleased(s.ctx.store, s.ctx.store.projectByKey('REL')!.id, 'rel:', version, items, undefined, since).map((i) => i.title);
    };
    const many = () => { for (let i = 0; i <= MANY_RELEASE_ITEMS; i++) done(`Item ${i}`); };

    it('takes only the items done since the last release, and none of another line', () => {
      shipped('v1.0.0', 5);
      age(done('Before'), 9);
      done('Other line', 'backlog', ['convert:v0.3.0']);
      const after = done('After');
      expect(label('v1.1.0')).toEqual(['After']);
      expect(s.ctx.store.item(after.id)!.labels).toEqual(['rel:v1.1.0']);
    });

    it('lets a given date win over the labels, earlier or later', () => {
      shipped('v1.0.0', 5);
      age(done('Nine days ago'), 9);
      age(done('Two days ago'), 2);
      age(done('Today'), 0);
      expect(label('v1.1.0', past(1))).toEqual(['Today']);
      expect(label('v1.1.0', past(20)).sort()).toEqual(['Nine days ago', 'Two days ago']);
    });

    it('refuses a long list with no date and labels nothing, until a date or keys are given', () => {
      many();
      expect(() => label('v1.0.0')).toThrow(new RegExp(`${MANY_RELEASE_ITEMS + 1} done items.*since.*keys`));
      const items = s.ctx.store.items(s.ctx.store.projectByKey('REL')!.id);
      expect(items.flatMap((i) => i.labels)).toEqual([]);
      expect(label('v1.0.0', undefined, [items[0]])).toEqual([items[0].title]);
      expect(label('v1.0.1', past(1))).toHaveLength(MANY_RELEASE_ITEMS);
    });

    it('treats empty keys as no keys, so they are refused too', () => {
      many();
      expect(() => label('v1.0.0', undefined, [])).toThrow(/since/);
    });

    it('labels a short list with no date: a first release', () => {
      age(done('Old'), 400);
      done('New');
      expect(label('v0.1.0').sort()).toEqual(['New', 'Old']);
    });

    it('does not refuse a long list when the last release is dated', () => {
      shipped('v1.0.0', 5);
      many();
      expect(label('v1.1.0')).toHaveLength(MANY_RELEASE_ITEMS + 1);
    });

    it('finishes a version that was labelled in part, instead of dating the rest out', () => {
      shipped('v1.0.0', 30);
      const first = age(done('First'), 9);
      age(done('Second'), 9);
      label('v1.1.0', undefined, [first]);
      expect(label('v1.1.0')).toEqual(['Second']);
    });

    it('refuses a date it cannot read, because that would bound nothing', () => {
      done('Item');
      for (const bad of ['v1.4.0', '1', '']) expect(() => label('v1.0.0', bad)).toThrow(/not a date/);
      expect(s.ctx.store.items(s.ctx.store.projectByKey('REL')!.id)[0].labels).toEqual([]);
    });

    it('keeps explicit keys as they were: older items and other lines can be labelled', () => {
      shipped('v1.0.0', 5);
      const old = age(done('Old'), 30);
      expect(label('v1.1.0', undefined, [old])).toEqual(['Old']);
    });
  });

  it('starts a release session on the worker that offers it, after checking the version', async () => {
    const wa = await rawWorker(s.port, 'test-token', []);
    const wb = await rawWorker(s.port, b.secret, [cap('me/app')], { tag: 'v1.4.2' });
    await waitFor(() => s.ctx.hub.connectedIds().length === 2, 'both');
    const repo_id = s.ctx.store.repos(s.ctx.store.projectByKey('REL')!.id)[0].id;
    const post = (version: string, worker_id = b.id) => s.call('POST', '/projects/REL/releases', { worker_id, repo_id, version });

    expect((await post('1.5.0')).data.error).toMatch(/No done items/);
    const feat = done('Feature');
    done('Shipped', 'backlog', ['rel:v1.4.0']);
    expect((await post('1.5')).status).toBe(400);
    expect((await post('v1.4.0')).status).toBe(409);
    expect((await post('v1.5.0', s.ctx.workers.legacy().id)).status).toBe(400);

    const res = await post('1.5.0');
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ kind: 'release', worker_id: b.id, branch: null, item_ids: [feat.id], release: { version: 'v1.5.0', label_prefix: 'rel:', last_version: 'v1.4.2' } });
    await waitFor(() => wb.starts().length === 1, 'start on b');
    expect(wa.starts()).toEqual([]);
    const spec = wb.starts()[0];
    expect(spec).toMatchObject({ kind: 'release', branch: null, release: { version: 'v1.5.0' } });
    expect(spec.repos.map((r) => r.github_name)).toEqual(['app']);
    expect((await post('1.6.0')).status).toBe(409); // one release of a repo at a time

    // only the release session labels, only done items, with its own version
    const sessions = s.ctx.sessions;
    const other = done('Other');
    await expect(sessions.rpc(res.data.id, 'release_items', { keys: ['REL-999'] })).rejects.toThrow(/No item/);
    const open = s.ctx.store.createItem(s.ctx.store.projectByKey('REL')!.id, { title: 'Open', type: 'bug', body_md: '', status: 'todo', importance: 2, effort: null, source_id: null, labels: [] });
    await expect(sessions.rpc(res.data.id, 'release_items', { keys: [open.key] })).rejects.toThrow(/Only done items/);
    await expect(sessions.rpc(res.data.id, 'propose', {})).rejects.toThrow(/release session cannot/);
    // the sweep files what it finds, in its own project, linked to the session (DISP-249)
    const filed = (await sessions.rpc(res.data.id, 'create_item', { type: 'bug', title: 'Found while releasing', body_md: 'x', importance: 2, effort: null })) as { id: number };
    const found = s.ctx.store.item(filed.id)!;
    expect(found.project_id).toBe(s.ctx.store.projectByKey('REL')!.id);
    expect(s.ctx.store.source(found.source_id!)).toMatchObject({ kind: 'agent_session', session_id: res.data.id });
    expect(await sessions.rpc(res.data.id, 'release_items', { keys: [feat.key, other.key] })).toEqual({ released: [feat.key, other.key], label: 'rel:v1.5.0' });
    expect(s.ctx.store.item(feat.id)!.labels).toEqual(['rel:v1.5.0']);
    const work = (await s.call('POST', '/projects/REL/batches', { prompt: 'x' })).data;
    await expect(sessions.rpc(work.id, 'release_items', { keys: [feat.key] })).rejects.toThrow(/Only a release session/);
    wa.ws.close();
    wb.ws.close();
  });
});

describe('release channels (DISP-279, DISP-280)', () => {
  let s: Awaited<ReturnType<typeof startServer>>;
  let b: { id: number; secret: string };
  const [B, E1, E2, H, OLD] = ['b', 'e', 'f', 'd', 'c'].map((x) => x.repeat(40));
  const channels = [
    { name: 'edge', default: false, pre: 'edge', labels: false, command: './release.sh {version} --channel {channel} --yes', changelog: 'CHANGELOG-edge.md' },
    { name: 'beta', default: true, pre: null, labels: true, command: './release.sh {version} --commit {commit} --yes', changelog: null },
  ];
  beforeEach(async () => {
    s = await startServer();
    await s.call('POST', '/projects', { key: 'CH', name: 'Channels' });
    await s.call('POST', '/projects/CH/repos', { github_owner: 'me', github_name: 'app' });
    const made = s.ctx.workers.create('b', 'the release machine', OWNER);
    b = { id: made.worker.id, secret: made.secret };
  });
  afterEach(() => s.app.close());

  it('proposes per channel, packages a chosen commit after the last Beta, and an edge build labels nothing', async () => {
    const project = s.ctx.store.projectByKey('CH')!;
    const done = (title: string) => s.ctx.store.createItem(project.id, { title, type: 'bug', body_md: '', status: 'done', importance: 2, effort: null, source_id: null, labels: [] });
    const [a, c, tip] = [done('In edge.1'), done('In edge.2'), done('On the tip')];
    // the history: v0.18.0 at B, then E1 (edge.1), E2 (edge.2), H (the tip); each item's work lands at its commit
    const at: Record<string, string[]> = { [E1]: [a.key], [E2]: [a.key, c.key], [H]: [a.key, c.key, tip.key] };
    const ranges: Range[] = [];
    const w = await rawWorker(s.port, b.secret, [cap('me/app', { channels })], {
      tag: 'v0.19.0-edge.2', tag_date: new Date().toISOString(), file: null, head: H,
      tags: [{ name: 'v0.18.0', commit: B, date: '2026-01-01T00:00:00Z' }, { name: 'v0.19.0-edge.1', commit: E1, date: '2026-02-01T00:00:00Z' }, { name: 'v0.19.0-edge.2', commit: E2, date: '2026-03-01T00:00:00Z' }],
    }, (r) => {
      ranges.push(r);
      const commits = [H, E2, E1].filter((x) => x === r.list_to || at[r.list_to].length > at[x].length).map((sha) => ({ sha, date: '', subject: sha[0] }));
      const end = commits.find((x) => x.sha.startsWith(r.to))?.sha;
      return { commits, keys: end ? at[end].filter((k) => r.items.some((i) => i.key === k)) : null };
    });
    await waitFor(() => s.ctx.hub.isConnected(b.id), 'b');
    const repo_id = s.ctx.store.repos(project.id)[0].id;
    const q = (extra = '') => s.call('GET', `/projects/CH/releases/proposal?worker_id=${b.id}&repo_id=${repo_id}${extra}`);
    const titles = (res: { data: { items: { title: string }[] } }) => res.data.items.map((i) => i.title).sort();

    // Beta, the default: the latest edge build's commit and version; an older commit after the last Beta can be picked
    const beta = await q();
    expect(beta.data).toMatchObject({ channel: { name: 'beta' }, commit: E2, proposed: 'v0.19.0', command: channels[1].command, older: 1 });
    expect(beta.data.commits.map((x: { sha: string }) => x.sha)).toEqual([E2, E1]);
    expect(titles(beta)).toEqual(['In edge.1', 'In edge.2']);
    expect(ranges.at(-1)).toMatchObject({ from: B, to: E2, list_to: E2 });
    const older = await q(`&commit=${E1.slice(0, 10)}`);
    expect(older.data).toMatchObject({ commit: E1 });
    expect(titles(older)).toEqual(['In edge.1']);
    expect((await q(`&commit=${OLD}`)).status).toBe(400); // before the last Beta, or not on main
    expect((await q('&channel=nightly')).status).toBe(400);

    // edge: always the tip, the next edge build, every item since the Beta, none labelled
    const edge = await q('&channel=edge');
    expect(edge.data).toMatchObject({ channel: { name: 'edge', labels: false }, commit: H, commits: [], proposed: 'v0.19.0-edge.3', older: 0 });
    expect(titles(edge)).toEqual(['In edge.1', 'In edge.2', 'On the tip']);
    const post = (body: object) => s.call('POST', '/projects/CH/releases', { worker_id: b.id, repo_id, ...body });
    expect((await post({ channel: 'edge', version: 'v0.19.0' })).status).toBe(400); // not an edge version
    const started = await post({ channel: 'edge', version: 'v0.19.0-edge.3' });
    expect(started.data).toMatchObject({ release: { channel: 'edge', commit: H, labels: false, changelog: 'CHANGELOG-edge.md', command: channels[0].command } });
    await expect(s.ctx.sessions.rpc(started.data.id, 'release_items', { keys: [a.key] })).rejects.toThrow(/labels no items/);
    s.ctx.store.db.run("UPDATE sessions SET status = 'completed' WHERE id = ?", started.data.id);

    // a Beta of the older commit labels only what is in it
    const shipped = await post({ channel: 'beta', commit: E1, version: '0.19.0' });
    expect(shipped.data).toMatchObject({ item_ids: [a.id], release: { channel: 'beta', commit: E1, labels: true, version: 'v0.19.0' } });
    expect(await s.ctx.sessions.rpc(shipped.data.id, 'release_items', { keys: [a.key] })).toEqual({ released: [a.key], label: 'rel:v0.19.0' });
    w.ws.close();
  });

  it('reads a channel package from git: merge commits by their commit, squash merges by the merge commit or the key', async () => {
    const { Workspaces } = await import('../src/worker/workspace.ts');
    const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    const dir = mkdtempSync(join(tmpdir(), 'dsp-range-'));
    const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, env: ENV, encoding: 'utf8' }).trim();
    let n = 0;
    const commit = (message: string) => {
      writeFileSync(join(dir, `f${n++}.txt`), 'x');
      git('add', '.');
      git('commit', '-m', message);
      return git('rev-parse', 'HEAD');
    };
    const merged = (branch: string) => {
      git('checkout', '-q', '-b', branch);
      const head = commit(`work on ${branch}`);
      git('checkout', '-q', 'main');
      git('merge', '--no-ff', '-q', '-m', `Merge branch ${branch}`, branch);
      return head;
    };
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    commit('CH-5: old work (#1)');
    git('tag', '-a', 'v0.18.0', '-m', 'Beta');
    const beta = git('rev-parse', 'HEAD');
    const before = merged('one'); // CH-1, a merge commit before P
    commit('CH-2: squashed (#2)'); // CH-2, squashed: found by its key
    commit('CH-30: another item'); // not CH-3
    const p = git('rev-parse', 'HEAD');
    git('tag', '-a', 'v0.19.0-edge.1', '-m', 'edge');
    const later = merged('two'); // CH-4, a merge commit after P
    const squash = commit('Squashed work (#6)'); // CH-6, squashed with its merge commit recorded
    const tip = git('rev-parse', 'HEAD');
    const ws = new Workspaces(mkdtempSync(join(tmpdir(), 'dsp-ws-')), 'file:///none');
    const repo: Repo = { id: 1, project_id: 1, github_owner: 'local', github_name: 'app', default_branch: 'main', check_command: null, local_path: dir, worktree_from: null, setup_command: null, kind: 'local' };
    const version = await ws.releaseVersion(repo);
    expect(version).toMatchObject({ tag: 'v0.19.0-edge.1', head: tip });
    expect(version.tags).toEqual(expect.arrayContaining([{ name: 'v0.18.0', commit: beta, date: expect.any(String) }, { name: 'v0.19.0-edge.1', commit: p, date: expect.any(String) }]));
    const items = [
      { key: 'CH-1', shas: [before] }, { key: 'CH-2', shas: ['0'.repeat(40)] }, { key: 'CH-3', shas: [] },
      { key: 'CH-4', shas: [later] }, { key: 'CH-5', shas: [] }, { key: 'CH-6', shas: [squash, '1'.repeat(40)] },
    ];
    const atP = await ws.releaseRange(repo, { from: beta, to: p, list_to: tip, items });
    expect(atP.keys).toEqual(['CH-1', 'CH-2']);
    // first parent only: the branch commits are not offered
    expect(atP.commits.map((c) => c.sha)).toEqual(git('rev-list', '--first-parent', `${beta}..${tip}`).split('\n'));
    expect((await ws.releaseRange(repo, { from: beta, to: tip, list_to: tip, items })).keys).toEqual(['CH-1', 'CH-2', 'CH-4', 'CH-6']);
    expect((await ws.releaseRange(repo, { from: p, to: tip, list_to: tip, items })).keys).toEqual(['CH-4', 'CH-6']);
    expect((await ws.releaseRange(repo, { from: p, to: beta, list_to: tip, items })).keys).toBeNull(); // before the last release
    await expect(ws.releaseRange(repo, { from: '--all', to: tip, list_to: tip, items })).rejects.toThrow(/Not a commit/);
  });
});

describe('a release end to end on a local repo', () => {
  const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: ENV, encoding: 'utf8' }).trim();
  let s: Awaited<ReturnType<typeof startServer>>;
  let worker: ChildProcess | null = null;
  afterEach(async () => {
    if (worker) await stopWorker(worker);
    worker = null;
    await s.app.close();
  });

  const setup = async (command: string) => {
    const root = mkdtempSync(join(tmpdir(), 'dsp-rel-'));
    const dir = join(root, 'tool');
    execFileSync('git', ['init', '-b', 'main', dir]);
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    writeFileSync(join(dir, '.dispatch.md'), 'Release rules\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'init');
    git(dir, 'tag', 'v1.2.0');
    s = await startServer();
    worker = startWorker(s.port, { LOCAL_REPO_DIRS: root, WORKSPACES_DIR: mkdtempSync(join(tmpdir(), 'dsp-ws-')), RELEASES: JSON.stringify([{ repo: dir, label_prefix: 'rel:', command }]) });
    await waitFor(() => s.ctx.hub.connected, 'worker');
    await s.call('POST', '/projects', { key: 'TL', name: 'Tool' });
    const repo = (await s.call('POST', '/projects/TL/repos', { local_path: dir })).data;
    const p = s.ctx.store.projectByKey('TL')!;
    const it = s.ctx.store.createItem(p.id, { title: 'New thing', type: 'backlog', body_md: '', status: 'done', importance: 2, effort: null, source_id: null, labels: [] });
    const [opt] = (await s.call('GET', '/projects/TL/releases')).data;
    expect(opt).toMatchObject({ repo_id: repo.id, repo: 'tool', cap_repo: dir });
    return { dir, it, opt };
  };

  it('reads the tag, runs the release in the checkout and labels the items', async () => {
    const { dir, it, opt } = await setup('./release.sh {version} --yes');
    const prop = (await s.call('GET', `/projects/TL/releases/proposal?worker_id=${opt.worker_id}&repo_id=${opt.repo_id}`)).data;
    expect(prop).toMatchObject({ last: { version: 'v1.2.0', from: 'tag' }, proposed: 'v1.3.0' });
    const session = (await s.call('POST', '/projects/TL/releases', { worker_id: opt.worker_id, repo_id: opt.repo_id, version: prop.proposed })).data;
    await waitFor(() => s.ctx.store.item(it.id)!.labels.includes('rel:v1.3.0'), 'labelled');
    const texts = s.ctx.store.events(session.id).map((e) => ('text' in e.body ? e.body.text : ''));
    expect(texts.some((t) => t.includes(`Releasing tool v1.3.0 in ${dir}`) && t.includes('.dispatch.md'))).toBe(true);
    expect(s.ctx.store.events(session.id).some((e) => e.body.kind === 'tool_use' && e.body.summary === './release.sh v1.3.0 --yes')).toBe(true);
    await s.call('POST', `/sessions/${session.id}/finish`, { status: 'completed', cleanup: true });
    await new Promise((r) => setTimeout(r, 300));
    expect(git(dir, 'branch', '--show-current')).toBe('main'); // the owner's main is untouched
  });

  it('a failed release labels nothing; a dirty checkout does not start', async () => {
    const { dir, it, opt } = await setup('./release.sh {version} --fail');
    const session = (await s.call('POST', '/projects/TL/releases', { worker_id: opt.worker_id, repo_id: opt.repo_id, version: 'v1.3.0' })).data;
    await waitFor(() => s.ctx.store.events(session.id).some((e) => e.body.kind === 'assistant' && e.body.text.includes('did not label')), 'failed');
    expect(s.ctx.store.item(it.id)!.labels).toEqual([]);
    s.ctx.sessions.finish(session.id, 'completed');

    writeFileSync(join(dir, 'a.txt'), 'edited\n');
    const again = (await s.call('POST', '/projects/TL/releases', { worker_id: opt.worker_id, repo_id: opt.repo_id, version: 'v1.3.0' })).data;
    await waitFor(() => s.ctx.store.session(again.id)!.status === 'failed', 'refused start');
    expect(s.ctx.store.events(again.id).map((e) => ('text' in e.body ? e.body.text : '')).join('\n')).toMatch(/on main with no uncommitted changes/);
  });
});

describe('the release checkout of a GitHub repo', () => {
  const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: ENV, encoding: 'utf8' }).trim();

  it('is the default branch tracking origin, kept as it is when reopened; the version comes from its tags and VERSION', async () => {
    const { Workspaces } = await import('../src/worker/workspace.ts');
    const base = mkdtempSync(join(tmpdir(), 'dsp-remote-'));
    const src = join(base, 'src');
    execFileSync('git', ['init', '-b', 'main', src]);
    writeFileSync(join(src, 'VERSION'), '1.9.0\n');
    git(src, 'add', '.');
    git(src, 'commit', '-m', 'init');
    git(src, 'tag', 'v1.8.0');
    git(src, 'tag', 'v1.10.0-rc.1');
    execFileSync('git', ['clone', '--bare', src, join(base, 'me', 'app.git')]);
    const ws = new Workspaces(mkdtempSync(join(tmpdir(), 'dsp-ws-')), `file://${base}`);
    const repo: Repo = { id: 1, project_id: 1, github_owner: 'me', github_name: 'app', default_branch: 'main', check_command: null, local_path: null, worktree_from: null, setup_command: null, kind: 'github' };
    const tip = git(src, 'rev-parse', 'HEAD');
    expect(await ws.releaseVersion(repo)).toEqual({
      tag: 'v1.10.0-rc.1', tag_date: expect.any(String), file: '1.9.0', file_date: expect.any(String), file_tagged: false, fetch_error: null, head: tip,
      tags: expect.arrayContaining([{ name: 'v1.8.0', commit: tip, date: expect.any(String) }, { name: 'v1.10.0-rc.1', commit: tip, date: expect.any(String) }]),
    });
    const spec = { session_id: 3, kind: 'release' as const, repos: [repo] } as never;
    const wt = await ws.prepareRelease(spec);
    expect(git(wt, 'branch', '--show-current')).toBe('main');
    expect(git(wt, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/main');
    writeFileSync(join(wt, 'CHANGELOG.md'), '## v1.10.0\n');
    git(wt, 'add', '.');
    git(wt, 'commit', '-m', 'changelog');
    const head = git(wt, 'rev-parse', 'HEAD');
    await ws.prepareRelease(spec);
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(head); // a reopened release keeps its commit
  });

  it('reads a release line by its tag prefix and version file; the default line ignores its tags (DISP-309)', async () => {
    const { Workspaces } = await import('../src/worker/workspace.ts');
    const dir = mkdtempSync(join(tmpdir(), 'dsp-line-'));
    execFileSync('git', ['init', '-b', 'main', dir]);
    mkdirSync(join(dir, 'skill'));
    writeFileSync(join(dir, 'VERSION'), 'v2.0.0\n');
    writeFileSync(join(dir, 'skill', 'VERSION'), '0.3.0\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'init');
    git(dir, 'tag', 'v2.0.0');
    git(dir, 'tag', 'skill-v0.2.0');
    git(dir, 'tag', 'skill-v0.3.0');
    git(dir, 'tag', 'skill-vnope');
    const ws = new Workspaces(mkdtempSync(join(tmpdir(), 'dsp-ws-')), 'file:///none');
    const repo: Repo = { id: 1, project_id: 1, github_owner: 'local', github_name: 'server', default_branch: 'main', check_command: null, local_path: dir, worktree_from: null, setup_command: null, kind: 'local' };
    const line = await ws.releaseVersion(repo, { tag_prefix: 'skill-v', version_file: 'skill/VERSION' });
    expect(line).toMatchObject({ tag: '0.3.0', file: '0.3.0', file_date: expect.any(String), file_tagged: true });
    expect(line.tags.map((t) => t.name).sort()).toEqual(['0.2.0', '0.3.0']);
    const main = await ws.releaseVersion(repo);
    expect(main).toMatchObject({ tag: 'v2.0.0', file: 'v2.0.0', file_tagged: true });
    expect(main.tags.map((t) => t.name)).toEqual(['v2.0.0']);
  });

  it('fetches the tags of a local repo first, and says when it cannot', async () => {
    const { Workspaces } = await import('../src/worker/workspace.ts');
    const base = mkdtempSync(join(tmpdir(), 'dsp-tags-'));
    const src = join(base, 'src'), copy = join(base, 'copy');
    execFileSync('git', ['init', '-b', 'main', src]);
    writeFileSync(join(src, 'VERSION'), 'v1.2.0\n');
    git(src, 'add', '.');
    git(src, 'commit', '-m', 'init');
    execFileSync('git', ['clone', src, copy]);
    git(src, 'tag', 'v1.2.0'); // tagged after the copy was made: the copy does not have it
    const ws = new Workspaces(mkdtempSync(join(tmpdir(), 'dsp-ws-')), `file://${base}`);
    const repo: Repo = { id: 1, project_id: 1, github_owner: 'local', github_name: 'copy', default_branch: 'main', check_command: null, local_path: copy, worktree_from: null, setup_command: null, kind: 'local' };
    expect(git(copy, 'tag', '--list')).toBe('');
    expect(await ws.releaseVersion(repo)).toMatchObject({ tag: 'v1.2.0', tag_date: expect.any(String), file: 'v1.2.0', file_tagged: true, fetch_error: null });

    git(copy, 'remote', 'set-url', 'origin', join(base, 'gone'));
    expect((await ws.releaseVersion(repo)).fetch_error).toBeTruthy();
    git(copy, 'remote', 'remove', 'origin');
    expect(await ws.releaseVersion(repo)).toMatchObject({ tag: 'v1.2.0', fetch_error: null });
  });
});
