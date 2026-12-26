import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RUN_OPTIONS } from '../src/shared/types.ts';
import { NO_RULES } from '../src/server/github.ts';
import { fakeGithub } from './github.ts';
import { OWNER } from './helpers.ts';
import { setup, type Setup } from './orchestrator-helpers.ts';

type Run = { name: string; status: string; conclusion: string | null; html_url: null };
const run = (name: string, conclusion: string): Run => ({ name, status: 'completed', conclusion, html_url: null });

// DISP-334: the orchestrator hears how a step was merged. "merged" alone let it take Dispatch's own merge for the owner's.
describe('orchestrator: how a step was merged', () => {
  let t: Setup;
  beforeEach(async () => { t = await setup(); });
  afterEach(async () => {
    await t.s.app.close();
    vi.restoreAllMocks();
  });

  /** Step 1 with an open PR #7 on a GitHub whose state the test changes; `sync` reads it as the poll does. */
  const step = async (auto_merge: 'off' | 'github', runs: Run[]) => {
    const p = await t.approved({ options: { ...DEFAULT_RUN_OPTIONS, auto_merge } });
    const child = await t.startStep(p.id, p.first.id);
    t.store.updateSession(child, { branch: 'b' });
    const gh = { merged: false, required: [] as string[] };
    const pull = () => ({ number: 7, html_url: '', title: 'PR', state: gh.merged ? 'closed' : 'open', merged_at: gh.merged ? 'now' : null, mergeable: true, mergeable_state: runs.every((r) => r.conclusion === 'success') ? 'clean' : 'unstable', head: { ref: 'b', sha: 'abc' }, base: { ref: 'main' } });
    fakeGithub(t.s.ctx, {
      pulls: { list: async () => ({ data: [pull()] }), get: async () => ({ data: pull() }), merge: async () => { gh.merged = true; return { data: {} }; } },
      checks: { listForRef: async () => ({ data: { check_runs: runs, total_count: runs.length } }) },
      repos: { compareCommits: async () => ({ data: { behind_by: 0 } }) },
      git: { deleteRef: async () => ({ data: {} }) },
      paginate: async (fn: (a: unknown) => Promise<{ data: unknown }>, args: unknown) => (await fn(args)).data,
    });
    t.s.ctx.github.branchRules = () => ({ value: { ...NO_RULES, required_checks: gh.required }, ask: Promise.resolve({ ...NO_RULES, required_checks: gh.required }) });
    t.status(child, 'running');
    t.status(child, 'idle');
    const sync = () => t.s.ctx.github.syncSession(t.store.session(child)!);
    await sync();
    /** what the orchestrator was told of step 1 last */
    const told = () => {
      t.status(p.id, 'running');
      t.status(p.id, 'idle');
      return t.events(p.id).flatMap((e) => e.split('\n')).filter((l) => l.startsWith('- Step 1 "Token store"')).at(-1) ?? '';
    };
    const name = `- Step 1 "Token store" (AA, session #${child})`;
    return { p, child, gh, sync, told, name };
  };

  it('by Dispatch: with the red checks that are not required, and the stop that is over', async () => {
    const { gh, sync, told, name } = await step('github', [run('unit-tests', 'success'), run('e2e', 'failure')]);
    const stop = 'checks failed (e2e): Dispatch sees no required check on main, so every check counts';
    await expect.poll(told).toContain(`${name}: ${stop}.`);
    // the owner makes only unit-tests required on GitHub: the next sync merges
    gh.required = ['unit-tests'];
    await sync();
    await expect.poll(told).toContain(`${name}: merged by Dispatch (auto-merge); red, but not required: e2e. It had stopped before (${stop}): that is over.`);
  });

  it('by Dispatch, all green: only that', async () => {
    const { told, name } = await step('github', [run('unit-tests', 'success')]);
    await expect.poll(told).toContain(`${name}: merged by Dispatch (auto-merge).`);
  });

  it('by hand on GitHub: not by Dispatch', async () => {
    const { gh, sync, told, name } = await step('github', [run('unit-tests', 'failure')]);
    await expect.poll(told).toContain('checks failed (unit-tests)');
    gh.merged = true;
    await sync();
    await expect.poll(told).toContain(`${name}: merged on GitHub (Dispatch has no record of merging it itself). It had stopped before (checks failed (unit-tests)`);
  });

  it('by hand, after an auto-merge that did not come to it because the branch had moved on', async () => {
    const runs = [run('unit-tests', 'failure')];
    const { child, gh, sync, told, name } = await step('github', runs);
    await expect.poll(told).toContain('checks failed');
    const pr = t.store.prs({ session_id: child })[0];
    await expect(t.s.ctx.github.merge(pr.id, 'github', 'squash', null, 'older', 'by Dispatch (auto-merge)')).rejects.toThrow('new commits');
    gh.merged = true;
    await sync();
    await expect.poll(told).toContain(`${name}: merged on GitHub (`);
  });

  it('by the owner in Dispatch, and only that merge counts as their hands on the PR page', async () => {
    const { child, told, name } = await step('off', [run('unit-tests', 'success')]);
    const pr = t.store.prs({ session_id: child })[0];
    await t.s.ctx.github.merge(pr.id, 'github', 'squash', { user: OWNER, name: OWNER });
    await expect.poll(told).toContain(`${name}: merged by the owner, in Dispatch.`);
    expect(t.store.mergeEvents(child)).toEqual([]);
  });

  it('a merge that failed leaves no trace: the owner merges on GitHub after it', async () => {
    const { child, gh, sync, told, name } = await step('off', [run('unit-tests', 'success')]);
    const pr = t.store.prs({ session_id: child })[0];
    vi.spyOn(t.s.ctx.github as unknown as { mergeOpen: () => Promise<unknown> }, 'mergeOpen').mockRejectedValue(new Error('GitHub is down'));
    await expect(t.s.ctx.github.merge(pr.id, 'github', 'squash', { user: OWNER, name: OWNER })).rejects.toThrow('GitHub is down');
    gh.merged = true;
    await sync();
    await expect.poll(told).toContain(`${name}: merged on GitHub (Dispatch has no record of merging it itself).`);
  });
});
