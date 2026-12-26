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
interface Rules { rulesets: { type: string; parameters?: unknown }[]; branch: Record<string, unknown>; protection?: Record<string, unknown> }

type Run = { name: string; status: string; conclusion: string | null };
const GREEN: Run[] = [{ name: 'test', status: 'completed', conclusion: 'success' }];

/** GitHub with one open PR #5 on me/gh, its check runs (green by default), and the branch rules the test sets. */
function github(s: Server, rules: Rules, runs: Run[] = GREEN, mergeableState = 'clean') {
  let merged = false;
  const pr = () => ({ number: 5, html_url: 'https://github.com/me/gh/pull/5', title: 'PR', state: merged ? 'closed' : 'open', merged_at: merged ? 'now' : null, mergeable: true, mergeable_state: mergeableState, head: { ref: 'b', sha: 'abc' }, base: { ref: 'main' }, body: '' });
  const notFound = () => Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }));
  return fakeGithub(s.ctx, {
    pulls: {
      list: async () => ({ data: [pr()] }),
      get: async () => ({ data: pr() }),
      merge: async () => { merged = true; return { data: {} }; },
      listFiles: async () => ({ data: [] }),
    },
    git: { deleteRef: async () => ({ data: {} }) },
    checks: { listForRef: async () => ({ data: { check_runs: runs, total_count: runs.length } }) },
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
    expect(await s.ctx.github.branchRules(repo, sess).ask).toEqual({ signatures: true, pull_request: true, status_checks: true, non_fast_forward: true, linear_history: true, required_checks: [] });
    // classic protection only, read access: its status checks show, its review rule does not
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60_000);
    rules.rulesets = [];
    rules.branch = { protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: 'non_admins', contexts: ['test'], checks: [] } } };
    expect(await s.ctx.github.branchRules(repo, sess).ask).toEqual({ ...NO_RULES, status_checks: true, required_checks: ['test'] });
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

  it('without the rule (or once it is gone, a minute later) the worker merges as before', async () => {
    const { w, session } = await setup();
    const rules: Rules = { rulesets: [{ type: 'pull_request' }], branch: { protected: false } };
    github(s, rules);
    const job = session('off');
    await s.ctx.github.syncSession(job);
    const pr = s.ctx.store.prs({ session_id: job.id })[0];
    expect((await s.call('POST', `/prs/${pr.id}/merge`, { how: 'local', method: 'merge', sha: 'abc' }, as('bob'))).status).toBe(400);
    rules.rulesets = [];
    // still the kept rule within the minute
    expect((await s.call('POST', `/prs/${pr.id}/merge`, { how: 'local', method: 'merge', sha: 'abc' }, as('bob'))).status).toBe(400);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    const ok = await s.call('POST', `/prs/${pr.id}/merge`, { how: 'local', method: 'merge', sha: 'abc' }, as('bob'));
    expect(ok.status).toBe(200);
    expect(w.cmds('merge_local')).toHaveLength(1);
  });

  it('a rule added a minute ago stops the worker merge before GitHub refuses its push (DISP-332)', async () => {
    const { w, session } = await setup();
    const rules: Rules = { rulesets: [], branch: { protected: false } };
    github(s, rules);
    const job = session('off');
    await s.ctx.github.syncSession(job);
    const pr = s.ctx.store.prs({ session_id: job.id })[0];
    expect((await s.call('GET', `/prs/${pr.id}`, undefined, as('bob'))).data.github_only).toBeNull();
    rules.rulesets = [{ type: 'pull_request' }];
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    const res = await s.call('POST', `/prs/${pr.id}/merge`, { how: 'local', method: 'merge', sha: 'abc' }, as('bob'));
    expect(res).toMatchObject({ status: 400, data: { error: 'main requires a pull request: merge on GitHub.' } });
    expect(w.cmds('merge_local')).toEqual([]);
  });

  it('names the required checks: from rulesets and classic protection (DISP-329)', async () => {
    const { repo, session } = await setup();
    const rules: Rules = {
      rulesets: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'unit-tests' }, { context: 'lint', integration_id: 15368 }] } }],
      branch: { protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: 'everyone', contexts: ['ci/woodpecker'], checks: [{ context: 'ci/woodpecker', app_id: null }, { context: 'build', app_id: 1 }] } } },
    };
    github(s, rules);
    const sess = session('off');
    expect((await s.ctx.github.branchRules(repo, sess).ask).required_checks).toEqual(['unit-tests', 'lint', 'ci/woodpecker', 'build']);
    // an admin reads the full protection too; classic checks turned off name none
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60_000);
    rules.rulesets = [];
    rules.branch = { protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: 'off', contexts: ['ci/woodpecker'], checks: [] } } };
    rules.protection = { required_status_checks: { contexts: ['test'], checks: [{ context: 'test', app_id: 1 }] } };
    expect((await s.ctx.github.branchRules(repo, sess).ask).required_checks).toEqual(['test']);
  });

  it.each([['the branch', '/branches/{branch}'], ['its protection', '/protection']])('one failed read of %s does not take a required check away (DISP-332)', async (_n, route) => {
    const { repo, session } = await setup();
    const protection = { required_status_checks: { enforcement_level: 'everyone', contexts: ['test'], checks: [] } };
    const gh = github(s, { rulesets: [], branch: { protected: true, protection: { enabled: true, ...protection } }, protection: { ...protection, required_pull_request_reviews: {} } });
    const sess = session('off');
    const before = await s.ctx.github.branchRules(repo, sess).ask;
    expect(before).toMatchObject({ required_checks: ['test'], pull_request: true });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    gh.impl.request = ((real) => async (r: string, ...a: unknown[]) => (r.endsWith(route) && !r.includes('/rules/') ? Promise.reject(Object.assign(new Error('Bad gateway'), { status: 502 })) : real(r, ...a)))(gh.impl.request);
    expect(await s.ctx.github.branchRules(repo, sess).ask).toEqual(before);
  });

  it('rulesets it may not read: the last answer stays (none yet: all checks decide)', async () => {
    const { repo, session } = await setup();
    github(s, { rulesets: [], branch: { protected: false } });
    const gh = s.ctx.github as unknown as { as: (...a: unknown[]) => { octo: { request: (route: string) => Promise<unknown> } } };
    const real = gh.as.bind(gh);
    vi.spyOn(gh, 'as').mockImplementation((...a: unknown[]) => {
      const r = real(...a);
      return { ...r, octo: Object.assign(Object.create(r.octo), { request: async () => Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 })) }) };
    });
    expect(await s.ctx.github.branchRules(repo, session('off')).ask).toEqual(NO_RULES);
  });
});

// DISP-329: where the default branch requires checks, only those decide auto-merge; the others report.
describe('auto-merge and the required checks', () => {
  let s: Server;
  const closers: (() => void)[] = [];
  afterEach(async () => {
    closers.splice(0).forEach((c) => c());
    await s?.app.close();
    vi.restoreAllMocks();
  });

  const NONE_REQUIRED = 'Dispatch sees no required check on main, so every check counts';
  const REQUIRED: Rules = { rulesets: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'unit-tests' }] } }], branch: { protected: false } };
  const run = (name: string, status: string, conclusion: string | null = null): Run => ({ name, status, conclusion });
  const unitGreen = run('unit-tests', 'completed', 'success');

  const setup = async (auto_merge: 'off' | 'local' = 'local') => {
    s = await startMultiUser();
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
    const job = s.ctx.store.createSession({
      project_id: p.id, kind: 'work', title: 'bob', status: 'idle', force_plan: false, branch: 'b', initial_prompt: 'go',
      source_id: null, item_ids: [], worker_id: r.data.worker.id, started_by: 'bob', options: { ...DEFAULT_RUN_OPTIONS, auto_merge },
    });
    return { w, job, repo: s.ctx.store.repos(p.id)[0] };
  };

  /** Sync the session once: did auto-merge merge PR #5, and what stopped it? */
  const autoMerge = async (rules: Rules, runs: Run[], mergeableState = 'clean') => {
    const { job } = await setup();
    const gh = github(s, rules, runs, mergeableState);
    await s.ctx.github.syncSession(job);
    const pr = s.ctx.store.prs({ session_id: job.id })[0];
    return { merged: gh.calls.some((c) => c.method === 'pulls.merge'), blocked: s.ctx.store.pr(pr.id)!.blocked, job, gh };
  };

  it('merges once the required check is green, while a report-only check still runs', async () => {
    expect(await autoMerge(REQUIRED, [unitGreen, run('e2e', 'in_progress')])).toMatchObject({ merged: true, blocked: null });
  });

  it('merges when a report-only check is red, though GitHub calls the PR unstable', async () => {
    expect(await autoMerge(REQUIRED, [unitGreen, run('e2e', 'completed', 'failure')], 'unstable')).toMatchObject({ merged: true, blocked: null });
  });

  it('waits for a required check that runs, and stops on one that is red', async () => {
    expect(await autoMerge(REQUIRED, [run('unit-tests', 'in_progress'), run('e2e', 'completed', 'success')])).toMatchObject({ merged: false, blocked: null });
    await s.app.close();
    closers.splice(0).forEach((c) => c());
    expect(await autoMerge(REQUIRED, [run('unit-tests', 'completed', 'failure'), run('e2e', 'completed', 'success')])).toMatchObject({ merged: false, blocked: 'checks failed (unit-tests)' });
  });

  it('waits for a required check with no run on the head yet, and says so once it has not started in time', async () => {
    const { job, gh } = await autoMerge(REQUIRED, [run('e2e', 'completed', 'success')]);
    expect(gh.calls.some((c) => c.method === 'pulls.merge')).toBe(false);
    const pr = s.ctx.store.prs({ session_id: job.id })[0];
    expect(s.ctx.store.pr(pr.id)!.blocked).toBeNull();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000);
    await s.ctx.github.syncSession(s.ctx.store.session(job.id)!);
    expect(gh.calls.some((c) => c.method === 'pulls.merge')).toBe(false);
    expect(s.ctx.store.pr(pr.id)!.blocked).toBe('required checks did not start (unit-tests)');
  });

  it('with no required checks every check decides, as before', async () => {
    const none: Rules = { rulesets: [], branch: { protected: false } };
    expect(await autoMerge(none, [unitGreen, run('e2e', 'in_progress')])).toMatchObject({ merged: false, blocked: null });
    await s.app.close();
    closers.splice(0).forEach((c) => c());
    expect(await autoMerge(none, [unitGreen, run('e2e', 'completed', 'failure')])).toMatchObject({ merged: false, blocked: `checks failed (e2e): ${NONE_REQUIRED}` });
    await s.app.close();
    closers.splice(0).forEach((c) => c());
    expect(await autoMerge(none, [unitGreen], 'unstable')).toMatchObject({ merged: false, blocked: `GitHub says its checks are not all green (unstable): ${NONE_REQUIRED}` });
  });

  it('a PR it stopped goes on at the next sync after the rules changed on GitHub (DISP-332)', async () => {
    const rules: Rules = { rulesets: [], branch: { protected: false } };
    const { job, gh } = await autoMerge(rules, [unitGreen, run('e2e', 'completed', 'failure')]);
    const merged = () => gh.calls.some((c) => c.method === 'pulls.merge');
    expect(merged()).toBe(false);
    rules.rulesets = REQUIRED.rulesets;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await s.ctx.github.syncSession(s.ctx.store.session(job.id)!);
    expect(merged()).toBe(true);
    expect(s.ctx.store.prs({ session_id: job.id })[0]).toMatchObject({ state: 'merged', blocked: null });
  });

  it('a merge that GitHub refused is tried again once the rules changed (DISP-332)', async () => {
    const rules: Rules = { rulesets: [...REQUIRED.rulesets, { type: 'pull_request' }], branch: { protected: false } };
    const { job } = await setup();
    const gh = github(s, rules, [unitGreen]);
    const merge = gh.impl.pulls.merge;
    gh.impl.pulls.merge = async () => { throw Object.assign(new Error('A review is required'), { status: 405, response: {} }); };
    const sync = () => s.ctx.github.syncSession(s.ctx.store.session(job.id)!);
    const tries = () => gh.calls.filter((c) => c.method === 'pulls.merge').length;
    await sync();
    await sync();
    expect(tries()).toBe(1);
    expect(s.ctx.store.prs({ session_id: job.id })[0].blocked).toContain('GitHub refused the merge');
    gh.impl.pulls.merge = merge;
    rules.rulesets = REQUIRED.rulesets;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await sync();
    expect(tries()).toBe(2);
    expect(s.ctx.store.prs({ session_id: job.id })[0].state).toBe('merged');
  });

  it('a required check that did not start holds the PR no longer once the rule names another one (DISP-332)', async () => {
    const rules: Rules = { ...REQUIRED };
    const { job, gh } = await autoMerge(rules, [run('e2e', 'completed', 'success')]);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 31 * 60_000);
    await s.ctx.github.syncSession(s.ctx.store.session(job.id)!);
    expect(s.ctx.store.prs({ session_id: job.id })[0].blocked).toBe('required checks did not start (unit-tests)');
    rules.rulesets = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'e2e' }] } }];
    clock.mockReturnValue(now + 33 * 60_000);
    await s.ctx.github.syncSession(s.ctx.store.session(job.id)!);
    expect(gh.calls.some((c) => c.method === 'pulls.merge')).toBe(true);
  });

  it('a merge on the worker takes the required checks green as the check, whatever the others say', async () => {
    const { w, job, repo } = await setup('off');
    await s.call('PATCH', `/repos/${repo.id}`, { check_command: 'npm test' }, as('alice'));
    // the rules as mergeOnWorker reads them (a branch whose rules GitHub enforces sends the merge to GitHub instead)
    let required = ['unit-tests'];
    s.ctx.github.branchRules = () => ({ value: { ...NO_RULES, required_checks: required }, ask: Promise.resolve({ ...NO_RULES, required_checks: required }) });
    github(s, { rulesets: [], branch: { protected: false } }, [unitGreen, run('e2e', 'completed', 'failure')]);
    await s.ctx.github.syncSession(job);
    const pr = s.ctx.store.prs({ session_id: job.id })[0];
    // the fake GitHub never shows the worker's merge: the PR stays open for the next one
    s.ctx.github.syncPr = async () => ({ ...s.ctx.store.pr(pr.id)!, state: 'merged' });
    expect((await s.call('POST', `/prs/${pr.id}/merge`, { how: 'local', method: 'merge', sha: 'abc' }, as('bob'))).status).toBe(200);
    expect(w.cmds('merge_local')[0]).toMatchObject({ sha: 'abc', ci_green: true });
    // a required check has no run on the head: the worker runs the check
    required = ['unit-tests', 'build'];
    await s.call('POST', `/prs/${pr.id}/merge`, { how: 'local', method: 'merge', sha: 'abc' }, as('bob'));
    expect(w.cmds('merge_local')[1]).not.toHaveProperty('ci_green');
    // no required checks: all must be green, as before
    required = [];
    await s.call('POST', `/prs/${pr.id}/merge`, { how: 'local', method: 'merge', sha: 'abc' }, as('bob'));
    expect(w.cmds('merge_local')[2]).not.toHaveProperty('ci_green');
  });
});
