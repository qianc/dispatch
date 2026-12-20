import { QueryClient } from '@tanstack/react-query';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RUN_OPTIONS, type Project, type Session, type SessionEvent } from '../src/shared/types.ts';
import { renderPage, stubBrowser, textOf } from './web-render.ts';

vi.mock('../web/src/wide.ts', () => ({ useWide: () => true, useVeryWide: () => true }));

// DISP-294: what a run handled by itself shows with its own icon; DISP-295: a report card to tick findings in.
let SessionRow: typeof import('../web/src/components/items.tsx').SessionRow;
let Transcript: typeof import('../web/src/components/transcript.tsx').Transcript;
let ScheduleForm: typeof import('../web/src/components/schedules.tsx').ScheduleForm;
beforeEach(async () => {
  vi.resetModules();
  stubBrowser();
  ({ SessionRow } = await import('../web/src/components/items.tsx'));
  ({ Transcript } = await import('../web/src/components/transcript.tsx'));
  ({ ScheduleForm } = await import('../web/src/components/schedules.tsx'));
});
afterEach(() => vi.unstubAllGlobals());

const session = (over: Partial<Session> = {}): Session => ({
  id: 7, project_id: 1, project_key: 'P', kind: 'planner', title: 'GitHub review: Daily', status: 'completed', force_plan: false, branch: null, sdk_session_id: null, run_model: null,
  initial_prompt: '', source_id: null, waiting_reason: null, last_text: 'Merged 2 PRs', usage: null, options: DEFAULT_RUN_OPTIONS, claude_account: null, worker_id: 1,
  paused: false, pending_prompt: null, moved_from: null, item_ids: [], release: null, schedule_id: 3, login_needed: null, limit_wait: null, unclean: null, started_by: null, github_login: null,
  closed_at: null, closed_reason: null, retry_of: null, about_session: null, github_check: false, orchestrator_id: null,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', ended_at: null, ...over,
});

describe('runs in the UI', () => {
  it('a session a run handled shows the robot icon instead of the schedule clock', () => {
    expect(renderPage(createElement(SessionRow, { s: session({ auto_handled: true }) }))).toContain('aria-label="Handled by a run"');
    expect(renderPage(createElement(SessionRow, { s: session() }))).not.toContain('Handled by a run');
  });

  it("a report shows each finding with its severity and action, ticked, with both ways to act on it", () => {
    const project = { id: 1, key: 'P', name: 'P', importance_scale: ['Low', 'Medium', 'High', 'Critical'], effort_scale: ['S', 'M'] } as unknown as Project;
    const item = { type: 'bug' as const, title: 'SQL injection', body_md: 'x', importance: 3, effort: null, labels: [], modules: [] };
    const events: SessionEvent[] = [{
      id: 1, session_id: 7, seq: 1, created_at: '2026-01-01T00:00:00Z',
      body: { kind: 'proposal', proposal: { type: 'items', source_id: null, items: [item], report: { title: 'Security audit', summary_md: 'One finding.', findings: [{ repo: 'me/app', severity: 'high', evidence_md: 'src/db.ts:9', action_md: 'Bind the parameter' }] } } },
    }];
    const text = textOf(renderPage(createElement(Transcript, { session: session(), events, inputs: [], project })));
    expect(text).toMatch(/Report · Security audit.*One finding\..*SQL injection.*me\/app.*high.*Bind the parameter.*Evidence.*src\/db\.ts:9/);
    expect(text).toContain('Create 1 items');
    expect(text).toContain('Start a batch (1)');
  });

  it('a prompt schedule (DISP-307) shows its prompt, its projects (this one and its neighbours) and how it finishes, not repos or a scope', () => {
    const qc = new QueryClient();
    const aa = { id: 1, key: 'AA', name: 'Alpha', neighbours: ['BB'], repos: [] };
    const bb = { id: 2, key: 'BB', name: 'Beta', neighbours: [], repos: [] };
    const cc = { id: 3, key: 'CC', name: 'Gamma', neighbours: [], repos: [] };
    qc.setQueryData(['projects'], [aa, bb, cc]);
    qc.setQueryData(['me'], { user: 'local', is_owner: true, time_zone: 'UTC' });
    qc.setQueryData(['run-kinds'], [{ id: 'prompt', title: 'Prompt', brief: 'x' }]);
    const schedule = {
      id: 4, project_id: 1, project_key: 'AA', name: 'Docs', at_time: '03:00', days: [1], scope_md: '', max_batches: 1, options: { ...DEFAULT_RUN_OPTIONS, auto_merge: 'github' }, enabled: true,
      paused_by_disable: false, last_slot: null, last_session_id: null, last_error: null, owner: 'local', run_kind: 'prompt', repo_ids: null, prompt_md: 'Update the docs.', project_ids: [1, 2],
      project_keys: ['AA', 'BB'], finish: 'deploy', time_zone: 'UTC', next_run: null, last_session: null, last_runs: [], created_at: '', updated_at: '',
    };
    const html = renderPage(createElement(ScheduleForm, { project: aa as never, schedule: schedule as never, onDone: () => {} }), { qc });
    const text = textOf(html);
    expect(html).toContain('aria-label="Prompt"');
    expect(text).toContain('Update the docs.');
    expect(html).toContain('aria-label="Project AA"');
    expect(html).toContain('aria-label="Project BB"');
    expect(html).not.toContain('aria-label="Project CC"');
    expect(text).toMatch(/Merged by itself when the checks pass \(on GitHub.*then the repo's deploy command runs/);
    expect(html).not.toContain('aria-label="Scope"');
    expect(html).not.toContain('aria-label="Most batches per run"');
  });
});
