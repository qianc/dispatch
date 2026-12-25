// DISP-318: what cleanup may delete. A session's branch is merged when its commits are: in the
// default branch, or in the head of a merged PR of it. Once merged is not merged for ever: a
// reopened session's new commits stay, here and on the remote.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_RUN_OPTIONS, type Repo, type Session } from '../src/shared/types.ts';
import { serverRoot } from '../src/worker/layout.ts';
import { Workspaces } from '../src/worker/workspace.ts';
import { fakeGithub } from './github.ts';
import { OWNER, startServer, startWorker, stopWorker, waitFor } from './helpers.ts';

const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tmp = (name: string) => mkdtempSync(join(tmpdir(), name));
const commit = (dir: string, file: string) => {
  writeFileSync(join(dir, file), 'x\n');
  git(dir, 'add', file);
  git(dir, 'commit', '-m', file);
  return git(dir, 'rev-parse', 'HEAD');
};
const spec = (id: number, branch: string, repo: Repo) => ({
  session_id: id, kind: 'work' as const, project_key: 'T', project_name: 'T', importance_scale: [], effort_scale: [], title: 't', branch, repos: [repo], items: [], source: null,
  prompt: '', force_plan: false, options: DEFAULT_RUN_OPTIONS, claude_account: null, github_account: null, resume: null, resume_note: null,
});
/** the default branch gets the branch's work as one new commit, as GitHub's squash merge does */
const squash = (owner: string, branch: string) => {
  git(owner, 'merge', '--squash', branch);
  git(owner, 'commit', '-m', 'squashed');
};

const BRANCH = 'dispatch/t-1-x';
type Kind = 'github' | 'worktree of the owner' | 'separate clone';

/** A session with one commit, pushed (or made) where its PR was squash-merged; `head`: that commit. */
async function squashed(kind: Kind) {
  const root = tmp('dsp-heads-');
  // `remote`: GitHub's repo, or the owner's own
  const remote = join(root, 'me', 'app.git');
  mkdirSync(remote, { recursive: true });
  git(remote, 'init', '-b', 'main');
  // as GitHub: partial clones, and any commit by its id
  git(remote, 'config', 'uploadpack.allowFilter', 'true');
  git(remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  commit(remote, 'a.txt');
  const ws = new Workspaces(tmp('dsp-heads-ws-'), `file://${root}`);
  const repo: Repo = { id: 1, project_id: 1, github_owner: 'me', github_name: 'app', default_branch: 'main', check_command: null, local_path: kind === 'github' ? null : remote, worktree_from: kind === 'separate clone' ? 'clone' : null, setup_command: null };
  const wt = await ws.prepare(spec(1, BRANCH, repo));
  const head = commit(wt, 'b.txt');
  if (kind !== 'worktree of the owner') git(wt, 'push', '-u', 'origin', BRANCH);
  squash(remote, BRANCH);
  const has = (dir: string) => git(dir, 'branch', '--list', BRANCH) !== '';
  const home = kind === 'github' ? ws.cacheDir(repo) : remote;
  const tidy = (...shas: string[]) => ws.tidy(1, [repo], BRANCH, { deleteMerged: true, force: false, mergedHint: [1], mergedHeads: shas.map((sha) => ({ repo_id: 1, sha })) });
  return { remote, ws, repo, wt, head, home, has, tidy };
}

describe.each<Kind>(['github', 'worktree of the owner', 'separate clone'])('tidying a squash-merged session (%s)', (kind) => {
  it('removes the branch at the merged head, and its worktree with leftover files', async () => {
    const t = await squashed(kind);
    writeFileSync(join(t.wt, 'notes.tmp'), 'from a test run');
    expect(await t.ws.leftovers(1, [t.repo], BRANCH, [1], [{ repo_id: 1, sha: t.head }])).toMatchObject([{ merged: true, untracked: true }]);
    expect(await t.tidy(t.head)).toEqual([{ repo: 'app', worktree: 'removed', branch: 'deleted' }]);
    expect(existsSync(t.wt)).toBe(false);
    expect(t.has(t.home)).toBe(false);
  });

  it('keeps a new commit and a new file of a reopened session, and says so', async () => {
    const t = await squashed(kind);
    const next = commit(t.wt, 'fix.txt');
    writeFileSync(join(t.wt, 'draft.md'), 'not committed yet');
    expect(await t.ws.leftovers(1, [t.repo], BRANCH, [1], [{ repo_id: 1, sha: t.head }])).toMatchObject([{ merged: false, untracked: true }]);
    expect(await t.tidy(t.head)).toEqual([{ repo: 'app', worktree: 'kept (uncommitted changes)', branch: 'kept (not merged)' }]);
    expect(existsSync(join(t.wt, 'draft.md'))).toBe(true);
    expect(git(t.wt, 'rev-parse', BRANCH)).toBe(next);
    // its own PR merged too: now it goes
    if (kind !== 'worktree of the owner') git(t.wt, 'push', 'origin', BRANCH);
    squash(t.remote, BRANCH);
    expect(await t.tidy(t.head, next)).toEqual([{ repo: 'app', worktree: 'removed', branch: 'deleted' }]);
  });

  it('keeps work the session put on another branch of its checkout', async () => {
    const t = await squashed(kind);
    git(t.wt, 'checkout', '-q', '-b', 'fix-from-main', 'HEAD~1');
    commit(t.wt, 'fix.txt');
    writeFileSync(join(t.wt, 'draft.md'), 'not committed yet');
    expect(await t.tidy(t.head)).toEqual([{ repo: 'app', worktree: 'kept (uncommitted changes)', branch: 'kept (not merged)' }]);
    expect(existsSync(join(t.wt, 'draft.md'))).toBe(true);
  });

  it('keeps the branch when the merged head is not known', async () => {
    const t = await squashed(kind);
    for (const shas of [[], ['1'.repeat(40)], ['--help']]) expect((await t.ws.leftovers(1, [t.repo], BRANCH, [1], shas.map((sha) => ({ repo_id: 1, sha }))))[0].merged, String(shas)).toBe(false);
    // the head of another repo of the session is none of this one
    expect((await t.ws.leftovers(1, [t.repo], BRANCH, [1], [{ repo_id: 2, sha: t.head }]))[0].merged).toBe(false);
    expect((await t.tidy())[0].branch).toBe('kept (not merged)');
    expect(t.has(t.home)).toBe(true);
  });

  it('an older server sends no heads: its repo ids count as before', async () => {
    const t = await squashed(kind);
    expect(await t.ws.tidy(1, [t.repo], BRANCH, { deleteMerged: true, force: false, mergedHint: [1] })).toEqual([{ repo: 'app', worktree: 'removed', branch: 'deleted' }]);
  });
});

it('a branch behind the merged head goes: the PR was brought up to date on GitHub, which this clone never fetched', async () => {
  const t = await squashed('github');
  git(t.remote, 'checkout', '-q', BRANCH);
  const head = commit(t.remote, 'updated-on-github.txt');
  git(t.remote, 'checkout', '-q', 'main');
  squash(t.remote, BRANCH);
  git(t.remote, 'branch', '-D', BRANCH);
  expect(await t.tidy(head)).toEqual([{ repo: 'app', worktree: 'removed', branch: 'deleted' }]);
});

describe('the janitor', () => {
  it('cleans up a squash-merged session, but nothing a reopened one made since', async () => {
    const root = tmp('dsp-heads-jan-');
    const wsDir = tmp('dsp-heads-jan-ws-');
    const dir = join(root, 'app');
    git(root, 'init', '-b', 'main', dir);
    commit(dir, 'a.txt');
    const s = await startServer();
    s.ctx.janitor.closeDelayMs = 0;
    const worker = startWorker(s.port, { LOCAL_REPO_DIRS: root, WORKSPACES_DIR: wsDir });
    try {
      await waitFor(() => s.ctx.hub.connected, 'worker');
      await s.call('POST', '/projects', { key: 'MH', name: 'Heads' });
      const repo = (await s.call<Repo>('POST', '/projects/MH/repos', { local_path: dir })).data;
      const ws = new Workspaces(serverRoot(wsDir, 'default'));
      const make = async (name: string, status: Session['status']) => {
        const x = s.ctx.store.createSession({ started_by: OWNER, worker_id: s.ctx.store.defaultWorkerId(), project_id: repo.project_id, kind: 'work', title: name, status, force_plan: false, branch: `dispatch/mh-${name}`, initial_prompt: '', source_id: null, item_ids: [] });
        const wt = await ws.prepare(spec(x.id, x.branch!, repo));
        const head_sha = commit(wt, `${name}.txt`);
        squash(dir, x.branch!);
        s.ctx.store.upsertPr({ session_id: x.id, repo_id: repo.id, number: 100 + x.id, url: '', title: name, state: 'merged', mergeable: null, mergeable_state: null, head_ref: x.branch!, head_sha });
        return { id: x.id, wt, branch: x.branch! };
      };
      const said = (id: number) => s.ctx.store.events(id).flatMap((e) => (e.body.kind === 'system' && e.body.text.startsWith('Cleaned up.') ? [e.body.text] : []));
      const finish = async (id: number) => {
        await s.call('POST', `/sessions/${id}/finish`, { status: 'completed' });
        return waitFor(() => said(id)[0], 'the cleanup note');
      };
      const merged = await make('merged', 'idle');
      expect(await finish(merged.id)).toBe('Cleaned up. app: worktree removed; app: branch deleted.');

      const reopened = await make('reopened', 'idle');
      commit(reopened.wt, 'fix.txt');
      writeFileSync(join(reopened.wt, 'draft.md'), 'x\n');
      expect(await finish(reopened.id)).toBe('Cleaned up. app: worktree kept (uncommitted changes); app: branch kept (not merged).');
      expect(existsSync(join(reopened.wt, 'draft.md'))).toBe(true);
      expect(git(dir, 'log', '--format=%s', '-1', reopened.branch)).toBe('fix.txt');

      // what the Inbox offers to clean up: only the one with nothing new
      const old = await make('old', 'completed');
      const offer = (await s.call('POST', '/cleanup/check')).data;
      expect(offer).toMatchObject({ branches: 1, worktrees: 1, sessions: [{ id: old.id }] });
      await s.call('POST', '/cleanup');
      expect(existsSync(old.wt)).toBe(false);
      expect(existsSync(join(reopened.wt, 'draft.md'))).toBe(true);
    } finally {
      await stopWorker(worker);
      await s.app.close();
    }
  }, 60_000);
});

describe.each(['github', 'hosted'] as const)('the branch on the remote (%s)', (kind) => {
  /** A merged PR of a session, and the repo that holds its remote branch. */
  const setup = async () => {
    const s = await startServer({ DATA_DIR: tmp('dsp-heads-rem-') });
    await s.call('POST', '/projects', { key: 'RM', name: 'Remote' });
    const project_id = s.ctx.store.projectByKey('RM')!.id;
    const work = tmp('dsp-heads-work-');
    git(work, 'init', '-b', 'main');
    commit(work, 'a.txt');
    const repo = s.ctx.store.addRepo(project_id, { github_owner: 'me', github_name: 'app', default_branch: 'main', check_command: null, kind });
    let remote = join(tmp('dsp-heads-gh-'), 'app.git');
    if (kind === 'hosted') {
      await s.ctx.hosted.importFrom(repo, work, {});
      remote = s.ctx.hosted.dir(repo);
    } else git(work, 'clone', '--bare', '.', remote);
    git(work, 'remote', 'add', 'origin', remote);
    git(work, 'checkout', '-q', '-b', BRANCH);
    const x = s.ctx.store.createSession({ started_by: OWNER, worker_id: s.ctx.store.defaultWorkerId(), project_id, kind: 'work', title: 'x', status: 'completed', force_plan: false, branch: BRANCH, initial_prompt: '', source_id: null, item_ids: [] });
    const sha = (ref: string) => { try { return git(remote, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`); } catch { throw Object.assign(new Error('Not Found'), { status: 404 }); } };
    const within = (a: string, b: string) => { try { git(remote, 'merge-base', '--is-ancestor', a, b); return true; } catch { return false; } };
    // GitHub's answers, from the bare repo
    fakeGithub(s.ctx, {
      git: {
        getRef: async (a: { ref: string }) => ({ data: { object: { sha: sha(`refs/${a.ref}`) } } }),
        deleteRef: async (a: { ref: string }) => { git(remote, 'update-ref', '-d', `refs/${a.ref}`); return { data: {} }; },
      },
      repos: {
        compareCommits: async ({ base, head }: { base: string; head: string }) => {
          const [b, h] = [sha(base), sha(head)];
          return { data: { status: b === h ? 'identical' : within(h, b) ? 'behind' : within(b, h) ? 'ahead' : 'diverged' } };
        },
      },
    });
    // the worker has nothing on disk for it
    s.ctx.hub.isConnected = () => true;
    s.ctx.hub.cmd = (async () => []) as typeof s.ctx.hub.cmd;
    const pushed = (file: string) => {
      const head = commit(work, file);
      git(work, 'push', '-q', 'origin', BRANCH);
      return head;
    };
    const pr = (head_sha: string | null, number = 5) => s.ctx.store.upsertPr({ session_id: x.id, repo_id: repo.id, number, url: '', title: 'x', state: 'merged', mergeable: null, mergeable_state: null, head_ref: BRANCH, head_sha });
    const tidy = () => s.ctx.janitor.tidy(s.ctx.store.session(x.id)!, { deleteMerged: true, force: false });
    return { s, work, pushed, pr, tidy, left: () => git(remote, 'branch', '--list', BRANCH) !== '' };
  };
  const where = kind === 'hosted' ? 'in Dispatch' : 'on GitHub';

  it('goes at the merged head, or behind it', async () => {
    const t = await setup();
    t.pr(t.pushed('b.txt'));
    expect(await t.tidy()).toEqual([{ repo: 'app', worktree: 'none', branch: 'deleted on GitHub' }]);
    expect(t.left()).toBe(false);
    // the merge took a later commit than the branch has now
    const first = git(t.work, 'rev-parse', 'HEAD');
    const later = t.pushed('c.txt');
    git(t.work, 'push', '-q', 'origin', `${later}:refs/keep/pr`);
    git(t.work, 'push', '-q', '-f', 'origin', `${first}:refs/heads/${BRANCH}`);
    t.pr(later);
    await t.tidy();
    expect(t.left()).toBe(false);
    // and one that is gone already is no news
    expect(await t.tidy()).toEqual([]);
    await t.s.app.close();
  });

  it('stays with a commit pushed after the merge, and says so', async () => {
    const t = await setup();
    t.pr(t.pushed('b.txt'));
    t.pushed('fix.txt');
    expect(await t.tidy()).toEqual([{ repo: 'app', worktree: 'none', branch: `kept (it has commits ${where} that are not merged)` }]);
    expect(t.left()).toBe(true);
    await t.s.app.close();
  });

  it('stays when no head of the merge is known', async () => {
    const t = await setup();
    t.pushed('b.txt');
    t.pr(null);
    await t.tidy();
    expect(t.left()).toBe(true);
    await t.s.app.close();
  });
});
