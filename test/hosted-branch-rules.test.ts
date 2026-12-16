import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_RUN_OPTIONS, type Repo } from '../src/shared/types.ts';
import { GitHub } from '../src/server/github.ts';
import { startServer, OWNER } from './helpers.ts';
import { fakeGithub } from './github.ts';

const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: ENV, encoding: 'utf8' }).trim();
const tryGit = (cwd: string, ...a: string[]) => { try { return git(cwd, ...a); } catch { return null; } };

type Server = Awaited<ReturnType<typeof startServer>>;

/**
 * A server with a hosted repo linked to the upstream me/app (a folder standing in for github.com),
 * a session's branch pushed into it, and GitHub saying the upstream's main has these rulesets.
 */
async function setup(rulesets: { type: string }[], auto_merge: 'off' | 'local' | 'github' = 'off') {
  const gh = mkdtempSync(join(tmpdir(), 'dsp-hbgh-'));
  const upstream = join(gh, 'me', 'app.git');
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', upstream]);
  const s = await startServer({ DATA_DIR: mkdtempSync(join(tmpdir(), 'dsp-hbd-')), GITHUB_GIT_BASE: gh });
  // the real lookup, against the fake GitHub
  s.ctx.github.branchRules = GitHub.prototype.branchRules.bind(s.ctx.github);
  const created: unknown[] = [];
  const pr = () => ({ number: 12, html_url: 'https://github.com/me/app/pull/12', title: 'Add b', state: 'open', merged_at: null, mergeable: true, mergeable_state: 'clean', head: { ref: 'dispatch/hb-1-add-b', sha: 'x' }, base: { ref: 'main' }, body: '' });
  fakeGithub(s.ctx, {
    pulls: { create: async (a: unknown) => { created.push(a); return { data: pr() }; }, get: async () => ({ data: pr() }), list: async () => ({ data: created.length ? [pr()] : [] }) },
    checks: { listForRef: async () => ({ data: { check_runs: [] } }) },
    repos: { compareCommits: async () => ({ data: { behind_by: 0 } }) },
    request: async (route: string) => {
      if (route.endsWith('/rules/branches/{branch}')) return { data: rulesets };
      if (route.endsWith('/branches/{branch}')) return { data: { protected: false } };
      throw Object.assign(new Error('Not Found'), { status: 404 });
    },
  });
  await s.call('POST', '/projects', { key: 'HB', name: 'Hosted rules' });
  const seed = mkdtempSync(join(tmpdir(), 'dsp-hbs-'));
  git(seed, 'init', '--quiet', '-b', 'main');
  writeFileSync(join(seed, 'a.txt'), 'one\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '--quiet', '-m', 'one');
  const p = s.ctx.store.projectByKey('HB')!;
  let repo: Repo = s.ctx.store.addRepo(p.id, { github_owner: 'hosted', github_name: 'app', default_branch: 'main', check_command: null, kind: 'hosted', upstream_owner: 'me', upstream_name: 'app' });
  await s.ctx.hosted.importFrom(repo, seed, {});
  repo = s.ctx.store.repo(repo.id)!;
  const session = s.ctx.store.createSession({ started_by: OWNER, worker_id: s.ctx.store.defaultWorkerId(),
    project_id: p.id, kind: 'work', title: 'Add b', status: 'idle', force_plan: false, branch: 'dispatch/hb-1-add-b',
    initial_prompt: '', source_id: null, item_ids: [], options: { ...DEFAULT_RUN_OPTIONS, auto_merge },
  });
  const w = mkdtempSync(join(tmpdir(), 'dsp-hbw-'));
  git(w, 'clone', '--quiet', s.ctx.hosted.dir(repo), '.');
  git(w, 'checkout', '--quiet', '-b', session.branch!);
  writeFileSync(join(w, 'b.txt'), 'two\n');
  git(w, 'add', '.');
  git(w, 'commit', '--quiet', '-m', 'Add b (HB-1)');
  git(w, 'push', '--quiet', 'origin', session.branch!);
  return { s, repo, session, upstream, created };
}

const REASON = 'main on me/app requires a pull request and status checks: open a PR on GitHub instead';

// DISP-287: a hosted repo's review is merged in Dispatch, then its default branch is pushed to the
// upstream; where the upstream's default branch requires a pull request or status checks, it is not merged here.
describe('hosted reviews and the upstream default branch rules', () => {
  let s: Server | undefined;
  afterEach(async () => {
    await s?.app.close();
    s = undefined;
  });

  it('a merge is refused before anything is merged, and the page says why and offers the PR on GitHub', async () => {
    const t = await setup([{ type: 'pull_request' }, { type: 'required_status_checks' }]);
    s = t.s;
    const mainBefore = git(s.ctx.hosted.dir(t.repo), 'rev-parse', 'refs/heads/main');
    const [row] = await s.ctx.github.syncSession(t.session);
    const page = await s.call('GET', `/prs/${row.id}`);
    expect(page.data).toMatchObject({ github_only: REASON, can_merge: true, merge_note: null });
    // whatever `how` the caller sends
    for (const how of ['local', 'github']) {
      const res = await s.call('POST', `/prs/${row.id}/merge`, { how, method: 'merge' });
      expect(res).toMatchObject({ status: 400, data: { error: `${REASON}.` } });
    }
    expect(git(s.ctx.hosted.dir(t.repo), 'rev-parse', 'refs/heads/main')).toBe(mainBefore);
    expect(tryGit(t.upstream, 'rev-parse', '--verify', '--quiet', 'refs/heads/main')).toBeNull();
    expect(s.ctx.store.pr(row.id)!.state).toBe('open');
    // the way it goes instead
    await s.ctx.hosted.pushUpstream(t.repo, t.upstream, ['refs/heads/main'], {});
    expect((await s.call('POST', `/prs/${row.id}/github-pr`)).status).toBe(200);
    expect(t.created).toEqual([expect.objectContaining({ owner: 'me', repo: 'app', head: t.session.branch, base: 'main' })]);
  });

  it('auto-merge stops with the reason instead of merging', async () => {
    const t = await setup([{ type: 'pull_request' }], 'local');
    s = t.s;
    const mainBefore = git(s.ctx.hosted.dir(t.repo), 'rev-parse', 'refs/heads/main');
    const [row] = await s.ctx.github.syncSession(t.session);
    expect(s.ctx.store.pr(row.id)).toMatchObject({ state: 'open', blocked: 'main on me/app requires a pull request: open a PR on GitHub instead' });
    expect(git(s.ctx.hosted.dir(t.repo), 'rev-parse', 'refs/heads/main')).toBe(mainBefore);
  });

  it('without such a rule it merges here and pushes to the upstream', async () => {
    const t = await setup([{ type: 'non_fast_forward' }]);
    s = t.s;
    const [row] = await s.ctx.github.syncSession(t.session);
    expect((await s.call('GET', `/prs/${row.id}`)).data).toMatchObject({ github_only: null });
    const res = await s.call('POST', `/prs/${row.id}/merge`, { how: 'local', method: 'merge' });
    expect(res.data).toMatchObject({ ok: true });
    expect(git(t.upstream, 'rev-parse', 'refs/heads/main')).toBe(git(s.ctx.hosted.dir(t.repo), 'rev-parse', 'refs/heads/main'));
  });
});
