import type { ChildProcess } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RUN_OPTIONS, type Session } from '../src/shared/types.ts';
import { workPrompt } from '../src/worker/prompts.ts';
import type { StartSpec } from '../src/shared/protocol.ts';
import { startServer, startWorker, stopWorker, waitFor, OWNER } from './helpers.ts';
import { fakeGithub } from './github.ts';

const spec = (o: Partial<typeof DEFAULT_RUN_OPTIONS>): StartSpec => ({
  session_id: 1, kind: 'work', project_key: 'P', project_name: 'P', importance_scale: [], effort_scale: [], title: 't', branch: 'b',
  repos: [], items: [], source: null, prompt: '', force_plan: false, options: { ...DEFAULT_RUN_OPTIONS, ...o }, claude_account: null, github_account: null, resume: null, resume_note: null,
});

describe('run options in the agent prompt', () => {
  it('pre-answers how to run the plan, and mentions auto-merge', () => {
    expect(workPrompt(spec({}))).toMatch(/choose how to run the plan yourself/);
    expect(workPrompt(spec({ subagents: 'prefer' }))).toMatch(/subagent-driven-development/);
    expect(workPrompt(spec({ subagents: 'none' }))).toMatch(/do not use subagents/);
    expect(workPrompt(spec({}))).not.toMatch(/auto-merge/);
    expect(workPrompt(spec({ auto_merge: 'github' }))).toMatch(/auto-merge/);
  });

  it('with auto-merge, does not tell Claude the owner merges, and asks it not to report merge or deploy state (DISP-40)', () => {
    const local = { id: 1, github_name: 'r', local_path: '/r', attached: true } as unknown as StartSpec['repos'][number];
    expect(workPrompt({ ...spec({}), repos: [local] })).toMatch(/the owner merges/);
    const auto = workPrompt({ ...spec({ auto_merge: 'local' }), repos: [local] });
    expect(auto).not.toMatch(/owner merges/);
    expect(auto).not.toMatch(/merges it from there/);
    expect(auto).toMatch(/Do not say whether it is merged or deployed/);
  });
});

describe('start modes', () => {
  let s: Awaited<ReturnType<typeof startServer>>;
  let worker: ChildProcess;
  const status = async (id: number) => (await s.call('GET', `/sessions/${id}`)).data.session.status as string;

  beforeAll(async () => {
    s = await startServer();
    worker = startWorker(s.port, { MAX_CONCURRENT_SESSIONS: '3' });
    await waitFor(() => s.ctx.hub.connected, 'worker');
    for (const key of ['A', 'B']) {
      await s.call('POST', '/projects', { key: `P${key}`, name: key });
      await s.call('POST', `/projects/P${key}/repos`, { github_owner: 'me', github_name: key });
    }
  });
  afterAll(async () => {
    await stopWorker(worker);
    await s.app.close();
  });

  it('stores options, passes them to the worker, and "now" runs alongside other work', async () => {
    const sent: unknown[] = [];
    const orig = s.ctx.hub.send.bind(s.ctx.hub);
    s.ctx.hub.send = (w, m) => { sent.push(m); return orig(w, m); };
    const a = (await s.call('POST', '/projects/PA/batches', { prompt: 'one', options: { model: 'opus', effort: 'high', subagents: 'none' } })).data as Session;
    expect(a.options).toMatchObject({ model: 'opus', effort: 'high', subagents: 'none', start: 'now', auto_merge: 'off' });
    expect(sent).toContainEqual(expect.objectContaining({ t: 'start', spec: expect.objectContaining({ options: expect.objectContaining({ model: 'opus', effort: 'high' }) }) }));
    await waitFor(async () => (await status(a.id)) === 'waiting_input', 'a waiting');
    const b = (await s.call('POST', '/projects/PB/batches', { prompt: 'two', options: { start: 'now' } })).data as Session;
    expect(b.status).toBe('running'); // A is still working; B starts next to it
    s.ctx.hub.send = orig;
  });

  it('"after" waits for earlier work in the same project only', async () => {
    const c = (await s.call('POST', '/projects/PA/batches', { prompt: 'three', options: { start: 'after' } })).data as Session;
    expect(c.status).toBe('queued'); // A (same project) is waiting for an answer
    const a = (await s.call('GET', '/sessions?project=PA')).data.find((x: Session) => x.initial_prompt === 'one');
    const input = (await s.call('GET', `/sessions/${a.id}`)).data.inputs[0];
    await s.call('POST', `/inputs/${input.id}/answer`, { kind: 'question', answers: { [input.payload.questions[0].question]: 'Small fix' } });
    await waitFor(async () => (await status(a.id)) === 'idle', 'a idle');
    // B (other project) is still busy: "after" only waits for its own project
    await waitFor(async () => (await status(c.id)) !== 'queued', 'c started');
  });
});

describe('auto-merge', () => {
  type Check = { name: string; status: string; conclusion: string | null; html_url: null };
  const setup = async (checks: Check[], mergeable: boolean | null = true, behind = 0, mergeableState = 'clean') => {
    const s = await startServer();
    await s.call('POST', '/projects', { key: 'AM', name: 'AM' });
    await s.call('POST', '/projects/AM/repos', { github_owner: 'me', github_name: 'r' });
    const item = (await s.call('POST', '/projects/AM/items', { title: 'x' })).data;
    const session = s.ctx.store.createSession({ started_by: OWNER, worker_id: s.ctx.store.defaultWorkerId(),
      project_id: item.project_id, kind: 'work', title: 't', status: 'idle', force_plan: false, branch: 'dispatch/am-1-x',
      initial_prompt: '', source_id: null, item_ids: [item.id], options: { ...DEFAULT_RUN_OPTIONS, auto_merge: 'github' },
    });
    let merged = false;
    const merges: unknown[] = [];
    const pr = () => ({ number: 7, html_url: 'u', title: 'PR', state: merged ? 'closed' : 'open', merged_at: merged ? 'now' : null, mergeable, mergeable_state: mergeableState, head: { ref: 'dispatch/am-1-x', sha: 'abc' }, base: { ref: 'main' }, body: '' });
    const fake = {
      pulls: {
        list: async () => ({ data: [pr()] }),
        get: async () => ({ data: pr() }),
        merge: async (args: unknown) => { merges.push(args); merged = true; return { data: {} }; },
      },
      checks: { listForRef: async () => ({ data: { check_runs: checks } }) },
      repos: { compareCommits: async () => ({ data: { behind_by: behind } }) },
    };
    fakeGithub(s.ctx, fake);
    return { s, session, item, merges, fake: fake as Record<string, unknown> };
  };

  it('merges when the agent is done and every check passed, and closes the items', async () => {
    const { s, session, item, merges } = await setup([{ name: 'test', status: 'completed', conclusion: 'success', html_url: null }]);
    await s.ctx.github.syncSession(session);
    expect(merges).toEqual([expect.objectContaining({ pull_number: 7, merge_method: 'squash' })]);
    expect((await s.call('GET', `/items/${item.id}`)).data.status).toBe('done');
    expect(s.ctx.notifier.sent.filter((n) => n.title === 'AM: done and merged')).toEqual([expect.objectContaining({ body: 'r PR #7', url: `/s/${session.id}` })]);
    await s.app.close();
  });

  describe('a token that cannot read checks (fine-grained PATs have no Checks permission)', () => {
    type Run = { name: string; status: string; conclusion: string | null; html_url: string };
    const withRuns = async (runs: Run[]) => {
      const t = await setup([]);
      const fake = t.fake;
      fake.checks = { listForRef: async () => { throw Object.assign(new Error('Resource not accessible by personal access token'), { status: 403 }); } };
      const asked: unknown[] = [];
      fake.actions = { listWorkflowRunsForRepo: async (args: unknown) => { asked.push(args); return { data: { workflow_runs: runs } }; } };
      return { ...t, asked };
    };

    it('reads the GitHub Actions runs of the head commit instead, and merges when they passed', async () => {
      const { s, session, merges, asked } = await withRuns([{ name: 'validate', status: 'completed', conclusion: 'success', html_url: 'u' }]);
      await s.ctx.github.syncSession(session);
      expect(asked).toEqual([expect.objectContaining({ owner: 'me', repo: 'r', head_sha: 'abc' })]);
      expect(merges).toHaveLength(1);
      await s.app.close();
    });

    it('waits for runs still going, and does not merge on a failed run', async () => {
      const running = await withRuns([{ name: 'validate', status: 'in_progress', conclusion: null, html_url: 'u' }]);
      await running.s.ctx.github.syncSession(running.session);
      expect(running.merges).toHaveLength(0);
      await running.s.app.close();

      const failed = await withRuns([{ name: 'validate', status: 'completed', conclusion: 'failure', html_url: 'u' }]);
      await failed.s.ctx.github.syncSession(failed.session);
      expect(failed.merges).toHaveLength(0);
      const events = (await failed.s.call('GET', `/sessions/${failed.session.id}`)).data.events;
      expect(JSON.stringify(events)).toContain('checks failed (validate)');
      await failed.s.app.close();
    });
  });

  it('the inbox card of an auto-merged session no longer shows the message that says the PR is open (DISP-106)', async () => {
    const { s, session } = await setup([{ name: 'test', status: 'in_progress', conclusion: null, html_url: null }]);
    const said = 'AM-1 is built and the pull request is open: https://github.com/me/r/pull/7.';
    s.ctx.store.updateSession(session.id, { last_text: said });
    const card = async () => (await s.call('GET', '/inbox')).data.idle.find((x: { id: number }) => x.id === session.id);
    await s.ctx.github.syncSession(session);
    expect(await card()).toMatchObject({ attention: { kind: 'checking' }, card_text: said });
    // the checks pass and auto-merge runs: the message is out of date now
    const merged = await setup([{ name: 'test', status: 'completed', conclusion: 'success', html_url: null }]);
    merged.s.ctx.store.updateSession(merged.session.id, { last_text: said });
    await merged.s.ctx.github.syncSession(merged.session);
    const after = (await merged.s.call('GET', '/inbox')).data.idle.find((x: { id: number }) => x.id === merged.session.id);
    expect(after).toMatchObject({ attention: { kind: 'merged' }, card_text: null, last_text: said });
    await s.app.close();
    await merged.s.app.close();
  });

  it('pins the merge to the head commit whose checks it read (DISP-210)', async () => {
    const { s, session, merges } = await setup([{ name: 'test', status: 'completed', conclusion: 'success', html_url: null }]);
    await s.ctx.github.syncSession(session);
    expect(merges).toEqual([expect.objectContaining({ pull_number: 7, sha: 'abc' })]);
    await s.app.close();
  });

  it('a merge GitHub refuses (4xx) is told once and not tried again for the same head (DISP-209)', async () => {
    const { s, session, fake } = await setup([{ name: 'test', status: 'completed', conclusion: 'success', html_url: null }]);
    let tries = 0;
    (fake.pulls as Record<string, unknown>).merge = async () => { tries++; throw Object.assign(new Error('At least 1 approving review is required'), { status: 405, response: { status: 405 } }); };
    await s.ctx.github.syncSession(session);
    await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
    expect(tries).toBe(1);
    const pr = s.ctx.store.prs({ session_id: session.id })[0];
    expect(pr.blocked).toBe('GitHub refused the merge: At least 1 approving review is required');
    expect(s.ctx.notifier.sent.filter((n) => n.body.includes('GitHub refused the merge'))).toHaveLength(1);
    await s.app.close();
  });

  it('a 5xx from GitHub\'s merge is tried again at the next sync (DISP-209)', async () => {
    const { s, session, fake } = await setup([{ name: 'test', status: 'completed', conclusion: 'success', html_url: null }]);
    let tries = 0;
    (fake.pulls as Record<string, unknown>).merge = async () => { tries++; throw Object.assign(new Error('Server Error'), { status: 502, response: { status: 502 } }); };
    await s.ctx.github.syncSession(session);
    await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
    expect(tries).toBe(2);
    expect(s.ctx.store.prs({ session_id: session.id })[0].blocked).toBeFalsy();
    await s.app.close();
  });

  it('merges once when two syncs of the same branch run at the same time', async () => {
    const { s, session, merges } = await setup([{ name: 'test', status: 'completed', conclusion: 'success', html_url: null }]);
    await Promise.all([s.ctx.github.syncSession(session), s.ctx.github.syncSession(session)]);
    await s.ctx.github.syncSession(session); // and once more after it is merged
    expect(merges).toHaveLength(1);
    expect(s.ctx.notifier.sent.filter((n) => n.title === 'AM: done and merged')).toHaveLength(1);
    expect((await s.call('GET', `/sessions/${session.id}`)).data.events.filter((e: { body: { text?: string } }) => e.body.text?.startsWith('Auto-merged'))).toHaveLength(1);
    await s.app.close();
  });

  it('a session that changed two repos gets one notice for both merges', async () => {
    const s = await startServer();
    await s.call('POST', '/projects', { key: 'TWO', name: 'Two' });
    for (const name of ['front', 'back']) await s.call('POST', '/projects/TWO/repos', { github_owner: 'me', github_name: name });
    const item = (await s.call('POST', '/projects/TWO/items', { title: 'x' })).data;
    const session = s.ctx.store.createSession({ started_by: OWNER, worker_id: s.ctx.store.defaultWorkerId(),
      project_id: item.project_id, kind: 'work', title: 't', status: 'idle', force_plan: false, branch: 'dispatch/two-1-x',
      initial_prompt: '', source_id: null, item_ids: [item.id], options: { ...DEFAULT_RUN_OPTIONS, auto_merge: 'github' },
    });
    s.ctx.store.updateSession(session.id, { last_text: 'All fixed in both repos.' });
    const merged = new Set<string>();
    const pr = (repo: string) => ({ number: repo === 'front' ? 3 : 4, html_url: 'u', title: 'PR', state: merged.has(repo) ? 'closed' : 'open', merged_at: merged.has(repo) ? 'now' : null, mergeable: true, mergeable_state: 'clean', head: { ref: 'dispatch/two-1-x', sha: `sha-${repo}` }, base: { ref: 'main' }, body: '' });
    fakeGithub(s.ctx, {
      pulls: {
        list: async ({ repo }: { repo: string }) => ({ data: [pr(repo)] }),
        get: async ({ repo }: { repo: string }) => ({ data: pr(repo) }),
        merge: async ({ repo }: { repo: string }) => { merged.add(repo); return { data: {} }; },
      },
      checks: { listForRef: async () => ({ data: { check_runs: [] } }) },
      repos: { compareCommits: async () => ({ data: { behind_by: 0 } }) },
    });
    await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
    expect([...merged].sort()).toEqual(['back', 'front']);
    expect(s.ctx.notifier.sent.map((n) => `${n.title} | ${n.body}`)).toEqual(['TWO: done and merged (2 repos) | All fixed in both repos.']);
    const texts = (await s.call('GET', `/sessions/${session.id}`)).data.events.map((e: { body: { text?: string } }) => e.body.text).filter(Boolean);
    expect(texts).toEqual(expect.arrayContaining(['Auto-merged into front: PR #3 (squash on GitHub).', 'Auto-merged into back: PR #4 (squash on GitHub).']));
    await s.app.close();
  });

  it('sends one notice when a turn ends: the merge result if there is one, else "waiting for you"', async () => {
    const turnEnds = async (checks: Check[], withPr = true) => {
      const { s, session } = await setup(checks);
      if (!withPr) fakeGithub(s.ctx, { pulls: { list: async () => ({ data: [] }) } });
      s.ctx.store.updateSession(session.id, { status: 'running', last_text: 'Fixed the legend.' });
      s.ctx.sessions.onWorkerMessage(s.ctx.workers.legacy().id, { t: 'status', session_id: session.id, status: 'idle' });
      await new Promise((r) => setTimeout(r, 300));
      const titles = s.ctx.notifier.sent.map((n) => `${n.title} | ${n.body}`);
      await s.app.close();
      return titles;
    };
    expect(await turnEnds([{ name: 't', status: 'completed', conclusion: 'success', html_url: null }])).toEqual(['AM: done and merged | Fixed the legend.']);
    expect(await turnEnds([{ name: 'lint', status: 'completed', conclusion: 'failure', html_url: null }])).toEqual(['AM: not auto-merged | r PR #7: checks failed (lint): Dispatch sees no required check on main, so every check counts']);
    expect(await turnEnds([], false)).toEqual(['AM: waiting for you | Fixed the legend.']);
    // checks still run: the merge notice comes later, and is the only one (DISP-291)
    expect(await turnEnds([{ name: 't', status: 'in_progress', conclusion: null, html_url: null }])).toEqual([]);
  });

  it('shows "checking", not "ready to review", while auto-merge waits for the checks (DISP-1)', async () => {
    const checks: Check[] = [{ name: 'test', status: 'in_progress', conclusion: null, html_url: null }];
    const { s, session } = await setup(checks);
    const card = async () => (await s.call('GET', '/inbox')).data.idle.find((x: { id: number }) => x.id === session.id).attention;
    await s.ctx.github.syncSession(session);
    expect(await card()).toMatchObject({ kind: 'checking', text: 'Checking PR #7, then auto-merge.' });
    // the long suite fails: now the owner has to act
    checks[0] = { name: 'test', status: 'completed', conclusion: 'failure', html_url: null };
    await s.ctx.github.syncSession(session);
    expect(await card()).toMatchObject({ kind: 'merge_blocked', text: expect.stringContaining('checks failed (test)') });
    // without auto-merge the same open PR waits for the owner's review
    s.ctx.store.updateSession(session.id, { options: { ...session.options, auto_merge: 'off' } });
    s.ctx.store.setPrBlocked(s.ctx.store.prs({ session_id: session.id })[0].id, null);
    expect(await card()).toMatchObject({ kind: 'review', text: 'PR #7 is ready to review and merge.' });
    await s.app.close();
  });

  it('does not merge on failed checks or conflicts, and says why once', async () => {
    const failed = await setup([{ name: 'lint', status: 'completed', conclusion: 'failure', html_url: null }]);
    await failed.s.ctx.github.syncSession(failed.session);
    await failed.s.ctx.github.syncSession(failed.session);
    expect(failed.merges).toHaveLength(0);
    expect(failed.s.ctx.notifier.sent.filter((n) => n.body.includes('checks failed (lint)'))).toHaveLength(1);
    const failedCard = (await failed.s.call('GET', '/inbox')).data.idle.find((x: { id: number }) => x.id === failed.session.id);
    expect(failedCard.attention).toMatchObject({ kind: 'merge_blocked', text: expect.stringContaining('checks failed (lint)') });
    await failed.s.app.close();

    const pending = await setup([{ name: 'test', status: 'in_progress', conclusion: null, html_url: null }]);
    await pending.s.ctx.github.syncSession(pending.session);
    expect(pending.merges).toHaveLength(0);
    expect(pending.s.ctx.notifier.sent.some((n) => n.title.includes('not auto-merged'))).toBe(false); // just waits
    await pending.s.app.close();

    const conflict = await setup([], false);
    await conflict.s.ctx.github.syncSession(conflict.session);
    expect(conflict.merges).toHaveLength(0);
    expect(conflict.s.ctx.notifier.sent.some((n) => n.body.includes('merge conflicts'))).toBe(true);
    // the inbox card says so plainly
    const card = (await conflict.s.call('GET', '/inbox')).data.idle.find((x: { id: number }) => x.id === conflict.session.id);
    expect(card.attention).toMatchObject({ kind: 'merge_blocked' });
    expect(card.attention.text).toMatch(/Auto-merge stopped: PR #\d+ — it has merge conflicts/);
    await conflict.s.app.close();
  });

  it('waits for a branch behind the default branch and asks the agent once to update it', async () => {
    const { s, session, merges } = await setup([], true, 3);
    const asked: string[] = [];
    s.ctx.github.onBehind = (sess, _repo, n) => asked.push(`${sess.id}:${n}`);
    await s.ctx.github.syncSession(session);
    await s.ctx.github.syncSession(session);
    expect(merges).toHaveLength(0);
    expect(asked).toEqual([`${session.id}:3`]);
    const events = (await s.call('GET', `/sessions/${session.id}`)).data.events;
    expect(events.some((e: { body: { text?: string } }) => e.body.text?.includes('3 commits behind main'))).toBe(true);
    await s.app.close();
  });

  it('a branch still behind after the agent was asked waits for the owner, not "checking" (DISP-32)', async () => {
    const { s, session, merges } = await setup([], true, 3);
    s.ctx.github.onBehind = () => s.ctx.store.updateSession(session.id, { status: 'running' }); // the agent gets the ask
    const card = async () => (await s.call('GET', '/inbox')).data.idle.find((x: { id: number }) => x.id === session.id)?.attention;
    await s.ctx.github.syncSession(session);
    // the agent's turn ends, but the branch is still behind (it updated nothing, or another repo)
    s.ctx.store.updateSession(session.id, { status: 'idle' });
    await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
    expect(merges).toHaveLength(0);
    expect(await card()).toMatchObject({ kind: 'merge_blocked', text: expect.stringContaining('still 3 commits behind main') });
    expect(s.ctx.notifier.sent.filter((n) => n.title === 'AM: not auto-merged')).toHaveLength(1);
    await s.app.close();
  });

  it('the ask to update names the repo (DISP-32)', async () => {
    const { s, session } = await setup([], true, 3);
    s.ctx.store.updateSession(session.id, { sdk_session_id: 'sdk' });
    await s.ctx.github.syncSession(session);
    const asks = (await s.call('GET', `/sessions/${session.id}`)).data.events.filter((e: { body: { kind: string } }) => e.body.kind === 'user');
    expect(asks[0]?.body.text).toContain('your branch in r must include the latest main');
    await s.app.close();
  });

  it('sessions from before the base check keep the old behaviour', async () => {
    const { s, session, merges } = await setup([], true, 3);
    s.ctx.store.db.run("UPDATE sessions SET options = json_set(options, '$.base_check', json('false')) WHERE id = ?", session.id);
    await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
    expect(merges).toHaveLength(1);
    await s.app.close();
  });

  describe('commit statuses (Woodpecker, Jenkins) count like check runs (DISP-231)', () => {
    type Status = { context: string; state: string; target_url: string | null };
    const withStatuses = async (statuses: Status[], mergeableState = 'clean') => {
      const t = await setup([{ name: 'test', status: 'completed', conclusion: 'success', html_url: null }], true, 0, mergeableState);
      (t.fake.repos as Record<string, unknown>).getCombinedStatusForRef = async () => ({ data: { state: 'pending', total_count: statuses.length, statuses } });
      return t;
    };

    it('does not merge on a failing or erroring status, and says why once', async () => {
      for (const state of ['failure', 'error']) {
        const { s, session, merges } = await withStatuses([{ context: 'ci/woodpecker/push', state, target_url: 'w' }]);
        await s.ctx.github.syncSession(session);
        await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
        expect(merges).toHaveLength(0);
        expect(s.ctx.notifier.sent.filter((n) => n.body.includes('checks failed (ci/woodpecker/push)'))).toHaveLength(1);
        await s.app.close();
      }
    });

    it('waits for a pending status, then merges once it passed', async () => {
      const statuses: Status[] = [{ context: 'ci/woodpecker/push', state: 'pending', target_url: 'w' }];
      const { s, session, merges } = await withStatuses(statuses);
      await s.ctx.github.syncSession(session);
      expect(merges).toHaveLength(0);
      expect(s.ctx.notifier.sent.some((n) => n.title.includes('not auto-merged'))).toBe(false);
      statuses[0] = { ...statuses[0], state: 'success' };
      await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
      expect(merges).toHaveLength(1);
      await s.app.close();
    });

    it('does not merge a PR GitHub calls unstable, even when it shows nothing red', async () => {
      const { s, session, merges } = await withStatuses([], 'unstable');
      await s.ctx.github.syncSession(session);
      expect(merges).toHaveLength(0);
      expect(s.ctx.store.prs({ session_id: session.id })[0].blocked).toMatch(/not all green/);
      await s.app.close();
    });

    it('a token that may not read statuses still merges (GitHub\'s unstable state covers it)', async () => {
      const { s, session, merges, fake } = await setup([{ name: 'test', status: 'completed', conclusion: 'success', html_url: null }]);
      (fake.repos as Record<string, unknown>).getCombinedStatusForRef = async () => { throw Object.assign(new Error('Resource not accessible'), { status: 403 }); };
      await s.ctx.github.syncSession(session);
      expect(merges).toHaveLength(1);
      await s.app.close();
    });
  });

  it('reads every page of check runs: a failure on the second page stops the merge (DISP-231)', async () => {
    const { s, session, merges, fake } = await setup([]);
    const runs = [...Array.from({ length: 100 }, (_, i) => ({ name: `ok${i}`, status: 'completed', conclusion: 'success', html_url: null })),
      { name: 'late', status: 'completed', conclusion: 'failure', html_url: null }];
    fake.checks = { listForRef: async ({ page = 1, per_page }: { page?: number; per_page: number }) => ({ data: { total_count: runs.length, check_runs: runs.slice((page - 1) * per_page, page * per_page) } }) };
    await s.ctx.github.syncSession(session);
    expect(merges).toHaveLength(0);
    expect(s.ctx.store.prs({ session_id: session.id })[0].blocked).toMatch(/^checks failed \(late\)/);
    await s.app.close();
  });

  it('in a repo with CI, a new head without checks yet waits for them (CHECKS_MAY_START_MS, DISP-231)', async () => {
    const { s, session, merges } = await setup([]);
    // an earlier PR of the repo had checks
    const repo = s.ctx.store.repos(session.project_id!)[0];
    const old = s.ctx.store.upsertPr({ session_id: null, repo_id: repo.id, number: 1, url: 'u', title: 'old', state: 'merged', mergeable: true, mergeable_state: 'clean', head_ref: 'old', head_sha: 'old' });
    s.ctx.store.setPrMeta(old.id, { ci_state: 'success' });
    await s.ctx.github.syncSession(session);
    expect(merges).toHaveLength(0);
    // half an hour on, still none: the repo runs no CI for this branch
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 31 * 60_000);
    try {
      await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
    } finally {
      clock.mockRestore();
    }
    expect(merges).toHaveLength(1);
    await s.app.close();
  });

  it('merges a fresh head with no checks at once in a repo that never had CI', async () => {
    const { s, session, merges } = await setup([]);
    await s.ctx.github.syncSession(session);
    expect(merges).toHaveLength(1);
    await s.app.close();
  });

  describe('the poll of every session (DISP-230)', () => {
    it('one session whose sync fails does not stop the others', async () => {
      const { s, session, fake } = await setup([{ name: 'test', status: 'completed', conclusion: 'success', html_url: null }]);
      // a newer session (synced first) in a repo GitHub no longer has
      s.ctx.store.createSession({ started_by: OWNER, worker_id: s.ctx.store.defaultWorkerId(),
        project_id: session.project_id, kind: 'work', title: 'gone', status: 'idle', force_plan: false, branch: 'dispatch/am-2-gone',
        initial_prompt: '', source_id: null, item_ids: [], options: { ...DEFAULT_RUN_OPTIONS },
      });
      const pulls = fake.pulls as Record<string, (a: { head: string }) => Promise<unknown>>;
      const list = pulls.list;
      pulls.list = async (a) => { if (a.head.endsWith('gone')) throw Object.assign(new Error('Not Found'), { status: 404 }); return list(a); };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await s.ctx.github.syncAll();
        expect(s.ctx.store.prs({ session_id: session.id })).toHaveLength(1);
        expect(warn.mock.calls.flat().join(' ')).toMatch(/Not Found/);
      } finally {
        warn.mockRestore();
      }
      await s.app.close();
    });

    it('a tick that starts while the last one still runs is skipped', async () => {
      const { s, session, fake } = await setup([{ name: 'test', status: 'in_progress', conclusion: null, html_url: null }]);
      const pulls = fake.pulls as Record<string, (a: unknown) => Promise<unknown>>;
      const list = pulls.list;
      let calls = 0;
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      pulls.list = async (a) => { calls++; await held; return list(a); };
      const first = s.ctx.github.syncAll();
      await s.ctx.github.syncAll(); // the next tick: returns at once
      expect(calls).toBe(1);
      release();
      await first;
      await s.ctx.github.syncAll(); // the one after runs again
      expect(calls).toBe(2);
      expect(s.ctx.store.prs({ session_id: session.id })).toHaveLength(1);
      await s.app.close();
    });
  });

  it('waits while the agent is still working', async () => {
    const { s, session, merges } = await setup([]);
    s.ctx.store.updateSession(session.id, { status: 'running' });
    await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
    expect(merges).toHaveLength(0);
    await s.app.close();
  });
});

describe('a queued "after" batch waits for the earlier batch to merge', () => {
  type Ctx = Awaited<ReturnType<typeof startServer>>;
  let s: Ctx;
  let worker: ChildProcess;
  const merged = new Set<number>();
  const numbers = new Map<string, number>();
  let checksDone = false;
  let stuck = false;

  beforeAll(async () => {
    s = await startServer();
    worker = startWorker(s.port, { FAKE_DELAY_MS: '20' });
    await waitFor(() => s.ctx.hub.connected, 'worker');
    // a stand-in GitHub: one numbered PR per branch; checks run until checksDone
    const pr = (branch: string) => {
      if (!numbers.has(branch)) numbers.set(branch, numbers.size + 1);
      const n = numbers.get(branch)!;
      return { number: n, html_url: 'u', title: branch, state: merged.has(n) ? 'closed' : 'open', merged_at: merged.has(n) ? 'now' : null, mergeable: !stuck, mergeable_state: stuck ? 'dirty' : 'clean', head: { ref: branch, sha: `sha-${n}` }, base: { ref: 'main' }, body: '' };
    };
    fakeGithub(s.ctx, {
      pulls: {
        list: async ({ head }: { head: string }) => ({ data: [pr(head.split(':')[1])] }),
        get: async ({ pull_number }: { pull_number: number }) => ({ data: pr([...numbers].find(([, n]) => n === pull_number)![0]) }),
        merge: async ({ pull_number }: { pull_number: number }) => { merged.add(pull_number); return { data: {} }; },
      },
      checks: { listForRef: async () => ({ data: { check_runs: [{ name: 'ci', status: checksDone ? 'completed' : 'in_progress', conclusion: checksDone ? 'success' : null, html_url: null }] } }) },
      repos: { compareCommits: async () => ({ data: { behind_by: 0 } }) },
    });
  });
  afterAll(async () => {
    await stopWorker(worker);
    await s.app.close();
  });

  const session = async (id: number) => (await s.call('GET', `/sessions/${id}`)).data as { session: Session; inputs: { id: number; payload: { questions: { question: string }[] } }[] };
  /** Batch A (auto-merge) finishes its turn while B (start after) is queued behind it. */
  const twoBatches = async (key: string) => {
    expect((await s.call('POST', '/projects', { key, name: key })).status).toBe(200);
    expect((await s.call('POST', `/projects/${key}/repos`, { github_owner: 'me', github_name: key.toLowerCase() })).status).toBe(200);
    const ra = await s.call('POST', `/projects/${key}/batches`, { prompt: 'first', options: { auto_merge: 'github' } });
    expect(ra.status, JSON.stringify(ra.data)).toBe(200);
    const rb = await s.call('POST', `/projects/${key}/batches`, { prompt: 'second', options: { start: 'after' } });
    expect(rb.status, JSON.stringify(rb.data)).toBe(200);
    const a = ra.data as Session, b = rb.data as Session;
    expect(b.status).toBe('queued');
    const input = await waitFor(async () => (await session(a.id)).inputs[0], 'a asks its question');
    await s.call('POST', `/inputs/${input.id}/answer`, { kind: 'question', answers: { [input.payload.questions[0].question]: 'Small fix' } });
    await waitFor(async () => (await session(a.id)).session.status === 'idle', 'a idle');
    const waiting = await waitFor(async () => { const x = (await session(b.id)).session; return x.waiting_reason?.includes('to merge') ? x : null; }, 'b waits for the merge');
    return { a, b, waiting };
  };

  it('starts once the earlier batch is merged', async () => {
    checksDone = false;
    stuck = false;
    const { a, b, waiting } = await twoBatches('QA');
    expect(waiting).toMatchObject({ status: 'queued', waiting_reason: `Waiting for #${a.id} first to merge` });
    checksDone = true;
    await s.ctx.github.syncSession((await session(a.id)).session); // checks pass: auto-merge, then the queue moves on
    const started = await waitFor(async () => { const x = (await session(b.id)).session; return x.status !== 'queued' ? x : null; }, 'b started');
    expect(started.waiting_reason ?? '').not.toContain('to merge'); // b may already be asking its first question (DISP-153)
  }, 30_000);

  it('holds the queue while the earlier merge is stuck; Start anyway overrides it', async () => {
    checksDone = true;
    stuck = true;
    const { a, b, waiting } = await twoBatches('QB');
    expect(waiting.waiting_reason).toBe(`Waiting for #${a.id} first to merge: it has merge conflicts`);
    await new Promise((r) => setTimeout(r, 300));
    expect((await session(b.id)).session.status).toBe('queued');
    expect((await s.call('POST', `/sessions/${b.id}/start-now`)).status).toBe(200);
    await waitFor(async () => (await session(b.id)).session.status !== 'queued', 'b started anyway');
  }, 30_000);
});
