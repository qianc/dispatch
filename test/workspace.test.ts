import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { Workspaces } from '../src/worker/workspace.ts';
import type { StartSpec } from '../src/shared/protocol.ts';
import { DEFAULT_RUN_OPTIONS, type Repo } from '../src/shared/types.ts';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

describe('Workspaces (git)', () => {
  let remoteRoot: string;
  let ws: Workspaces;
  let repo: Repo;
  const spec = (branch: string | null, id = 1): StartSpec => ({
    session_id: id, kind: branch ? 'work' : 'planner', project_key: 'HC', project_name: 'HC', importance_scale: [], effort_scale: [],
    title: 't', branch, repos: [repo], items: [], source: null, prompt: '', force_plan: false, options: DEFAULT_RUN_OPTIONS, claude_account: null, github_account: null, resume: null, resume_note: null,
  });

  beforeEach(() => {
    remoteRoot = mkdtempSync(join(tmpdir(), 'dsp-remote-'));
    const bare = join(remoteRoot, 'me', 'hc.git');
    execFileSync('git', ['init', '--bare', '-b', 'main', bare]);
    const seed = mkdtempSync(join(tmpdir(), 'dsp-seed-'));
    git(seed, 'init', '-b', 'main');
    writeFileSync(join(seed, 'a.txt'), 'one\n');
    git(seed, 'add', '.');
    git(seed, 'commit', '-m', 'init');
    git(seed, 'push', bare, 'main');
    ws = new Workspaces(mkdtempSync(join(tmpdir(), 'dsp-ws-')), `file://${remoteRoot}`);
    repo = { id: 1, project_id: 1, github_owner: 'me', github_name: 'hc', default_branch: 'main', check_command: null, local_path: null, worktree_from: null, setup_command: null };
  });

  it('deploys a GitHub repo from a fresh checkout of the newest default branch, then removes it (DISP-37)', async () => {
    await ws.refresh(repo); // a clone from before the merge
    const bare = join(remoteRoot, 'me', 'hc.git');
    const other = mkdtempSync(join(tmpdir(), 'dsp-other-'));
    git(other, 'clone', bare, '.');
    writeFileSync(join(other, 'b.txt'), 'merged\n');
    git(other, 'add', '.');
    git(other, 'commit', '-m', 'merged on GitHub');
    git(other, 'push', 'origin', 'main');
    const sha = git(bare, 'rev-parse', 'main');
    const res = await ws.deploy({ ...repo, deploy_command: 'cat b.txt && echo "$DISPATCH_DEPLOY_SHA $DISPATCH_DEPLOY_BRANCH" && pwd' });
    expect(res).toMatchObject({ ok: true, sha });
    expect(res.output).toContain(`merged\n${sha} main`);
    const dir = res.output.split('\n').pop()!;
    expect(existsSync(dir)).toBe(false);
    const failed = await ws.deploy({ ...repo, deploy_command: 'echo nope >&2; exit 2' });
    expect(failed).toMatchObject({ ok: false, output: 'nope' });
  });

  it('creates a worktree on the session branch and pushes it', async () => {
    const cwd = await ws.prepare(spec('dispatch/hc-1-x'));
    expect(git(cwd, 'branch', '--show-current')).toBe('dispatch/hc-1-x');
    writeFileSync(join(cwd, 'b.txt'), 'two\n');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-m', 'add b');
    await ws.pushBranch(repo, 1, 'dispatch/hc-1-x');
    expect(git(join(remoteRoot, 'me', 'hc.git'), 'branch', '--list', 'dispatch/hc-1-x')).toContain('dispatch/hc-1-x');
    // preparing again reuses the worktree
    expect(await ws.prepare(spec('dispatch/hc-1-x'))).toBe(cwd);
  });

  it('checks out an existing remote branch when a session continues work on it', async () => {
    const cwd = await ws.prepare(spec('dispatch/hc-1-x'));
    writeFileSync(join(cwd, 'b.txt'), 'two\n');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-m', 'add b');
    await ws.pushBranch(repo, 1, 'dispatch/hc-1-x');
    await ws.tidy(1, [repo], null, { deleteMerged: false, force: true });
    const again = await ws.prepare(spec('dispatch/hc-1-x', 2));
    expect(git(again, 'log', '-1', '--format=%s')).toBe('add b');
  });

  it('merges locally, runs the check and pushes the base branch', async () => {
    const cwd = await ws.prepare(spec('feat'));
    writeFileSync(join(cwd, 'b.txt'), 'two\n');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-m', 'add b');
    await ws.pushBranch(repo, 1, 'feat');
    const seen: number[] = [];
    const check = "printf ' ✓ test/a.test.ts (2 tests) 1ms\\n'; sleep 1.2; printf ' ✓ test/b.test.ts (1 test) 1ms\\n'; test -f b.txt";
    const res = await ws.mergeLocal({ ...repo, check_command: check }, 'feat', 'Merge #1', (p) => seen.push(p.units));
    expect(res).toMatchObject({ ok: true, check: { ok: true, units: 2 } });
    expect(res.check!.duration_ms).toBeGreaterThanOrEqual(1000);
    // progress while it ran (the first file before the pause), and at the end
    expect(seen[0]).toBe(1);
    expect(seen.at(-1)).toBe(2);
    expect(git(join(remoteRoot, 'me', 'hc.git'), 'log', 'main', '-1', '--format=%s')).toBe('Merge #1');
  });

  it('does not lock the repo while the check runs, and pushes nothing if main moved on meanwhile', async () => {
    const cwd = await ws.prepare(spec('feat'));
    writeFileSync(join(cwd, 'b.txt'), 'two\n');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-m', 'add b');
    await ws.pushBranch(repo, 1, 'feat');
    const merging = ws.mergeLocal({ ...repo, check_command: 'sleep 2' }, 'feat', 'Merge #1');
    await new Promise((r) => setTimeout(r, 500));
    // the repo answers while the check runs
    const t = Date.now();
    expect(await ws.branchStatus(repo, 'feat')).toMatchObject({ exists: true });
    expect(Date.now() - t).toBeLessThan(1500);
    // another merge lands on main meanwhile
    const other = mkdtempSync(join(tmpdir(), 'dsp-other-'));
    git(other, 'clone', '-q', join(remoteRoot, 'me', 'hc.git'), '.');
    writeFileSync(join(other, 'c.txt'), 'three\n');
    git(other, 'add', '.');
    git(other, 'commit', '-m', 'other');
    git(other, 'push', '-q', 'origin', 'main');
    const res = await merging;
    expect(res).toMatchObject({ ok: false, check: { ok: true } });
    expect(res.output).toMatch(/main moved on while the check ran/);
    expect(git(join(remoteRoot, 'me', 'hc.git'), 'log', 'main', '-1', '--format=%s')).toBe('other');
  });

  it('does not run the check again at merge when the session check passed on the merged tree', async () => {
    const r = { ...repo, check_command: 'echo ran >> ../check-runs; test -f b.txt' };
    const cwd = await ws.prepare(spec('feat'));
    writeFileSync(join(cwd, 'b.txt'), 'two\n');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-m', 'add b');
    expect((await ws.sessionCheck(r, 1)).code).toBe(0);
    await ws.pushBranch(r, 1, 'feat');
    const res = await ws.mergeLocal(r, 'feat', 'Merge #1');
    expect(res).toMatchObject({ ok: true, check_reused: true });
    expect(res.check).toBeUndefined();
    expect(git(join(remoteRoot, 'me', 'hc.git'), 'log', 'main', '-1', '--format=%s')).toBe('Merge #1');
  });

  it('squashes the branch into one commit, and refuses a repo that requires signatures when it cannot sign (DISP-282)', async () => {
    const cwd = await ws.prepare(spec('feat'));
    for (const f of ['b', 'c']) {
      writeFileSync(join(cwd, `${f}.txt`), 'x\n');
      git(cwd, 'add', '.');
      git(cwd, 'commit', '-m', `add ${f}`);
    }
    await ws.pushBranch(repo, 1, 'feat');
    git(ws.cacheDir(repo), 'config', 'commit.gpgsign', 'false');
    const refused = await ws.mergeLocal(repo, 'feat', 'Merge #1', undefined, [], null, undefined, false, { squash: true, signed: true });
    expect(refused).toMatchObject({ ok: false });
    expect(refused.output).toContain('cannot sign commits for me/hc (commit.gpgsign is not true)');
    const res = await ws.mergeLocal(repo, 'feat', 'Merge #1', undefined, [], null, undefined, false, { squash: true });
    const bare = join(remoteRoot, 'me', 'hc.git');
    expect(res).toMatchObject({ ok: true, merge_sha: git(bare, 'rev-parse', 'main'), head_sha: git(bare, 'rev-parse', 'feat') });
    expect(git(bare, 'log', 'main', '--format=%s %p').split('\n')).toHaveLength(2);
    expect(git(bare, 'log', 'main', '-1', '--format=%s')).toBe('Merge #1');
  });

  it('takes a green GitHub CI run on the head as the check, when the merge has exactly its tree (DISP-260)', async () => {
    const r = { ...repo, check_command: 'echo ran >> ../check-runs; test -f b.txt' };
    const cwd = await ws.prepare(spec('feat'));
    writeFileSync(join(cwd, 'b.txt'), 'two\n');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-m', 'add b');
    await ws.pushBranch(r, 1, 'feat');
    const res = await ws.mergeLocal(r, 'feat', 'Merge #1', undefined, [], null, undefined, true);
    expect(res).toMatchObject({ ok: true, ci_reused: true });
    expect(res.check).toBeUndefined();
    // main moved on: the merge is a tree CI did not test, so the check runs
    const cwd2 = await ws.prepare(spec('feat2', 2));
    writeFileSync(join(cwd2, 'd.txt'), 'four\n');
    git(cwd2, 'add', '.');
    git(cwd2, 'commit', '-m', 'add d');
    await ws.pushBranch(r, 2, 'feat2');
    const other = mkdtempSync(join(tmpdir(), 'dsp-other-'));
    git(other, 'clone', '-q', join(remoteRoot, 'me', 'hc.git'), '.');
    writeFileSync(join(other, 'c.txt'), 'three\n');
    git(other, 'add', '.');
    git(other, 'commit', '-m', 'other');
    git(other, 'push', '-q', 'origin', 'main');
    const moved = await ws.mergeLocal(r, 'feat2', 'Merge #2', undefined, [], null, undefined, true);
    expect(moved).toMatchObject({ ok: true, check: { ok: true } });
    expect(moved.ci_reused).toBeUndefined();
  });

  it('runs the check at merge when main moved on, or the session check ran on uncommitted changes', async () => {
    const r = { ...repo, check_command: 'test -f b.txt' };
    const cwd = await ws.prepare(spec('feat'));
    writeFileSync(join(cwd, 'b.txt'), 'two\n');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-m', 'add b');
    writeFileSync(join(cwd, 'scratch.txt'), 'not committed\n');
    expect((await ws.sessionCheck(r, 1)).code).toBe(0); // dirty: not remembered
    await ws.pushBranch(r, 1, 'feat');
    expect(await ws.mergeLocal(r, 'feat', 'Merge #1')).toMatchObject({ ok: true, check: { ok: true } });
    // a clean pass on the branch, then main moves on: the merged tree is new, so it is checked
    const cwd2 = await ws.prepare(spec('feat2', 2));
    writeFileSync(join(cwd2, 'd.txt'), 'four\n');
    git(cwd2, 'add', '.');
    git(cwd2, 'commit', '-m', 'add d');
    expect((await ws.sessionCheck(r, 2)).code).toBe(0);
    await ws.pushBranch(r, 2, 'feat2');
    const other = mkdtempSync(join(tmpdir(), 'dsp-other-'));
    git(other, 'clone', '-q', join(remoteRoot, 'me', 'hc.git'), '.');
    writeFileSync(join(other, 'c.txt'), 'three\n');
    git(other, 'add', '.');
    git(other, 'commit', '-m', 'other');
    git(other, 'push', '-q', 'origin', 'main');
    const res = await ws.mergeLocal(r, 'feat2', 'Merge #2');
    expect(res).toMatchObject({ ok: true, check: { ok: true } });
    expect(res.check_reused).toBeUndefined();
  });

  it('reports a failing check without pushing', async () => {
    const cwd = await ws.prepare(spec('feat'));
    writeFileSync(join(cwd, 'b.txt'), 'two\n');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-m', 'add b');
    await ws.pushBranch(repo, 1, 'feat');
    const res = await ws.mergeLocal({ ...repo, check_command: 'exit 3' }, 'feat', 'Merge #1');
    expect(res.ok).toBe(false);
    expect(res.output).toMatch(/Check failed/);
    expect(git(join(remoteRoot, 'me', 'hc.git'), 'log', 'main', '-1', '--format=%s')).toBe('init');
  });

  it('reports conflicts and leaves the base branch alone', async () => {
    const cwd = await ws.prepare(spec('feat'));
    writeFileSync(join(cwd, 'a.txt'), 'branch\n');
    git(cwd, 'commit', '-am', 'branch edit');
    await ws.pushBranch(repo, 1, 'feat');
    const other = await ws.prepare(spec('other', 2));
    writeFileSync(join(other, 'a.txt'), 'main\n');
    git(other, 'commit', '-am', 'main edit');
    git(other, 'push', 'origin', 'HEAD:main');
    const res = await ws.mergeLocal(repo, 'feat', 'Merge #1');
    expect(res).toMatchObject({ ok: false, conflict: true });
    expect(git(join(remoteRoot, 'me', 'hc.git'), 'log', 'main', '-1', '--format=%s')).toBe('main edit');
  });

  it('gives planner sessions a detached read-only checkout of the base branch', async () => {
    const cwd = await ws.prepare(spec(null));
    expect(git(cwd, 'branch', '--show-current')).toBe('');
  });
});

describe('Workspaces edge cases', () => {
  it('reopens a cleaned-up session on its local branch without losing unpushed commits, and serializes parallel prepares', async () => {
    const remoteRoot = mkdtempSync(join(tmpdir(), 'dsp-remote-'));
    const bare = join(remoteRoot, 'me', 'hc.git');
    execFileSync('git', ['init', '--bare', '-b', 'main', bare]);
    const seed = mkdtempSync(join(tmpdir(), 'dsp-seed-'));
    git(seed, 'init', '-b', 'main');
    writeFileSync(join(seed, 'a.txt'), 'one\n');
    git(seed, 'add', '.');
    git(seed, 'commit', '-m', 'init');
    git(seed, 'push', bare, 'main');
    const ws = new Workspaces(mkdtempSync(join(tmpdir(), 'dsp-ws-')), `file://${remoteRoot}`);
    const repo: Repo = { id: 1, project_id: 1, github_owner: 'me', github_name: 'hc', default_branch: 'main', check_command: null, local_path: null, worktree_from: null, setup_command: null };
    const spec = (branch: string, id: number): StartSpec => ({
      session_id: id, kind: 'work', project_key: 'HC', project_name: 'HC', importance_scale: [], effort_scale: [],
      title: 't', branch, repos: [repo], items: [], source: null, prompt: '', force_plan: false, options: DEFAULT_RUN_OPTIONS, claude_account: null, github_account: null, resume: null, resume_note: null,
    });
    // first use of a repo by three sessions at once: one clone, three worktrees
    const dirs = await Promise.all([ws.prepare(spec('b1', 1)), ws.prepare(spec('b2', 2)), ws.prepare(spec('b3', 3))]);
    expect(dirs.map((d) => git(d, 'branch', '--show-current'))).toEqual(['b1', 'b2', 'b3']);
    writeFileSync(join(dirs[0], 'local.txt'), 'unpushed\n');
    git(dirs[0], 'add', '.');
    git(dirs[0], 'commit', '-m', 'unpushed work');
    await ws.tidy(1, [repo], null, { deleteMerged: false, force: true });
    const again = await ws.prepare(spec('b1', 1));
    expect(git(again, 'log', '-1', '--format=%s')).toBe('unpushed work');
  });
});
