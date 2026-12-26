// DISP-317: how a plan and its phases show: the one line in lists, the plan's page, and what a live event refreshes.
import { createElement } from 'react';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PhaseChange, PhaseStatus, Plan, PlanFinish, PlanFinishStep, PlanPhase } from '../src/shared/types.ts';
import { apply } from '../web/src/live.ts';
import { finishLines, itemFacts, planLine, startLimit } from '../web/src/planRecord.ts';
import { renderPage, stubBrowser, textOf } from './web-render.ts';

vi.mock('../web/src/wide.ts', () => ({ useWide: () => false, useVeryWide: () => false }));

const phase = (position: number, status: PhaseStatus, extra: Partial<PlanPhase> = {}): PlanPhase => ({
  id: 30 + position, plan_id: 3, position, title: `Phase title ${position}`, goal: `Goal ${position}`, outline_md: `- Outline ${position}`, done_when: `Done when ${position}`,
  status, dropped_reason: null, notes: [], item_ids: [], items: [], orchestration_id: null, start_when_merged: false, start_note: null, next_up: false, ended: null, handover: null, looked: [], ...extra,
});
const plan = (state: Plan['state'], statuses: PhaseStatus[], extra: Partial<Plan> = {}): Plan => ({
  id: 3, session_id: 7, title: 'Shared sign-in', summary_md: 'Why we do it', project_keys: ['AA', 'BB'], main_repo_id: null, state, version: 4,
  phases: statuses.map((s, i) => phase(i + 1, s)), documents: [], proposal: null, removal: null, changes: [], can_edit: true, start: null, documents_behind: [], ...extra,
});

describe('the one line of a plan', () => {
  it.each<[Plan['state'], PhaseStatus[], string]>([
    ['draft', ['outline', 'outline', 'outline'], 'Draft · 3 phases'],
    ['draft', ['outline'], 'Draft · 1 phase'],
    ['open', ['ready', 'outline', 'outline'], '1 of 3 · ready to start'],
    ['open', ['done', 'running', 'outline'], '2 of 3 · running'],
    ['open', ['dropped', 'ready', 'outline'], '2 of 3 · ready to start'],
    ['open', ['done', 'outline', 'outline'], '1 of 3 done · nothing is ready'],
    ['closed', ['done', 'done'], 'Closed · all 2 done'],
    ['closed', ['done', 'dropped', 'done'], 'Closed · 2 of 3 done, 1 dropped'],
    ['closed', ['dropped'], 'Closed · dropped'],
  ])('%s with %j', (state, statuses, line) => {
    expect(planLine(plan(state, statuses))).toBe(line);
  });
});

describe('the page of a plan', () => {
  let PlanPage: typeof import('../web/src/pages/Plan.tsx').PlanPage;
  let ui: typeof import('../web/src/components/planRecord.tsx');
  beforeEach(async () => {
    vi.resetModules();
    stubBrowser();
    ({ PlanPage } = await import('../web/src/pages/Plan.tsx'));
    ui = await import('../web/src/components/planRecord.tsx');
  });
  afterEach(() => vi.unstubAllGlobals());

  const show = (p: Plan) => {
    const qc = new QueryClient();
    qc.setQueryData(['plan', 3], p);
    return textOf(renderPage(createElement(PlanPage), { qc, path: '/plans/3', route: '/plans/:id' }));
  };
  const note = { id: 1, text: 'Keep the redirect', author: 'agent' as const, done: false, created_at: new Date().toISOString() };

  it('shows every phase with its status, its texts, its notes and its items', () => {
    const p = plan('open', ['done', 'ready', 'outline', 'dropped']);
    p.phases[1].items = [{ key: 'AA-4', title: 'Tokens', status: 'done' }, { key: 'BB-2', title: 'Login', status: 'todo' }];
    p.phases[1].item_ids = [4, 2];
    p.phases[2].notes = [note];
    p.phases[3].dropped_reason = 'No time for it';
    const text = show(p);
    for (const t of ['Why we do it', 'Phase title 1', 'Phase title 4', 'No time for it', 'Keep the redirect', 'Goal 3', 'Outline 3', 'Done when 3', 'AA-4', '1 of 2 items done']) expect(text).toContain(t);
    for (const t of ['Done', 'Ready', 'Outline', 'Dropped']) expect(text).toContain(t);
    expect(text).toContain('Open the chat');
  });

  it('gives nothing to press to somebody who may not', () => {
    const p = plan('open', ['ready', 'outline'], { can_edit: false, removal: { id: 5, phase_id: 32, into_phase_id: 31, reason: 'One step' } });
    const text = show(p);
    for (const t of ['Edit', 'Add a note', 'Drop phase', 'Keep it', 'Add a phase']) expect(text).not.toContain(t);
    expect(text).toContain('Claude proposes to merge phase 2 "Phase title 2" into phase 1 "Phase title 1"');
  });

  it('asks whether a phase may be dropped, with the reason', () => {
    const p = plan('draft', ['outline', 'outline'], { removal: { id: 5, phase_id: 32, into_phase_id: null, reason: 'Nobody uses it' } });
    const text = textOf(renderPage(createElement(ui.RemovalCard, { plan: p })));
    expect(text).toContain('Claude proposes to drop phase 2 "Phase title 2"');
    expect(text).toContain('Nobody uses it');
    expect(text).toMatch(/Drop phase 2.*Keep it/);
    expect(renderPage(createElement(ui.RemovalCard, { plan: { ...p, removal: null } }))).toBe('');
  });
});

it('reads a plan again when it changed, and when one of its items or reviews did', () => {
  const qc = new QueryClient();
  const p = plan('open', ['ready'], { documents: [{ project_key: 'AA', session_id: 50, prs: [] }] });
  p.phases[0].item_ids = [4];
  const fresh = () => {
    qc.setQueryData(['plan', 3], p);
    qc.setQueryData(['plans'], [p]);
  };
  const stale = (key: unknown[]) => !!qc.getQueryState(key)?.isInvalidated;
  fresh();
  // what the plan needs from you is in the inbox, and on the page of its session
  qc.setQueryData(['inbox'], { idle: [] });
  qc.setQueryData(['session', 7], { session: { id: 7 } });
  apply(qc, { t: 'plan', plan_id: 3 });
  expect([stale(['plan', 3]), stale(['plans']), stale(['inbox']), stale(['session', 7])]).toEqual([true, true, true, true]);
  fresh();
  apply(qc, { t: 'item', item: { id: 9, project_id: 1 } as never });
  expect([stale(['plan', 3]), stale(['plans'])]).toEqual([false, false]);
  apply(qc, { t: 'item', item: { id: 4, project_id: 1 } as never });
  expect([stale(['plan', 3]), stale(['plans'])]).toEqual([true, true]);
  fresh();
  apply(qc, { t: 'pr', pr: { id: 1, session_id: 50 } as never });
  expect([stale(['plan', 3]), stale(['plans'])]).toEqual([true, true]);
  // the orchestration of a phase ended: the phase says so
  p.phases[0].orchestration_id = 60;
  fresh();
  apply(qc, { t: 'orchestration', orchestration: { session_id: 61 } as never });
  expect(stale(['plan', 3])).toBe(false);
  apply(qc, { t: 'orchestration', orchestration: { session_id: 60 } as never });
  expect([stale(['plan', 3]), stale(['plans'])]).toEqual([true, true]);
});

describe('Finish on the page of a plan', () => {
  const doc = (repo_id: number, repo: string, main = false) => ({ repo_id, repo, main, folder: 'docs/plans/x', body_md: `Body of ${repo}`, pages: [] });
  const item = (project_key: string, title: string) => ({ project_key, item: { type: 'backlog' as const, title, body_md: '', importance: 2, effort: null, labels: [], modules: [] } });
  const step = (ref: string, state: PlanFinishStep['state'] = 'waiting', error: string | null = null): PlanFinishStep => ({ ref, kind: ref.startsWith('doc') ? 'documents' : 'item', label: ref, state, error, url: null, edits: null });
  const finish = (steps: PlanFinishStep[], extra: Partial<PlanFinish> = {}): PlanFinish => ({
    id: 9, plan_version: 4, phase_id: 31, running: false, again: false, documents: [doc(1, 'acme/app', true), doc(2, 'acme/api'), doc(3, 'acme/web')], items: [item('AA', 'One'), item('AA', 'Two'), item('BB', 'Three')], steps, ...extra,
  });
  const all = ['doc:1', 'doc:2', 'doc:3', 'item:0', 'item:1', 'item:2'];

  it('sums up what it would make', () => {
    const p = plan('draft', ['outline', 'outline'], { proposal: finish(all.map((r) => step(r))) });
    expect(finishLines(p, p.proposal!)).toEqual([
      ['Documents', 'main plan → acme/app · parts → 2 other repos', ''],
      ['Phase 1', 'Phase title 1', '3 items, 2 projects'],
      ['Phase 2', 'Phase title 2', 'outline'],
    ]);
    const less = finish([step('doc:2'), step('item:0')], { items: [item('AA', 'One')] });
    expect(finishLines({ ...p, state: 'open' }, less).slice(0, 2)).toEqual([['Documents', 'part → acme/api', ''], ['Phase 1', 'Phase title 1', '1 new item']]);
    expect(finishLines(p, finish([], { items: [] }))[0]).toEqual(['Documents', 'nothing new', '']);
  });

  it('says what an item is, with the words of its project', () => {
    const at = (effort: number | null) => { const x = item('AA', 'One'); return itemFacts({ ...x, page: 'Sign in', item: { ...x.item, effort, modules: ['api'], labels: ['web'] } }, ['Small', 'Medium']); };
    expect(at(0)).toBe('Effort Small · api, web · Page: Sign in');
    expect(at(1)).toContain('Effort Medium');
    expect(at(null)).toBe('api, web · Page: Sign in');
  });

  const show = async (p: Plan) => {
    vi.resetModules();
    stubBrowser();
    const { PlanPage } = await import('../web/src/pages/Plan.tsx');
    const qc = new QueryClient();
    qc.setQueryData(['plan', 3], p);
    return textOf(renderPage(createElement(PlanPage), { qc, path: '/plans/3', route: '/plans/:id' }));
  };
  afterEach(() => vi.unstubAllGlobals());

  it('says how far it is, on the plan', async () => {
    const steps = all.map((r) => step(r));
    const at = (extra: Partial<Plan>, proposal: PlanFinish | null = finish(steps)) => show(plan('draft', ['outline'], { proposal, ...extra }));
    expect(await at({}, null)).toContain('Finish plan');
    expect(await at({ can_edit: false }, null)).not.toContain('Finish plan');
    expect(await show(plan('draft', []))).not.toContain('Finish plan');
    expect(await show(plan('closed', ['done']))).not.toContain('Finish plan');
    expect(await at({})).toMatch(/Ready to finish.*3 documents, 3 items.*See what it makes/);
    // the plan moved on: the old proposal is of no use
    expect(await at({ version: 5 })).toContain('Finish plan');
    expect(await at({ version: 5 })).not.toContain('Ready to finish');
    expect(await at({}, finish([step('doc:1', 'made'), step('doc:2')], { running: true }))).toMatch(/Making it.*1 of 2/);
    expect(await at({}, finish([step('doc:1', 'made'), step('doc:2', 'failed', 'Worker away')]))).toMatch(/It stopped.*Worker away.*1 of 2 made/);
    // stopped, and the plan changed since: say both
    expect(await at({ version: 5 }, finish([step('doc:1', 'made'), step('doc:2', 'failed', 'Worker away')]))).toMatch(/The plan changed.*Finish plan/);
    // Dispatch's own: Claude has no part in it, also on a plan that is closed
    const own = finish([step('doc:1', 'failed', 'Worker away')], { again: true, items: [] });
    expect(await at({ state: 'closed' }, own)).toMatch(/Writing the documents stopped halfway.*Worker away.*See why, and go on/);
    expect(await at({ state: 'closed', version: 5, documents_behind: ['acme/app'] }, own)).toMatch(/Writing the documents stopped halfway.*The plan changed.*Update the documents.*Put it away/);
    // the plan is again as the documents say it: nothing to update, and still a way out
    expect(await at({ state: 'closed', version: 5 }, own)).toMatch(/The plan changed.*Put it away/);
    // stopped on a change by hand (DISP-328): the way on is a choice, in the sheet
    const edited = { ...step('doc:1', 'failed', 'README.md in app was changed by hand'), edits: [{ path: 'README.md', blob: 'b1', diff: '@@ -1 +1,2 @@\n one\n+mine' }] };
    expect(await at({ state: 'closed' }, { ...own, steps: [edited] })).toMatch(/changed by hand.*See why, and go on/);
    // cut off before its first step was through
    expect(await at({ state: 'closed' }, { ...own, steps: [step('doc:1')] })).toContain('Writing the documents stopped halfway');
  });

  it('has a way on from a proposal of Claude\'s that the plan went past, also on a closed plan', async () => {
    const behind = { version: 5, documents_behind: ['acme/app'] };
    const documents = [{ project_key: 'AA', session_id: 40, prs: [] }];
    const old = finish(all.map((r) => step(r)));
    const half = finish([step('doc:1', 'made'), step('doc:2', 'failed', 'Worker away')]);
    const update = 'Update the documents';
    const open = await show(plan('open', ['ready'], { ...behind, documents, proposal: old }));
    expect(open).toMatch(/Finish plan.*Update the documents/);
    expect(await show(plan('open', ['ready'], { version: 5, documents, proposal: old }))).not.toContain(update);
    expect(await show(plan('open', ['ready'], { ...behind, documents, proposal: half }))).toMatch(/It stopped halfway.*Finish plan.*Update the documents.*Put it away/);
    const closed = await show(plan('closed', ['done'], { ...behind, documents, proposal: old }));
    expect(closed).not.toContain('Finish plan');
    expect(closed.split(update)).toHaveLength(2);
    const stopped = await show(plan('closed', ['done'], { ...behind, documents, proposal: half }));
    expect(stopped).toMatch(/It stopped halfway.*Update the documents.*Put it away/);
    expect(stopped).not.toContain('Claude proposes the rest again');
    expect(stopped.split(update)).toHaveLength(2);
    // what becomes of the proposal stands beside each of them, and beside none that replaces nothing
    const says = "The update puts Claude's proposal away: what that had not made yet is not made.";
    for (const text of [open, closed, stopped]) expect(text.split(says)).toHaveLength(2);
    expect(await show(plan('closed', ['done'], { ...behind, documents }))).not.toContain(says);
    expect(await show(plan('closed', ['done'], { ...behind, documents, proposal: { ...half, again: true } }))).not.toContain(says);
    for (const proposal of [old, half]) expect(await show(plan('closed', ['done'], { ...behind, documents, proposal, can_edit: false }))).not.toMatch(/Update the documents|Put it away/);
  });

  it('says with what cost limit the phase would start', () => {
    const p = plan('open', ['ready', 'outline']);
    expect(startLimit(p)).toBe('It starts without a cost limit. To set one, press Create, and start the phase from the plan.');
    expect(startLimit({ ...p, start: { phase_id: 31, goal: 'G', documents_behind: [], input: null, cost_limit_usd: 12 } })).toBe('It starts with the cost limit you set before: $12.00.');
  });

  it('shows where the documents are', async () => {
    const documents = [{ project_key: 'AA', session_id: 40, prs: [{ id: 5, repo: 'acme/app', state: 'open' as const, blocked: null }, { id: 6, repo: 'acme/web', state: 'merged' as const, blocked: null, note: 'This repo ignores docs/x; the documents are added anyway.' }] }];
    expect(await show(plan('open', ['ready'], { documents }))).toMatch(/acme\/web.*This repo ignores docs\/x/);
    expect(await show(plan('open', ['ready'], { documents }))).toMatch(/Documents.*acme\/app.*to review.*acme\/web.*merged/);
  });
});

describe('a phase at work, on the page of a plan', () => {
  afterEach(() => vi.unstubAllGlobals());
  const show = async (p: Plan) => {
    vi.resetModules();
    stubBrowser();
    const { PlanPage } = await import('../web/src/pages/Plan.tsx');
    const qc = new QueryClient();
    qc.setQueryData(['plan', 3], p);
    return renderPage(createElement(PlanPage), { qc, path: '/plans/3', route: '/plans/:id' });
  };
  const first = (status: PhaseStatus, extra: Partial<PlanPhase> = {}, more: Partial<Plan> = {}) => {
    const p = plan('open', [status, 'outline'], { start: status === 'ready' ? { phase_id: 31, goal: 'G', documents_behind: [], input: null, cost_limit_usd: null } : null, ...more });
    Object.assign(p.phases[0], extra);
    return show(p);
  };
  const documents = [{ project_key: 'AA', session_id: 40, prs: [{ id: 5, repo: 'acme/app', state: 'open' as const, blocked: null }, { id: 6, repo: 'acme/web', state: 'merged' as const, blocked: null }] }];

  it('offers to start the phase that is ready, and no other', async () => {
    const text = textOf(await first('ready'));
    expect(text).toContain('Start phase 1');
    expect(text).not.toContain('Start phase 2');
    // the owner may say so at any time, also with items left
    expect(textOf(await first('ready', { item_ids: [4], items: [{ key: 'AA-4', title: 'Tokens', status: 'todo' }] }))).toContain('Mark phase done');
    for (const p of [{ can_edit: false }, { state: 'draft' as const }]) expect(textOf(await first('ready', {}, p))).not.toContain('Start phase 1');
  });

  it('says that the documents come first, with their links', async () => {
    const html = await first('ready', {}, { documents });
    expect(textOf(html)).toMatch(/Merge the plan's documents first: acme\/app/);
    expect(textOf(html)).not.toContain('Start phase 1');
    const waits = textOf(await first('ready', { start_when_merged: true }, { documents }));
    expect(waits).toMatch(/It starts by itself once this is merged: acme\/app.*Do not start by itself/);
  });

  it('says why it did not start by itself, and offers the start', async () => {
    const text = textOf(await first('ready', { start_note: 'Phase 1 did not start by itself. Why.' }));
    expect(text).toContain('Phase 1 did not start by itself. Why.');
    expect(text).toContain('Start phase 1');
  });

  it('leads to its orchestration, and offers Mark phase done when that ended', async () => {
    const at = await first('running', { orchestration_id: 60 });
    expect(at).toContain('href="/s/60"');
    expect(textOf(at)).not.toContain('Mark phase done');
    const text = 'Its orchestration ended, but the goal is not fully met: step 2 failed.';
    const ended = { orchestration_id: 60, ended: { met: false, text, choose: true } };
    const choose = textOf(await first('running', { ...ended, handover: { built: 'The service', differs: '', next: '', left: 'The second app' } }));
    expect(choose).toMatch(/not fully met: step 2 failed.*The second app.*Go on with it.*Move the rest to a later phase.*Call it done/);
    expect(choose).not.toContain('Mark phase done');
    const met = { orchestration_id: 60, ended: { met: true, text: 'Its orchestration reached the goal.', choose: false } };
    expect(textOf(await first('running', met))).toMatch(/reached the goal.*Mark phase done/);
    for (const x of [met, ended]) expect(textOf(await first('running', x, { can_edit: false }))).not.toMatch(/Mark phase done|Call it done|Go on with it/);
  });

  it('shows what a phase that is done left, and what it said of the later ones', async () => {
    const p = plan('open', ['done', 'ready', 'outline', 'outline']);
    Object.assign(p.phases[0], {
      handover: { built: 'The service', differs: 'No tables', next: 'Use the token', left: 'The second app' },
      looked: [{ phase_id: 32, why: 'Still right', state: 'kept' }, { phase_id: 33, why: 'No tables', state: 'open' }, { phase_id: 34, why: 'Later', state: 'accepted' }],
    });
    p.phases[1].looked = [{ phase_id: 34, why: 'Not needed', state: 'lapsed' }, { phase_id: 33, why: 'Fine', state: 'declined' }];
    expect(textOf(await show(p))).toMatch(/What was built.*The service.*What differs from the plan.*No tables.*What the next phase must know.*Use the token.*Left undone.*The second app.*Looked at the later phases:.*Phase 2 stays: Still right.*Phase 3 should change, and waits for you: No tables.*Phase 4 was changed: Later/);
    expect(textOf(await show(p))).toMatch(/Phase 4 should have changed, but it was dropped, merged or done before you answered: Not needed.*Phase 3 stays, you kept it as it was: Fine/);
  });

  it('starts nothing while a change to it waits, and leads to it', async () => {
    const changes = [change({ phase_id: 31 })];
    const text = textOf(await first('ready', {}, { changes }));
    expect(text).toContain('A change waits for you');
    expect(text).toContain("Answer Claude's change to phase 1 first");
    expect(text).not.toContain('Start phase 1');
    // one to another phase holds nothing back
    expect(textOf(await first('ready', {}, { changes: [change({ phase_id: 32 })] }))).toContain('Start phase 1');
  });

  it('a closed plan whose documents are behind offers to write them once more', async () => {
    const closed = (extra: Partial<Plan> = {}) => show(plan('closed', ['done', 'done'], { documents, documents_behind: ['acme/app'], ...extra }));
    expect(textOf(await closed())).toMatch(/Documents.*The documents in acme\/app do not say yet how the plan ended.*Update the documents/);
    expect(textOf(await closed({ documents_behind: [] }))).not.toContain('Update the documents');
    expect(textOf(await closed({ can_edit: false }))).not.toContain('Update the documents');
  });
});

const change = (extra: Partial<PhaseChange> = {}): PhaseChange => ({ id: 70, phase_id: 32, from_phase_id: 31, why: 'The tables are gone', title: null, goal: 'New goal', outline_md: null, done_when: 'New end', close_notes: [], moved: [], ...extra });

describe('a change that Claude proposes to a later phase', () => {
  afterEach(() => vi.unstubAllGlobals());
  const card = async (extra: Partial<PhaseChange> = {}, more: Partial<Plan> = {}) => {
    vi.resetModules();
    stubBrowser();
    const { ChangeCards } = await import('../web/src/components/planChange.tsx');
    const p = plan('open', ['running', 'outline'], { changes: [change(extra)], ...more });
    p.phases[1].notes = [{ id: 8, text: 'Keep the redirect', author: 'owner', done: false, created_at: '' }];
    return renderPage(createElement(ChangeCards, { plan: p }));
  };

  it('has the new text of each part, with what it says now behind it, and the two answers', async () => {
    const text = textOf(await card({ close_notes: [8] }));
    expect(text).toMatch(/Claude proposes to change phase 2 "Phase title 2".*The tables are gone.*Goal.*New goal.*What it says now.*Goal 2.*Done when.*New end.*What it says now.*Done when 2.*It closes this note.*Keep the redirect.*Change phase 2.*Keep it as it is/);
    expect(text).not.toContain('Outline');
    expect(text).not.toContain('changed after');
  });

  it('says which part changed since, by you or by the planning', async () => {
    expect(textOf(await card({ moved: ['goal'] }))).toMatch(/Goal.*This changed after Claude proposed it\..*Done when/);
  });

  it('gives nothing to press to somebody who may not', async () => {
    const text = textOf(await card({}, { can_edit: false }));
    expect(text).toContain('New goal');
    expect(text).not.toMatch(/Keep it as it is|Change phase 2/);
  });
});

it('Needs you has the next phase of a plan, with the way to it and Later', async () => {
  vi.resetModules();
  stubBrowser();
  const { Inbox } = await import('../web/src/pages/Inbox.tsx');
  const qc = new QueryClient();
  const phases = [
    { kind: 'next', plan_id: 3, phase_id: 32, plan_title: 'Shared sign-in', position: 2, title: 'Move both apps', note: null, changes: 2, project_keys: ['AA', 'BB'] },
    { kind: 'choose', plan_id: 4, phase_id: 41, plan_title: 'Other plan', position: 1, title: 'One', note: null, changes: 0, project_keys: ['AA'] },
  ];
  qc.setQueryData(['inbox'], { inputs: [], idle: [], failed: [], prs: [], sessions: [], cleanup: null, phases });
  const html = renderPage(createElement(Inbox), { qc });
  expect(textOf(html)).toMatch(/Shared sign-in.*Phase 2 is ready: Move both apps\. Claude proposes 2 changes\..*Open the plan.*Later.*Other plan.*Phase 1 ended, but its goal is not fully met: choose what happens.*Open the plan/);
  // a choice cannot be put off
  expect(textOf(html).match(/Later/g)).toHaveLength(1);
  expect(textOf(html)).not.toContain('Nothing needs you');
  expect(html).toContain('href="/plans/3"');
  vi.unstubAllGlobals();
});
