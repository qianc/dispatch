// DISP-317: how a plan and its phases show: the one line in lists, the plan's page, and what a live event refreshes.
import { createElement } from 'react';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PhaseStatus, Plan, PlanPhase } from '../src/shared/types.ts';
import { apply } from '../web/src/live.ts';
import { planLine } from '../web/src/planRecord.ts';
import { renderPage, stubBrowser, textOf } from './web-render.ts';

vi.mock('../web/src/wide.ts', () => ({ useWide: () => false, useVeryWide: () => false }));

const phase = (position: number, status: PhaseStatus, extra: Partial<PlanPhase> = {}): PlanPhase => ({
  id: 30 + position, plan_id: 3, position, title: `Phase title ${position}`, goal: `Goal ${position}`, outline_md: `- Outline ${position}`, done_when: `Done when ${position}`,
  status, dropped_reason: null, notes: [], item_ids: [], items: [], orchestration_id: null, start_when_merged: false, ...extra,
});
const plan = (state: Plan['state'], statuses: PhaseStatus[], extra: Partial<Plan> = {}): Plan => ({
  id: 3, session_id: 7, title: 'Shared sign-in', summary_md: 'Why we do it', project_keys: ['AA', 'BB'], main_repo_id: null, state, version: 4,
  phases: statuses.map((s, i) => phase(i + 1, s)), documents: [], removal: null, can_edit: true, ...extra,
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
  apply(qc, { t: 'plan', plan_id: 3 });
  expect([stale(['plan', 3]), stale(['plans'])]).toEqual([true, true]);
  fresh();
  apply(qc, { t: 'item', item: { id: 9, project_id: 1 } as never });
  expect([stale(['plan', 3]), stale(['plans'])]).toEqual([false, false]);
  apply(qc, { t: 'item', item: { id: 4, project_id: 1 } as never });
  expect([stale(['plan', 3]), stale(['plans'])]).toEqual([true, true]);
  fresh();
  apply(qc, { t: 'pr', pr: { id: 1, session_id: 50 } as never });
  expect([stale(['plan', 3]), stale(['plans'])]).toEqual([true, true]);
});
