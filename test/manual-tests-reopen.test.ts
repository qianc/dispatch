// DISP-314: a failed manual test reopens a session whose branch was merged and cleaned up: it works
// on from the merge, and what it commits is a new change to review.
import { execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StartSpec } from '../src/shared/protocol.ts';
import type { ManualTest, PullRequest, Repo } from '../src/shared/types.ts';
import { serverRoot } from '../src/worker/layout.ts';
import { Workspaces } from '../src/worker/workspace.ts';
import { OWNER, startServer, startWorker, stopWorker, waitFor } from './helpers.ts';

const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: ENV, encoding: 'utf8' }).trim();

describe('a reopened session after its merge and cleanup', () => {
  let s: Awaited<ReturnType<typeof startServer>>;
  let worker: ChildProcess;
  let root: string;
  let wsDir: string;
  /** what the worker was told to run, newest last */
  const specs: StartSpec[] = [];
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'dsp-reopen-'));
    wsDir = mkdtempSync(join(tmpdir(), 'dsp-reopen-ws-'));
    s = await startServer();
    s.ctx.janitor.closeDelayMs = 0;
    worker = startWorker(s.port, { LOCAL_REPO_DIRS: root, WORKSPACES_DIR: wsDir });
    await waitFor(() => s.ctx.hub.connected, 'worker');
    const send = s.ctx.hub.send.bind(s.ctx.hub);
    s.ctx.hub.send = (workerId, m) => {
      if (m.t === 'send') specs.push(m.spec);
      return send(workerId, m);
    };
  });
  afterAll(async () => {
    await stopWorker(worker);
    await s.app.close();
  });

  /** a session whose first turn's work is merged, and its test */
  const mergedSession = async (from: 'repo' | 'clone', key: string) => {
    const dir = join(root, key.toLowerCase());
    execFileSync('git', ['init', '-b', 'main', dir]);
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'init');
    git(dir, 'config', 'receive.denyCurrentBranch', 'updateInstead');
    await s.call('POST', '/projects', { key, name: key });
    const repo = (await s.call<Repo>('POST', `/projects/${key}/repos`, { local_path: dir })).data;
    await s.call('PATCH', `/repos/${repo.id}`, { worktree_from: from });

    const branch = `dispatch/${key.toLowerCase()}-1`;
    const made = s.ctx.store.createSession({
      project_id: repo.project_id, kind: 'work', title: 'Add b', status: 'completed', force_plan: false, branch, initial_prompt: '', source_id: null,
      item_ids: [], worker_id: s.ctx.store.defaultWorkerId(), started_by: OWNER,
    });
    s.ctx.store.updateSession(made.id, { sdk_session_id: 'fake-first' });
    const session = () => s.ctx.store.session(made.id)!;
    // the worker's folders. In fake mode it makes no checkout for work, so each turn makes it here, from the spec the worker got
    const ws = new Workspaces(serverRoot(wsDir, 'default'));
    const wt = ws.repoDir(made.id, repo);
    /** a turn runs from here to its end, in the session's checkout */
    const turn = async (go: () => Promise<{ status: number }>) => {
      const ended = () => s.ctx.store.events(made.id).filter((e) => e.body.kind === 'result').length;
      const before = ended();
      expect((await go()).status).toBe(200);
      await waitFor(() => session().status === 'idle' && ended() > before, 'the end of the turn');
      expect(await ws.prepare(specs.at(-1)!)).toBe(wt);
    };
    /** what the agent does: commit, and push the branch when the checkout is of a clone */
    const work = async (file: string) => {
      writeFileSync(join(wt, file), 'x\n');
      git(wt, 'add', '.');
      git(wt, 'commit', '-m', `add ${file}`);
      if (from === 'clone') git(wt, 'push', '-u', 'origin', branch);
      return (await s.ctx.github.syncSession(session()))[0] as PullRequest | undefined;
    };

    await turn(() => s.call('POST', `/sessions/${made.id}/messages`, { text: 'Add b [fake:env]' })); // a turn that asks nothing
    const review = (await work('b.txt'))!;
    expect(review).toMatchObject({ state: 'open', head_ref: branch });
    expect((await s.call('POST', `/prs/${review.id}/merge`, { how: 'local' })).data).toMatchObject({ ok: true, pr: { state: 'merged' } });
    const t = (await s.call<ManualTest>('POST', `/sessions/${made.id}/manual-tests`, { quote: 'Look at b' })).data;
    return { id: made.id, dir, branch, wt, t, turn, work };
  };

  const startsFromTheMerge = async (from: 'repo' | 'clone', key: string) => {
    const { id, dir, branch, wt, t, turn, work } = await mergedSession(from, key);
    expect((await s.call('POST', `/sessions/${id}/finalize`)).status).toBe(200);
    await waitFor(() => !existsSync(wt) && !git(dir, 'branch', '--list', branch), 'the cleanup');
    await waitFor(() => s.ctx.store.events(id).some((e) => e.body.kind === 'system' && e.body.text.startsWith('Cleaned up.')), 'the cleanup note');
    // others merged since
    writeFileSync(join(dir, 'later.txt'), 'x\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'later');

    await turn(() => s.call('POST', `/manual-tests/${t.id}/fail`, { how: 'reopen', saw: 'b is empty [fake:env]' }));
    expect(git(wt, 'branch', '--show-current')).toBe(branch);
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(git(dir, 'rev-parse', 'main'));
    expect(existsSync(join(wt, 'b.txt'))).toBe(true);
    // nothing new yet: still merged, so it may move to Finalize again
    expect((await s.call('GET', `/sessions/${id}/manual-tests`)).data.can_move).toBe(true);
    expect(await work('c.txt')).toMatchObject({ state: 'open', head_ref: branch, head_sha: git(wt, 'rev-parse', 'HEAD') });
    expect((await s.call('GET', `/sessions/${id}/manual-tests`)).data.can_move).toBe(false);
  };

  it('keeps its checkout when it is reopened before the cleanup', async () => {
    const { id, wt, t, turn } = await mergedSession('repo', 'RCE');
    s.ctx.janitor.closeDelayMs = 1000;
    try {
      expect((await s.call('POST', `/sessions/${id}/finalize`)).status).toBe(200);
      await turn(() => s.call('POST', `/manual-tests/${t.id}/fail`, { how: 'reopen', saw: 'b is empty [fake:env]' }));
      expect(existsSync(wt)).toBe(true);
      await new Promise((done) => setTimeout(done, 1500));
      expect(existsSync(wt)).toBe(true);
    } finally {
      s.ctx.janitor.closeDelayMs = 0;
    }
  }, 60_000);

  it('starts from the merge, and its next commit is up for review', () => startsFromTheMerge('repo', 'OWN'), 60_000);

  it('so does one of a local repo with a separate clone (DISP-316)', () => startsFromTheMerge('clone', 'CLN'), 60_000);
});
