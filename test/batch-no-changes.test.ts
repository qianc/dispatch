import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StartSpec, StatusMsg } from '../src/shared/protocol.ts';
import { DEFAULT_RUN_OPTIONS, type Repo } from '../src/shared/types.ts';
import { workPrompt } from '../src/worker/prompts.ts';
import { Workspaces } from '../src/worker/workspace.ts';
import { projects, type Server } from './orchestrator-helpers.ts';
import { OWNER, startServer, waitFor } from './helpers.ts';

// DISP-274: a batch that ends its turn with no branch and no diff (an investigation, a check) puts
// its items in review with its result, so the owner closes them with one click. Nothing is set to done.
describe('a batch that changes no repo', () => {
  let s: Server;
  beforeEach(async () => {
    s = await startServer();
    await projects(s);
  });
  afterEach(() => s.app.close());

  const store = () => s.ctx.store;
  const item = async (title: string) => (await s.call('POST', '/projects/AA/items', { title, status: 'todo' })).data as { id: number; key: string };
  const batch = async () => {
    const a = await item('Measure the start time');
    const b = await item('Check the logs');
    const sess = s.ctx.sessions.startBatch(store().projectByKey('AA')!, { item_ids: [a.id, b.id], new_items: [], prompt: '' }, OWNER);
    return { id: sess.id, a, b };
  };
  const status = (id: number, st: 'idle' | 'failed' | 'running', extra: Partial<StatusMsg> = {}) =>
    s.ctx.sessions.onWorkerMessage(store().session(id)!.worker_id!, { t: 'status', session_id: id, status: st, ...extra });
  const say = (id: number, text: string) =>
    s.ctx.sessions.onWorkerMessage(store().session(id)!.worker_id!, { t: 'event', session_id: id, body: { kind: 'assistant', text } });
  /** a turn that ends with this result; by default the worker found no change in its checkout */
  const turn = (id: number, result: string, extra: Partial<StatusMsg> = { changes: false }) => {
    status(id, 'running');
    say(id, result);
    status(id, 'idle', extra);
  };
  const statuses = (...ids: number[]) => ids.map((i) => store().item(i)!.status);
  /** the GitHub sync after the turn has run */
  const settled = () => new Promise((r) => setTimeout(r, 50));

  it('puts its items in review, with the result and a link to the session, at the end of its turn', async () => {
    const { id, a, b } = await batch();
    turn(id, 'Start time is 1.2 s.\n\nNothing to change.');
    await waitFor(() => store().item(a.id)!.status === 'in_review', 'in review');
    expect(statuses(a.id, b.id)).toEqual(['in_review', 'in_review']);
    for (const it of [a, b]) {
      const c = store().comments(it.id).at(-1)!;
      expect(c).toMatchObject({ author: 'claude', session_id: id });
      expect(c.body_md).toBe(`[Session #${id}](/s/${id}) ended with no changes to the repos, so there is nothing to merge. Set this item to done if the result is what you wanted.\n\nIts result:\n\nStart time is 1.2 s.\n\nNothing to change.`);
    }
  });

  it('the owner moves such an item to done from the app', async () => {
    const { id, a } = await batch();
    turn(id, 'Checked.');
    await waitFor(() => store().item(a.id)!.status === 'in_review', 'in review');
    expect((await s.call('PATCH', `/items/${a.id}`, { status: 'done' })).status).toBe(200);
    expect(store().item(a.id)!.status).toBe('done');
  });

  it('leaves its items alone when its checkout has a change, or the worker cannot tell', async () => {
    const changed = await batch();
    turn(changed.id, 'Done.', { changes: true });
    const unknown = await batch();
    turn(unknown.id, 'Done.', {});
    await settled();
    expect(statuses(changed.a.id, changed.b.id, unknown.a.id)).toEqual(['in_progress', 'in_progress', 'in_progress']);
    expect(store().comments(changed.a.id)).toEqual([]);
  });

  it('leaves its items alone when it has a pull request: they close when it merges', async () => {
    const { id, a } = await batch();
    const repo = store().repos(store().session(id)!.project_id!)[0];
    store().upsertPr({ session_id: id, repo_id: repo.id, number: 7, url: '', title: 't', state: 'open', mergeable: true, mergeable_state: null, head_ref: 'b', head_sha: 'abc' });
    turn(id, 'Opened the PR.');
    await settled();
    expect(store().item(a.id)!.status).toBe('in_progress');
  });

  it('leaves its items alone when its turn ended in an error, failed or was stopped', async () => {
    const errored = await batch();
    turn(errored.id, 'Partly done.', { changes: false, unclean: 'its last turn ended with an error (error during execution)' });
    const failed = await batch();
    status(failed.id, 'running');
    status(failed.id, 'failed', { error: 'boom' });
    const stopped = await batch();
    status(stopped.id, 'running');
    s.ctx.sessions.finish(stopped.id, 'stopped');
    await settled();
    expect(statuses(errored.a.id, failed.a.id)).toEqual(['in_progress', 'in_progress']);
    expect(store().item(stopped.a.id)!.status).toBe('todo');
  });

  it('a new turn takes its items back to in progress; a closed item stays closed', async () => {
    const { id, a, b } = await batch();
    turn(id, 'First answer.');
    await waitFor(() => store().item(a.id)!.status === 'in_review', 'in review');
    await s.call('PATCH', `/items/${b.id}`, { status: 'done' });
    status(id, 'running');
    expect(statuses(a.id, b.id)).toEqual(['in_progress', 'done']);
    say(id, 'Second answer.');
    status(id, 'idle', { changes: false });
    await waitFor(() => store().comments(a.id).length === 2, 'second comment');
    expect(statuses(a.id, b.id)).toEqual(['in_review', 'done']);
    expect(store().comments(a.id).at(-1)!.body_md).toMatch(/Its result:\n\nSecond answer\.$/);
    expect(store().comments(b.id)).toHaveLength(1);
  });
});

// DISP-290: the agent ends its own batch when it changed nothing, so it does not wait for the owner's review
describe('end_session', () => {
  let s: Server;
  beforeEach(async () => {
    s = await startServer();
    await projects(s);
  });
  afterEach(() => s.app.close());

  const store = () => s.ctx.store;
  const batch = async () => {
    const a = (await s.call('POST', '/projects/AA/items', { title: 'Look into it', status: 'backlog' })).data as { id: number; key: string };
    const sess = s.ctx.sessions.startBatch(store().projectByKey('AA')!, { item_ids: [a.id], new_items: [], prompt: '' }, OWNER);
    store().updateSession(sess.id, { status: 'running' });
    return { id: sess.id, a };
  };
  const idle = (id: number, extra: Partial<StatusMsg>) =>
    s.ctx.sessions.onWorkerMessage(store().session(id)!.worker_id!, { t: 'status', session_id: id, status: 'idle', ...extra });

  it('aborted: the session stops and its items go back with the reason', async () => {
    const { id, a } = await batch();
    await s.ctx.sessions.rpc(id, 'end_session', { outcome: 'aborted', reason: 'The staging server is down.' });
    idle(id, { changes: false });
    expect(store().session(id)!.status).toBe('stopped');
    expect(store().item(a.id)!.status).toBe('backlog');
    expect(store().comments(a.id).at(-1)!.body_md).toBe(`Released from session #${id}: The staging server is down.`);
  });

  it('done: the session completes and its items go to review', async () => {
    const { id, a } = await batch();
    await s.ctx.sessions.rpc(id, 'end_session', { outcome: 'done', reason: 'Nothing to change.' });
    idle(id, { changes: false });
    expect(store().session(id)!.status).toBe('completed');
    expect(store().item(a.id)!.status).toBe('in_review');
  });

  it('a batch with changes, or one the worker cannot tell, goes to review as usual', async () => {
    for (const extra of [{ changes: true }, {}, { changes: false, unclean: 'error' }]) {
      const { id, a } = await batch();
      await s.ctx.sessions.rpc(id, 'end_session', { outcome: 'aborted', reason: 'x' });
      idle(id, extra);
      expect(store().session(id)!.status).toBe('idle');
      expect(store().item(a.id)!.status).toBe('in_progress');
      expect(store().events(id).at(-1)!.body).toMatchObject({ kind: 'system', text: expect.stringMatching(/^Not ended as aborted/) });
    }
  });

  it('needs an outcome and a reason; without end_session an idle batch waits for the owner', async () => {
    const { id } = await batch();
    await expect(s.ctx.sessions.rpc(id, 'end_session', { outcome: 'later', reason: 'x' })).rejects.toThrow(/done or aborted/);
    await expect(s.ctx.sessions.rpc(id, 'end_session', { outcome: 'done', reason: ' ' })).rejects.toThrow(/reason/);
    idle(id, { changes: false });
    expect(store().session(id)!.status).toBe('idle');
  });
});

describe('the batch prompt on work with no repo change', () => {
  const spec: StartSpec = {
    session_id: 1, kind: 'work', project_key: 'P', project_name: 'P', importance_scale: [], effort_scale: [], title: 't', branch: 'b',
    repos: [], items: [], source: null, prompt: '', force_plan: false, options: DEFAULT_RUN_OPTIONS, claude_account: null, github_account: null, resume: null, resume_note: null,
  };
  it('says Dispatch puts the items in review, so the session does not ask the owner to close them by hand', () => {
    expect(workPrompt(spec)).toContain('- When the work needs no change to the repos (an investigation, a measurement, a check), commit nothing and open no pull request: give the result in your last message. Dispatch then puts the batch\'s items in review with that message, and the owner sets them to done. Do not tell the owner to close them.');
  });
});

describe('the worker says whether a batch changed anything', () => {
  const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: ENV, encoding: 'utf8' }).trim();
  const setup = () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'dsp-chg-')), 'tpl');
    execFileSync('git', ['init', '-b', 'main', dir]);
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'init');
    const ws = new Workspaces(mkdtempSync(join(tmpdir(), 'dsp-chg-ws-')));
    const repo: Repo = { id: 1, project_id: 1, github_owner: 'local', github_name: 'tpl', default_branch: 'main', check_command: null, local_path: dir, worktree_from: null, setup_command: null };
    const session = (id: number) => ws.prepare({ session_id: id, kind: 'work', project_key: 'T', project_name: 'T', importance_scale: [], effort_scale: [], title: 't', branch: `dispatch/t-${id}`, repos: [repo], items: [], source: null, prompt: '', force_plan: false, options: DEFAULT_RUN_OPTIONS, claude_account: null, github_account: null, resume: null, resume_note: null });
    return { ws, repo, session };
  };

  it('no change: a fresh worktree on its branch', async () => {
    const t = setup();
    await t.session(1);
    expect(await t.ws.changes(1, [t.repo], 'dispatch/t-1')).toBe(false);
  });

  it('a change: a commit, an edited file, or a new file', async () => {
    const t = setup();
    const committed = await t.session(2);
    writeFileSync(join(committed, 'b.txt'), 'x\n');
    git(committed, 'add', '.');
    git(committed, 'commit', '-m', 'b');
    expect(await t.ws.changes(2, [t.repo], 'dispatch/t-2')).toBe(true);
    writeFileSync(join(await t.session(3), 'a.txt'), 'edited\n');
    expect(await t.ws.changes(3, [t.repo], 'dispatch/t-3')).toBe(true);
    writeFileSync(join(await t.session(4), 'new.md'), 'draft\n');
    expect(await t.ws.changes(4, [t.repo], 'dispatch/t-4')).toBe(true);
  });

  it('cannot tell without its worktree', async () => {
    const t = setup();
    expect(await t.ws.changes(5, [t.repo], 'dispatch/t-5')).toBeUndefined();
  });
});
