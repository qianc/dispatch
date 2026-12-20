import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Item, Session } from '../src/shared/types.ts';
import { PROMPT_KIND, runKinds } from '../src/server/scheduler.ts';
import { dispatchMcp } from '../src/worker/mcp.ts';
import { plannerPrompt } from '../src/worker/prompts.ts';
import { prServer } from './project-prs-helpers.ts';

// DISP-296: a schedule runs a kind's brief on chosen repos; DISP-294: the daily GitHub review acts by
// itself where its settings allow; DISP-295: an audit's report becomes the items the owner ticks.
type Tools = { instance: { _registeredTools: Record<string, unknown> } };
const tools = (run: boolean) => Object.keys((dispatchMcp('planner', async () => null, undefined, undefined, true, undefined, undefined, false, [], false, run) as unknown as Tools).instance._registeredTools);

async function setup() {
  const t = await prServer();
  const schedule = async (body: Record<string, unknown> = {}) =>
    (await t.s.call('POST', '/projects/PP/schedules', { name: 'Daily', at_time: '06:00', run_kind: 'github-review', ...body })).data;
  const run = async (id: number): Promise<Session> => (await t.s.call('POST', `/schedules/${id}/run`)).data;
  return { ...t, schedule, run };
}

describe('run kinds', () => {
  it('a kind is a brief file: a new file is a new kind', () => {
    expect(runKinds().map((k) => k.id)).toEqual(expect.arrayContaining(['audit', 'github-review']));
    const dir = mkdtempSync(join(tmpdir(), 'kinds-'));
    writeFileSync(join(dir, 'refactor.md'), '# Refactoring\n\nFind code to merge.\n');
    // the prompt kind (DISP-307) is built in, before the files
    expect(runKinds(dir)).toEqual([PROMPT_KIND, { id: 'refactor', title: 'Refactoring', brief: 'Find code to merge.' }]);
  });

  it('refuses an unknown kind and a local repo', async () => {
    const t = await setup();
    const bad = await t.s.call('POST', '/projects/PP/schedules', { name: 'x', at_time: '06:00', run_kind: 'nope' });
    expect(bad.status).toBe(400);
    expect(bad.data.error).toMatch(/Kinds: .*github-review/);
    // the form shows each kind's brief, so the owner knows what the scope adds to
    expect((await t.s.call('GET', '/run-kinds')).data).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'github-review', brief: expect.stringContaining('failed GitHub Actions runs') })]));
    await t.s.app.close();
  });

  it('runs one session per project of its repos, with the brief, and one run at a time', async () => {
    const t = await setup();
    await t.s.call('POST', '/projects', { key: 'QQ', name: 'QQ' });
    const other = (await t.s.call('POST', '/projects/QQ/repos', { github_owner: 'me', github_name: 'lib' })).data;
    const sc = await t.schedule({ repo_ids: [t.repo.id, other.id], scope_md: 'Security only.', options: { auto_merge: 'github' } });
    const first = await t.run(sc.id);
    const runs = t.s.ctx.store.sessions({ kind: 'planner' }).filter((x) => x.schedule_id === sc.id);
    expect(runs.map((x) => x.project_key).sort()).toEqual(['PP', 'QQ']);
    expect(first).toMatchObject({ run_kind: 'github-review', auto_handled: true, title: 'GitHub review: Daily' });
    const spec = t.s.ctx.sessions.spec(runs.find((x) => x.project_key === 'QQ')!, '', null, null);
    expect(spec.run).toMatchObject({ kind: 'github-review', repos: ['me/lib'], auto_merge: true });
    const text = plannerPrompt(spec);
    expect(text).toContain('Security only.');
    expect(text).toContain('## Your brief');
    expect(text).toContain('merge_pr');
    expect(text).toMatch(/the scope wins/);
    // each session names its repos and the schedule's project; the schedule lists every session of its last run
    expect(runs.find((x) => x.project_key === 'QQ')!.initial_prompt).toMatch(/a schedule of PP\).*me\/lib/);
    const view = (await t.s.call('GET', '/projects/PP/schedules')).data[0];
    expect(view.last_runs.map((r: { project_key: string }) => r.project_key)).toEqual(['PP', 'QQ']);
    // QQ's own list shows the run of PP that covers its repo
    expect((await t.s.call('GET', '/projects/QQ/schedules')).data).toEqual([expect.objectContaining({ id: sc.id, project_key: 'PP' })]);
    expect(tools(true)).toEqual(expect.arrayContaining(['github_findings', 'merge_pr', 'report_findings', 'propose_batch', 'create_item']));
    expect(tools(false)).not.toContain('merge_pr');
    expect((await t.s.call('POST', `/schedules/${sc.id}/run`)).status).toBe(409);
    await t.s.app.close();
  });

  it('merges only a bot PR with passing checks, when auto-merge is on, and files it as done and auto-handled', async () => {
    const t = await setup();
    t.prs.set(5, { number: 5, html_url: 'https://github.com/me/app/pull/5', title: 'Bump x', state: 'open', merged_at: null, draft: false, user: { login: 'dependabot[bot]' }, head: { ref: 'dep-5', sha: 'sha5' }, base: { ref: 'main' }, mergeable: true });
    t.prs.set(6, { ...t.prs.get(5)!, number: 6, user: { login: 'someone' }, head: { ref: 'b6', sha: 'sha6' } });
    t.checks.set('sha5', [{ name: 'ci', status: 'completed', conclusion: 'success' }]);
    t.checks.set('sha6', [{ name: 'ci', status: 'completed', conclusion: 'success' }]);

    const off = await t.schedule({ name: 'Off' });
    const r1 = await t.run(off.id);
    await expect(t.s.ctx.sessions.rpc(r1.id, 'merge_pr', { repo: 'me/app', number: 5, reason: 'patch' })).rejects.toThrow(/auto-merge off/);

    const on = await t.schedule({ name: 'On', options: { auto_merge: 'github' } });
    const r2 = await t.run(on.id);
    await expect(t.s.ctx.sessions.rpc(r2.id, 'merge_pr', { repo: 'me/app', number: 6, reason: 'x' })).rejects.toThrow(/not a dependency bot/);
    t.checks.set('sha5', [{ name: 'ci', status: 'completed', conclusion: 'failure' }]);
    await expect(t.s.ctx.sessions.rpc(r2.id, 'merge_pr', { repo: 'me/app', number: 5, reason: 'x' })).rejects.toThrow(/checks are failure/);
    expect(t.args('pulls.merge')).toEqual([]);

    t.checks.set('sha5', [{ name: 'ci', status: 'completed', conclusion: 'success' }]);
    const res = await t.s.ctx.sessions.rpc(r2.id, 'merge_pr', { repo: 'me/app', number: 5, reason: 'patch bump, checks pass' }) as { item: string };
    expect(t.args('pulls.merge')).toEqual([expect.objectContaining({ pull_number: 5, merge_method: 'squash', sha: 'sha5' })]);
    const item = t.s.ctx.store.items(t.project.id, { status: ['done'] }).find((i) => i.key === res.item)!;
    expect(item).toMatchObject({ status: 'done', auto_handled: true, title: 'Merged me/app#5: Bump x' });
    await t.s.app.close();
  });

  it("a run's batch and its items are auto-handled; items it files for the owner are not", async () => {
    const t = await setup();
    const sc = await t.schedule();
    const r = await t.run(sc.id);
    const filed = await t.s.ctx.sessions.rpc(r.id, 'create_item', { type: 'bug', title: 'Failing check on main', body_md: 'x', importance: 2, effort: null }) as { id: number };
    expect(t.s.ctx.store.item(filed.id)!.auto_handled).toBe(false);
    const reply = String(await t.s.ctx.sessions.rpc(r.id, 'propose', { type: 'batch', title: 'Bump y', item_ids: [], new_items: [{ type: 'bug', title: 'Bump y for GHSA-1', body_md: 'x', importance: 3, effort: null }], prompt: '' }));
    expect(reply).toMatch(/^Started session #/);
    const work = t.s.ctx.store.sessions({ kind: 'work' })[0];
    expect(work.auto_handled).toBe(true);
    expect(t.s.ctx.store.itemsByIds(work.item_ids).map((i: Item) => i.auto_handled)).toEqual([true]);
    await t.s.app.close();
  });

  it("an audit's report is a card of findings; the ticked ones become items", async () => {
    const t = await setup();
    const sc = await t.schedule({ run_kind: 'audit' });
    const r = await t.run(sc.id);
    const finding = { repo: 'me/app', severity: 'high', evidence_md: 'src/db.ts:9 builds SQL from input', action_md: 'Use a bound parameter', type: 'bug', importance: 3, effort: null };
    await t.s.ctx.sessions.rpc(r.id, 'report_findings', { title: 'Security audit', summary_md: 'Two findings.', findings: [{ ...finding, title: 'SQL injection' }, { ...finding, severity: 'low', title: 'Unused export' }] });
    const ev = t.s.ctx.store.events(r.id).find((e) => e.body.kind === 'proposal')!;
    const proposal = ev.body.kind === 'proposal' ? ev.body.proposal : null;
    expect(proposal).toMatchObject({ type: 'items', report: { title: 'Security audit', findings: [{ severity: 'high' }, { severity: 'low' }] } });
    const items = proposal!.type === 'items' ? proposal!.items : [];
    expect(items[0].body_md).toContain('## Suggested action');
    const made = (await t.s.call('POST', `/sessions/${r.id}/accept-items`, { items: [items[0]], event_id: ev.id })).data;
    expect(made.map((i: Item) => i.title)).toEqual(['SQL injection']);
    await t.s.app.close();
  });
});
