import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RUN_OPTIONS } from '../src/shared/types.ts';
import { GitHub, githubOnlyReason, NO_RULES } from '../src/server/github.ts';
import { fakeGithub } from './github.ts';
import { as, startMultiUser, waitFor } from './helpers.ts';

type Server = Awaited<ReturnType<typeof startMultiUser>>;

const BOB_TOKEN = 'ghp_bobsOwnToken0001';

/** A hand-driven worker: records commands, answers every one with ok. */
async function rawWorker(port: number, token: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/worker`, { headers: { 'x-worker-token': token } });
  const got: any[] = [];
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    got.push(m);
    if (m.t === 'cmd') ws.send(JSON.stringify({ t: 'cmd_result', req_id: m.req_id, ok: true, data: m.cmd.c === 'merge_local' ? { ok: true, head_sha: 'tip' } : {} }));
  });
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ t: 'hello', live: [], facts: { os: 'linux', hostname: 'h', slots: 2, free_slots: 2, claude_accounts: [], github_accounts: [], local_repo_dirs: [], caps: ['github_cred'] } }));
  return { cmds: (c: string) => got.filter((m) => m.t === 'cmd' && m.cmd.c === c).map((m) => m.cmd), close: () => ws.close() };
}

/** What GitHub says about me/gh's main: its rulesets, the branch, and (admin only) its classic protection. */
interface Rules { rulesets: { type: string }[]; branch: Record<string, unknown>; protection?: Record<string, unknown> }

/** GitHub with one open PR #5 on me/gh, green checks, and the branch rules the test sets. */
function github(s: Server, rules: Rules) {
  let merged = false;
  const pr = () => ({ number: 5, html_url: 'https://github.com/me/gh/pull/5', title: 'PR', state: merged ? 'closed' : 'open', merged_at: merged ? 'now' : null, mergeable: true, mergeable_state: 'clean', head: { ref: 'b', sha: 'abc' }, base: { ref: 'main' }, body: '' });
  const notFound = () => Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }));
  return fakeGithub(s.ctx, {
    pulls: {
      list: async () => ({ data: [pr()] }),
      get: async () => ({ data: pr() }),
      merge: async () => { merged = true; return { data: {} }; },
      listFiles: async () => ({ data: [] }),
    },
    git: { deleteRef: async () => ({ data: {} }) },
    checks: { listForRef: async () => ({ data: { check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }], total_count: 1 } }) },
    repos: { compareCommits: async () => ({ data: { behind_by: 0 } }) },
    paginate: async (fn: (a: unknown) => Promise<{ data: unknown }>, args: unknown) => (await fn(args)).data,
    request: async (route: string) => {
      if (route.endsWith('/rules/branches/{branch}')) return { data: rules.rulesets };
      if (route.endsWith('/branches/{branch}/protection')) return rules.protection ? { data: rules.protection } : notFound();
      if (route.endsWith('/branches/{branch}')) return { data: rules.branch };
      return notFound();
    },
  });
}

// DISP-285: a default branch that requires a pull request or status checks takes no worker merge.
describe('worker merges and the default branch rules', () => {
  let s: Server;
  const closers: (() => void)[] = [];
  afterEach(async () => {
    closers.splice(0).forEach((c) => c());
    await s?.app.close();
    vi.restoreAllMocks();
  });

  const setup = async () => {
    s = await startMultiUser();
    // the real lookup, against the fake GitHub
    s.ctx.github.branchRules = GitHub.prototype.branchRules.bind(s.ctx.github);
    s.ctx.identities.profile = async () => ({ id: 42, login: 'bob-gh', name: 'Bob Builder', email: 'bob@example.com', scopes: 'repo' });
    await s.call('POST', '/projects', { key: 'GH', name: 'GitHub project' }, as('alice'));
    await s.call('POST', '/projects/GH/repos', { github_owner: 'me', github_name: 'gh' }, as('alice'));
    const r = await s.call('POST', '/workers', { name: 'bobs' }, as('bob'));
    const w = await rawWorker(s.port, r.data.secret);
    closers.push(w.close);
    await waitFor(() => s.ctx.hub.isConnected(r.data.worker.id), "bob's worker");
    await s.call('PUT', '/me/github', { token: BOB_TOKEN }, as('bob'));
    const p = s.ctx.store.projectByKey('GH')!;
    const session = (auto_merge: 'off' | 'local') => s.ctx.store.createSession({
      project_id: p.id, kind: 'work', title: 'bob', status: 'idle', force_plan: false, branch: 'b', initial_prompt: 'go',
      source_id: null, item_ids: [], worker_id: r.data.worker.id, started_by: 'bob', options: { ...DEFAULT_RUN_OPTIONS, auto_merge },
    });
    return { w, session, repo: s.ctx.store.repos(p.id)[0] };
  };

  it('githubOnlyReason names what the branch requires', () => {
    expect(githubOnlyReason('main', NO_RULES)).toBeNull();
    expect(githubOnlyReason('main', { ...NO_RULES, signatures: true, non_fast_forward: true, linear_history: true })).toBeNull();
    expect(githubOnlyReason('main', { ...NO_RULES, pull_request: true })).toBe('main requires a pull request: merge on GitHub');
    expect(githubOnlyReason('trunk', { ...NO_RULES, pull_request: true, status_checks: true })).toBe('trunk requires a pull request and status checks: merge on GitHub');
  });

  it('reads rulesets and classic protection: what read access shows, and the rest where it is readable', async () => {
    const { repo, session } = await setup();
    const rules: Rules = { rulesets: [{ type: 'pull_request' }, { type: 'required_status_checks' }, { type: 'non_fast_forward' }, { type: 'required_linear_history' }, { type: 'required_signatures' }], branch: { protected: false } };
    github(s, rules);
    const sess = session('off');
    expect(await s.ctx.github.branchRules(repo, sess).ask).toEqual({ signatures: true, pull_request: true, status_checks: true, non_fast_forward: true, linear_history: true });
    // classic protection only, read access: its status checks show, its review rule does not
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60_000);
    rules.rulesets = [];
    rules.branch = { protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: 'non_admins', contexts: ['test'], checks: [] } } };
    expect(await s.ctx.github.branchRules(repo, sess).ask).toEqual({ ...NO_RULES, status_checks: true });
    // an admin reads the whole protection: a pull request is required too
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 122 * 60_000);
    rules.branch = { protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: 'off', contexts: [], checks: [] } } };
    rules.protection = { required_pull_request_reviews: { required_approving_review_count: 0 }, allow_force_pushes: { enabled: false } };
    expect(await s.ctx.github.branchRules(repo, sess).ask).toEqual({ ...NO_RULES, pull_request: true, non_fast_forward: true });
  });

  it('a worker merge is refused before any worker command, and the page says why', async () => {
    const { w, session } = await setup();
    const gh = github(s, { rulesets: [{ type: 'pull_request' }, { type: 'required_status_checks' }], branch: { protected: false } });
    const job = session('off');
    await s.ctx.github.syncSession(job);
    const pr = s.ctx.store.prs({ session_id: job.id })[0];
    const page = await s.call('GET', `/prs/${pr.id}`, undefined, as('bob'));
    expect(page.data).toMatchObject({ github_only: 'main requires a pull request and status checks: merge on GitHub', can_merge: true });
    const res = await s.call('POST', `/prs/${pr.id}/merge`, { how: 'local', method: 'merge', sha: 'abc' }, as('bob'));
    expect(res).toMatchObject({ status: 400, data: { error: 'main requires a pull request and status checks: merge on GitHub.' } });
    expect(w.cmds('merge_local')).toEqual([]);
    expect(gh.by(BOB_TOKEN)).not.toContain('pulls.merge');
  });

  it('auto-merge set to merge on the worker squashes on GitHub instead, once `test` is green', async () => {
    const { w, session } = await setup();
    const gh = github(s, { rulesets: [{ type: 'pull_request' }, { type: 'required_status_checks' }], branch: { protected: false } });
    const job = session('local');
    await s.ctx.github.syncSession(job);
    expect(gh.calls.filter((c) => c.method === 'pulls.merge').map((c) => c.args)).toEqual([expect.objectContaining({ pull_number: 5, merge_method: 'squash', sha: 'abc' })]);
    expect(w.cmds('merge_local')).toEqual([]);
  });

  it('a squash on the worker is recorded with the commit it merged, not the last one looked at (DISP-318)', async () => {
    const { w, session } = await setup();
    github(s, { rulesets: [{ type: 'required_linear_history' }], branch: { protected: false } });
    const job = session('off');
    await s.ctx.github.syncSession(job);
    const pr = s.ctx.store.prs({ session_id: job.id })[0];
    expect((await s.call('POST', `/prs/${pr.id}/merge`, { how: 'local', method: 'merge' }, as('bob'))).status).toBe(200);
    expect(w.cmds('merge_local')).toEqual([expect.objectContaining({ squash: true })]);
    expect(s.ctx.store.pr(pr.id)).toMatchObject({ state: 'merged', head_sha: 'tip' });
  });

  it('without the rule (or once it is gone, after the cache hour) the worker merges as before', async () => {
    const { w, session } = await setup();
    const rules: Rules = { rulesets: [{ type: 'pull_request' }], branch: { protected: false } };
    github(s, rules);
    const job = session('off');
    await s.ctx.github.syncSession(job);
    const pr = s.ctx.store.prs({ session_id: job.id })[0];
    expect((await s.call('POST', `/prs/${pr.id}/merge`, { how: 'local', method: 'merge', sha: 'abc' }, as('bob'))).status).toBe(400);
    rules.rulesets = [];
    // still the cached rule within the hour
    expect((await s.call('POST', `/prs/${pr.id}/merge`, { how: 'local', method: 'merge', sha: 'abc' }, as('bob'))).status).toBe(400);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60_000);
    const ok = await s.call('POST', `/prs/${pr.id}/merge`, { how: 'local', method: 'merge', sha: 'abc' }, as('bob'));
    expect(ok.status).toBe(200);
    expect(w.cmds('merge_local')).toHaveLength(1);
  });
});
