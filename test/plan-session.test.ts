// DISP-317: starting a planning session: its projects, its checkouts, its worker and what it may read.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OWNER, startMultiUser, startServer, as, waitFor } from './helpers.ts';
import { projects } from './orchestrator-helpers.ts';
import { facts, fakeWorker, type Server } from './plan-helpers.ts';

// the 1x1 PNG of the item image tests
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

describe('starting a planning session', () => {
  let s: Server;
  beforeEach(async () => {
    s = await startServer();
    await projects(s);
  });
  afterEach(() => s.app.close());

  const plan = (body: Record<string, unknown> = {}, headers = {}) => s.call('POST', '/plans', { topic: 'Shared sign-in', project_keys: ['AA', 'BB'], ...body }, headers);
  const project = (key: string) => s.ctx.store.projectByKey(key)!;
  const localRepo = (key: string, name: string, extra: Record<string, unknown> = {}) =>
    s.ctx.store.addRepo(project(key).id, { github_owner: 'local', github_name: name, default_branch: 'main', check_command: null, local_path: `/repos/${name}`, ...extra });
  const planSessions = () => s.ctx.store.sessions({ kind: 'plan', limit: null });

  it('starts over several projects, on a clone of each repo', async () => {
    const w = await fakeWorker(s);
    localRepo('AA', 'tpl', { worktree_from: 'repo', setup_command: 'npm ci' });
    const { status, data: session } = await plan();
    expect(status).toBe(200);
    expect(session).toMatchObject({ kind: 'plan', project_id: null, branch: null, title: 'Shared sign-in', started_by: OWNER });
    const spec = await w.started(session.id);
    expect(spec.kind).toBe('plan');
    expect(spec.prompt).toContain('Shared sign-in');
    expect(spec.repos.map((r) => r.github_name)).toEqual(['aa', 'tpl', 'bb']);
    // no worktree in the owner's own copy, also when the project says so
    expect(spec.repos.find((r) => r.kind === 'local')).toMatchObject({ worktree_from: 'clone', local_path: '/repos/tpl' });
    expect(spec.plan).toEqual({
      projects: [
        { key: 'AA', name: 'Project AA', description: '', repos: [{ dir: 'aa', setup_command: null }, { dir: 'tpl', setup_command: 'npm ci' }] },
        { key: 'BB', name: 'Project BB', description: '', repos: [{ dir: 'bb', setup_command: null }] },
      ],
    });
    // the projects' own settings are as they were
    expect(s.ctx.store.repos(project('AA').id).find((r) => r.kind === 'local')!.worktree_from).toBe('repo');
    await w.close();
  });

  it('gives each repo its own folder, and none the folder for its own work', async () => {
    const w = await fakeWorker(s);
    await s.call('POST', '/projects/BB/repos', { github_owner: 'you', github_name: 'aa' });
    const plain = s.ctx.store.addRepo(project('BB').id, { github_owner: 'local', github_name: '_plan', default_branch: 'main', check_command: null, local_path: '/repos/_plan' });
    const { data: session } = await plan();
    const spec = await w.started(session.id);
    expect(spec.repos.map((r) => r.dir ?? r.github_name)).toEqual(['me-aa', 'bb', 'you-aa', `_plan-${plain.id}`]);
    expect(spec.plan!.projects.flatMap((p) => p.repos.map((r) => r.dir))).toEqual(['me-aa', 'bb', 'you-aa', `_plan-${plain.id}`]);
    await w.close();
  });

  it('takes the title from the first line of the topic, at most 80 characters', async () => {
    const w = await fakeWorker(s);
    const { data } = await plan({ topic: `  ${'long words '.repeat(12)}\nsecond line` });
    expect(data.title.length).toBeLessThanOrEqual(80);
    expect(data.title).toMatch(/^long words /);
    expect(data.title).not.toContain('second');
    const spec = await w.started(data.id);
    expect(spec.prompt).toContain('second line');
    await w.close();
  });

  it("runs on the owner's orchestrator model unless one is picked", async () => {
    const w = await fakeWorker(s);
    await s.call('PUT', '/settings/orchestrator', { model: 'opus', effort: 'high' });
    const mine = (await plan()).data;
    expect((await w.started(mine.id)).options).toMatchObject({ model: 'opus', effort: 'high' });
    const picked = (await plan({ model: 'sonnet', effort: 'low' })).data;
    expect((await w.started(picked.id)).options).toMatchObject({ model: 'sonnet', effort: 'low' });
    await w.close();
  });

  it('refuses an unknown or disabled project', async () => {
    const w = await fakeWorker(s);
    const unknown = await plan({ project_keys: ['AA', 'ZZ'] });
    expect([unknown.status, unknown.data.error]).toEqual([400, 'Unknown project ZZ']);
    await s.call('POST', '/projects/BB/disable');
    const disabled = await plan();
    expect(disabled.status).toBe(400);
    expect(disabled.data.error).toContain('BB');
    expect((await plan({ project_keys: [] })).status).toBe(400);
    expect((await plan({ topic: '  ' })).status).toBe(400);
    expect(planSessions()).toEqual([]);
    await w.close();
  });

  it('refuses a worker that is too old, or has no browser', async () => {
    const name = s.ctx.workers.legacy().name;
    // a worker that never connected: nothing is known about it
    expect((await plan()).data.error).toBe(`Worker ${name} has not connected yet: start it first.`);
    const old = await fakeWorker(s, facts({ caps: [] }));
    expect(await plan()).toMatchObject({ status: 400, data: { error: `Worker ${name} is too old for planning sessions: update it.` } });
    await old.close();
    const blind = await fakeWorker(s, facts({ caps: ['plan'] }));
    expect(await plan()).toMatchObject({ status: 400, data: { error: `Worker ${name} has no Chrome or Chromium: install one, or set BROWSER_PATH.` } });
    await blind.close();
    // away: what it said last counts
    expect((await plan()).data.error).toContain('no Chrome or Chromium');
    expect(planSessions()).toEqual([]);
  });

  it('waits when its worker comes back too old: it never starts as a plain session there', async () => {
    const good = await fakeWorker(s);
    await good.close();
    const { data: session } = await plan();
    expect(session).toMatchObject({ status: 'queued' });
    const old = await fakeWorker(s, facts({ caps: ['github_cred', 'self_update'] }));
    s.ctx.sessions.dispatch();
    expect(old.got.filter((m) => m.t === 'start')).toEqual([]);
    expect(s.ctx.store.session(session.id)).toMatchObject({ status: 'queued', waiting_reason: expect.stringContaining('too old for planning sessions') });
    await old.close();
    const back = await fakeWorker(s);
    expect((await back.started(session.id)).kind).toBe('plan');
    await back.close();
  });

  it('keeps a message waiting while its worker is too old, also in a session that ran', async () => {
    const good = await fakeWorker(s);
    const { data: session } = await plan();
    await good.started(session.id);
    s.ctx.store.updateSession(session.id, { status: 'idle', sdk_session_id: 'sdk-1' });
    await good.close();
    const old = await fakeWorker(s, facts({ caps: ['github_cred', 'self_update'] }));
    expect((await s.call('POST', `/sessions/${session.id}/messages`, { text: 'Go on' })).status).toBe(200);
    expect(old.got.filter((m) => m.t === 'start' || m.t === 'send')).toEqual([]);
    expect(s.ctx.store.session(session.id)).toMatchObject({ status: 'queued', pending_prompt: 'Go on', waiting_reason: expect.stringContaining('too old') });
    await old.close();
  });

  it('picks a worker that has every local repo', async () => {
    const first = s.ctx.workers.legacy();
    const made = s.ctx.workers.create('second', '', OWNER);
    const a = localRepo('AA', 'one', { worker_id: first.id });
    localRepo('BB', 'two', { worker_id: made.worker.id });
    const w1 = await fakeWorker(s);
    const w2 = await fakeWorker(s, facts(), made.secret);
    const none = await plan();
    expect(none.status).toBe(400);
    expect(none.data.error).toContain(`Worker ${first.name} has no copy of two.`);
    expect(none.data.error).toContain('Worker second has no copy of one.');
    s.ctx.store.setPlacement(a.id, made.worker.id, '/other/one', null);
    const { data: session } = await plan();
    expect(session.worker_id).toBe(made.worker.id);
    const spec = await w2.started(session.id);
    expect(spec.repos.find((r) => r.github_name === 'one')!.local_path).toBe('/other/one');
    // it does not move to the one without them
    s.ctx.store.updateSession(session.id, { status: 'queued', sdk_session_id: null });
    const moved = await s.call('POST', `/sessions/${session.id}/move`, { worker_id: first.id });
    expect(moved).toMatchObject({ status: 400, data: { error: `Worker ${first.name} has no copy of two.` } });
    await w1.close();
    await w2.close();
  });

  it('reads items of its projects only, and changes none', async () => {
    const w = await fakeWorker(s);
    const { data: item } = await s.call('POST', '/projects/AA/items', { title: 'Keep people signed in' });
    await s.call('POST', '/projects/CC/items', { title: 'Not yours' });
    const saved = s.ctx.attachments.saveItemImage(item.id, PNG)!;
    const image = s.ctx.store.addItemImage({ item_id: item.id, comment_id: null, name: 'now.png', file: saved.file, mime: saved.mime, size: PNG.length, author: 'owner' });
    const { data: session } = await plan();
    const rpc = (method: string, p: unknown = {}) => s.ctx.sessions.rpc(session.id, method, p);
    expect(((await rpc('list_projects')) as { key: string }[]).map((p) => p.key)).toEqual(['AA', 'BB']);
    expect(await rpc('list_items', { project_key: 'aa' })).toEqual([expect.objectContaining({ key: 'AA-1', title: 'Keep people signed in' })]);
    expect(await rpc('list_items', { project_key: 'BB' })).toEqual([]);
    expect(await rpc('get_item', { key: 'aa-1' })).toMatchObject({ key: 'AA-1', images: [expect.objectContaining({ id: image.id })] });
    expect(await rpc('get_image', { id: image.id })).toMatchObject({ mime: 'image/png', data: PNG.toString('base64') });
    const outside = /Project CC is not in this planning session \(AA, BB\)/;
    await expect(rpc('get_item', { key: 'CC-1' })).rejects.toThrow(outside);
    await expect(rpc('list_items', { project_key: 'CC' })).rejects.toThrow(outside);
    const other = s.ctx.store.itemByNumber(project('CC').id, 1)!;
    const theirs = s.ctx.store.addItemImage({ item_id: other.id, comment_id: null, name: 'x.png', file: saved.file, mime: saved.mime, size: 1, author: 'owner' });
    await expect(rpc('get_image', { id: theirs.id })).rejects.toThrow(/No image/);
    for (const method of ['create_item', 'add_comment', 'propose', 'set_plan', 'attach_image', 'cross_project', 'update_item', 'end_session']) {
      await expect(rpc(method, { key: 'AA-1', title: 'x', body: 'x' }), method).rejects.toThrow(`A planning session cannot call ${method}.`);
    }
    expect(s.ctx.store.comments(item.id)).toEqual([]);
    await w.close();
  });

  it('is not tidied after a week idle, and is when it ends', async () => {
    const w = await fakeWorker(s);
    const { data: session } = await plan();
    await w.started(session.id);
    s.ctx.store.updateSession(session.id, { status: 'idle' });
    s.ctx.store.db.run("UPDATE sessions SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id = ?", session.id);
    const tidied: { session_id: number; repos: { github_name: string }[]; force: boolean }[] = [];
    s.ctx.hub.cmd = (async (_w: number, cmd: { c: string }) => {
      if (cmd.c === 'tidy') tidied.push(cmd as never);
      return [];
    }) as never;
    await s.ctx.janitor.check();
    expect(tidied).toEqual([]);
    s.ctx.janitor.closeDelayMs = 0;
    s.ctx.sessions.finish(session.id, 'completed');
    await expect.poll(() => tidied).toEqual([expect.objectContaining({ session_id: session.id, force: true })]);
    expect(tidied[0].repos.map((r) => r.github_name)).toEqual(['aa', 'bb']);
    await w.close();
  });

  it('is tidied when it ends, also when its projects have no repos: its own folder goes', async () => {
    const w = await fakeWorker(s);
    await s.call('POST', '/projects', { key: 'DD', name: 'No repos' });
    const { data: session } = await plan({ project_keys: ['DD'] });
    await w.started(session.id);
    const tidied: { session_id: number }[] = [];
    s.ctx.hub.cmd = (async (_w: number, cmd: { c: string }) => {
      if (cmd.c === 'tidy') tidied.push(cmd as never);
      return [];
    }) as never;
    s.ctx.janitor.closeDelayMs = 0;
    s.ctx.sessions.finish(session.id, 'completed');
    await expect.poll(() => tidied).toEqual([expect.objectContaining({ session_id: session.id, repos: [], force: true })]);
    await w.close();
  });

  it('keeps what a failed one has on its worker, until its owner deletes it', async () => {
    const w = await fakeWorker(s);
    const failed = (await plan()).data;
    const done = (await plan()).data;
    const batch = (await s.call('POST', '/projects/AA/batches', { prompt: 'x', item_ids: [] })).data;
    const tidied: number[] = [];
    s.ctx.hub.cmd = (async (_w: number, cmd: { c: string; session_id: number }) => {
      if (cmd.c === 'tidy') tidied.push(cmd.session_id);
      return cmd.c === 'leftovers' ? [{ repo_id: 1, repo: 'aa', worktree: true, dirty: false, untracked: false, stale: false, branch: null, merged: false, checked_out: null }] : [];
    }) as never;
    s.ctx.store.updateSession(failed.id, { status: 'failed' });
    s.ctx.store.updateSession(done.id, { status: 'completed' });
    s.ctx.store.updateSession(batch.id, { status: 'failed' });
    // "Clean up" in the inbox: it goes on when its owner writes to it, so its _plan stays
    const offered = (await s.call('POST', '/cleanup/check')).data.sessions.map((x: { id: number }) => x.id);
    expect(offered.sort()).toEqual([done.id, batch.id].sort());
    // one in the offer that was reopened since, and failed
    s.ctx.store.updateSession(done.id, { status: 'failed' });
    expect(s.ctx.janitor.offer!.sessions.map((x) => x.id)).toEqual([batch.id]);
    await s.call('POST', '/cleanup');
    expect(tidied).toEqual([batch.id]);
    // completed, reopened at once, and failed before the tidy that follows its end
    s.ctx.janitor.closeDelayMs = 30;
    s.ctx.store.updateSession(done.id, { status: 'idle' });
    s.ctx.sessions.finish(done.id, 'completed');
    s.ctx.store.updateSession(done.id, { status: 'failed' });
    await new Promise((r) => setTimeout(r, 80));
    expect(tidied).toEqual([batch.id]);
    // asked for by its owner
    await s.call('POST', `/sessions/${failed.id}/finish`, { cleanup: true });
    await expect.poll(() => tidied).toEqual([batch.id, failed.id]);
    await w.close();
  });

  it('keeps it too when its starter may no longer use the install: nobody chose to end it', async () => {
    const w = await fakeWorker(s);
    const { data: session } = await plan();
    await w.started(session.id);
    const ended: number[] = [];
    s.ctx.sessions.onFinished = (x) => void ended.push(x.id);
    s.ctx.cfg.authUsers = ['somebody'];
    s.ctx.sessions.onWorkerMessage(session.worker_id, { t: 'status', session_id: session.id, status: 'running', limit: { resets_at: null } });
    expect(s.ctx.store.session(session.id)!.status).toBe('failed');
    expect(ended).toEqual([]);
    await waitFor(() => w.got.some((m) => m.t === 'close' && m.session_id === session.id), 'the close');
    await w.close();
  });

  it('goes on in the same session when it failed: no retry in a new one', async () => {
    const w = await fakeWorker(s);
    const { data: session } = await plan();
    s.ctx.store.updateSession(session.id, { status: 'failed' });
    expect((await s.call('POST', `/sessions/${session.id}/retry`)).data.error).toMatch(/^Write to the planning session to continue it/);
    await w.close();
  });

  it('names a push after its topic, as it has no project', async () => {
    const w = await fakeWorker(s);
    const pushes: string[] = [];
    s.ctx.notifier.send = async (n) => void pushes.push(n.title);
    const { data: session } = await plan();
    s.ctx.sessions.onWorkerMessage(session.worker_id, { t: 'status', session_id: session.id, status: 'running' });
    s.ctx.sessions.onWorkerMessage(session.worker_id, { t: 'status', session_id: session.id, status: 'idle' });
    await expect.poll(() => pushes).toEqual(['Shared sign-in: waiting for you']);
    await w.close();
  });
});

describe('who starts one', () => {
  it('belongs to whoever started it; others only read it', async () => {
    const s = await startMultiUser();
    // no repos: bob has not connected GitHub
    await s.call('POST', '/projects', { key: 'AA', name: 'Alpha' }, as('alice'));
    s.ctx.workers.create('bobs', '', 'bob');
    const row = s.ctx.workers.list('bob')[0];
    s.ctx.workers.seen(row.id, facts());
    const { status, data } = await s.call('POST', '/plans', { topic: 'x', project_keys: ['AA'] }, as('bob'));
    // no worker connected: it waits for bob's own one
    expect([status, data.started_by, data.worker_id]).toEqual([200, 'bob', row.id]);
    expect((await s.call('POST', `/sessions/${data.id}/messages`, { text: 'hi' }, as('alice'))).status).toBe(403);
    expect((await s.call('GET', `/sessions/${data.id}`, undefined, as('alice'))).status).toBe(200);
    await s.app.close();
  });
});
