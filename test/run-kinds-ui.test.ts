import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RUN_OPTIONS, type Project, type Session, type SessionEvent } from '../src/shared/types.ts';
import { renderPage, stubBrowser, textOf } from './web-render.ts';

vi.mock('../web/src/wide.ts', () => ({ useWide: () => true, useVeryWide: () => true }));

// DISP-294: what a run handled by itself shows with its own icon; DISP-295: a report card to tick findings in.
let SessionRow: typeof import('../web/src/components/items.tsx').SessionRow;
let Transcript: typeof import('../web/src/components/transcript.tsx').Transcript;
beforeEach(async () => {
  vi.resetModules();
  stubBrowser();
  ({ SessionRow } = await import('../web/src/components/items.tsx'));
  ({ Transcript } = await import('../web/src/components/transcript.tsx'));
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
});
