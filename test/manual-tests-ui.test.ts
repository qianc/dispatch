// DISP-314: noting manual tests on a session's page, and moving it to Finalize.
import { createElement } from 'react';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RUN_OPTIONS, type FinalizeGroup, type ManualTest, type Session } from '../src/shared/types.ts';
import { attentionOf } from '../src/shared/attention.ts';
import type { SessionDetail, SessionManualTests } from '../web/src/api.ts';
import { renderPage, stubBrowser, textOf } from './web-render.ts';

vi.mock('../web/src/wide.ts', () => ({ useWide: () => true, useVeryWide: () => true }));

let SessionView: typeof import('../web/src/pages/Session.tsx').SessionView;
let SessionTests: typeof import('../web/src/components/manualTests.tsx').SessionTests;
let openTestCount: typeof import('../web/src/components/manualTests.tsx').openTestCount;
let Finalize: typeof import('../web/src/pages/Finalize.tsx').Finalize;
let Inbox: typeof import('../web/src/pages/Inbox.tsx').Inbox;
let Layout: typeof import('../web/src/components/Layout.tsx').Layout;
let NextSteps: typeof import('../web/src/components/nextSteps.tsx').NextSteps;
beforeEach(async () => {
  vi.resetModules();
  stubBrowser();
  ({ SessionView } = await import('../web/src/pages/Session.tsx'));
  ({ SessionTests, openTestCount } = await import('../web/src/components/manualTests.tsx'));
  ({ Finalize } = await import('../web/src/pages/Finalize.tsx'));
  ({ Inbox } = await import('../web/src/pages/Inbox.tsx'));
  ({ Layout } = await import('../web/src/components/Layout.tsx'));
  ({ NextSteps } = await import('../web/src/components/nextSteps.tsx'));
});
afterEach(() => vi.unstubAllGlobals());

const session = (over: Partial<Session> = {}): Session => ({
  id: 7, project_id: 1, project_key: 'P', kind: 'work', title: 'Import flow', status: 'idle', force_plan: false, branch: null, sdk_session_id: null, run_model: null,
  initial_prompt: 'Import', source_id: null, waiting_reason: null, last_text: null, usage: null, options: DEFAULT_RUN_OPTIONS, claude_account: null, worker_id: 1,
  paused: false, pending_prompt: null, moved_from: null, item_ids: [], release: null, schedule_id: null, login_needed: null, limit_wait: null, unclean: null, started_by: null, github_login: null,
  closed_at: null, closed_reason: null, retry_of: null, about_session: null, github_check: false, orchestrator_id: null,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', ended_at: null, ...over,
});
const test = (over: Partial<ManualTest> = {}): ManualTest => ({ id: 1, session_id: 7, event_id: 3, quote: 'Upload a CSV', note: 'also on the iPad', state: 'open', item: null, created_at: '2026-01-01T00:00:00Z', closed_at: null, ...over });
const seeded = (tests: ManualTest[], can_move = true) => {
  const qc = new QueryClient();
  qc.setQueryData(['session-tests', 7], { tests, can_move, project_keys: ['P'] } satisfies SessionManualTests);
  return qc;
};

describe('the tests of a session', () => {
  it('lists each with its quote and note, and offers to add one', () => {
    const text = textOf(renderPage(createElement(SessionTests, { session: session() }), { qc: seeded([test(), test({ id: 2, quote: '', note: 'Sign out' })]) }));
    expect(text).toContain('Upload a CSV');
    expect(text).toContain('also on the iPad');
    expect(text).toContain('Sign out');
    expect(text).toContain('Add a test');
  });

  it('with none it is only the button', () => {
    expect(textOf(renderPage(createElement(SessionTests, { session: session() }), { qc: seeded([]) }))).toBe('Add a test');
  });
});

describe('Move to Finalize', () => {
  const steps = (props: { openTests?: number; canMove?: boolean }) =>
    textOf(renderPage(createElement(NextSteps, { sessionId: 7, attention: { kind: 'merged', text: '' }, ...props })));

  it('stands beside Mark as complete when the session may move and has an open test', () => {
    expect(steps({ canMove: true, openTests: 2 })).toMatch(/Mark as complete Move to Finalize/);
    for (const p of [{ canMove: true, openTests: 0 }, { canMove: false, openTests: 2 }, {}]) expect(steps(p)).not.toContain('Move to Finalize');
  });
});

describe('on the session page', () => {
  const page = (s: Session, tests = [test()], drive = true) => {
    const qc = seeded(tests);
    qc.setQueryData(['session', s.id], {
      session: s, events: [{ id: 42, session_id: s.id, seq: 1, body: { kind: 'assistant', text: 'Done.' }, created_at: '2026-01-01T00:00:00Z' }], inputs: [], items: [], prs: [],
      attention: attentionOf(s, []), repos: [], source: null, project: null, failure: null, access: { drive, stop: drive },
    } satisfies SessionDetail);
    return renderPage(createElement(SessionView), { qc, path: `/s/${s.id}`, route: '/s/:id' });
  };

  it("shows the tests and Move to Finalize, and marks Claude's messages for quoting", () => {
    const html = page(session());
    expect(textOf(html)).toMatch(/Upload a CSV.*Move to Finalize/);
    // only its text: the time under it is never quoted
    expect(html).toMatch(/data-event-id="42"(?:(?!<time).)*Done\.(?:(?!<time).)*<\/div><\/div><time/);
    expect(textOf(page(session(), [test({ state: 'passed' })]))).not.toContain('Move to Finalize');
  });

  it('shows them on an ended session and an orchestrator too, but not in other chats or to other people', () => {
    expect(textOf(page(session({ status: 'completed' })))).toContain('Upload a CSV');
    expect(textOf(page(session({ kind: 'orchestrator', project_id: null, project_key: null })))).toContain('Upload a CSV');
    for (const kind of ['planner', 'release', 'discuss'] as const) expect(textOf(page(session({ kind })))).not.toContain('Add a test');
    const other = textOf(page(session(), [test()], false));
    expect(other).not.toContain('Upload a CSV');
    expect(other).not.toContain('Add a test');
  });
});

const group = (tests: ManualTest[], over: Partial<FinalizeGroup['session']> = {}): FinalizeGroup => ({
  session: { id: 7, title: 'Import flow', kind: 'work', project_key: 'P', status: 'completed', ended_at: new Date(Date.now() - 2 * 86400_000 - 1000).toISOString(), ...over }, project_keys: ['P'], tests,
});
const listed = (groups: FinalizeGroup[]) => {
  const qc = new QueryClient();
  qc.setQueryData(['manual-tests'], groups);
  return qc;
};

describe('what each test offers, on both pages', () => {
  const row = (t: ManualTest) => renderPage(createElement(SessionTests, { session: session() }), { qc: seeded([t]) });

  it('an open one: tick it, say it failed, edit or delete it', () => {
    const html = row(test());
    // the text ticks it too: a 20 px box is too small for a thumb
    expect(html).toMatch(/<label class="[^"]*min-h-11[^"]*"><input type="checkbox"(?:(?!<\/label>).)*Upload a CSV(?:(?!<\/label>).)*also on the iPad.*<\/label>/);
    expect(html).not.toContain('checked=""');
    expect(textOf(html)).toMatch(/It failed Edit Delete/);
  });

  it('a ticked one can be unticked, but not fail', () => {
    const html = row(test({ state: 'passed' }));
    expect(html).toContain('checked=""');
    expect(textOf(html)).not.toContain('It failed');
    expect(textOf(html)).toMatch(/Edit Delete/);
  });

  it('a failed one links to its bug, and only goes', () => {
    const html = row(test({ state: 'failed', item: { id: 9, key: 'P-9' } }));
    expect(html).toContain('href="/items/9"');
    expect(textOf(html)).toContain('Failed: P-9');
    expect(textOf(html)).not.toMatch(/It failed|Edit/);
    expect(html).not.toContain('type="checkbox"');
  });

  it('a failed one whose bug was deleted can be tested again', () => {
    const html = row(test({ state: 'failed' }));
    expect(textOf(html)).toMatch(/Failed\. Its bug was deleted\. Test again Edit Delete/);
    expect(html).not.toContain('type="checkbox"');
  });
});

describe('the Finalize page', () => {
  it('lists the open tests per session, and folds the done ones', () => {
    const html = renderPage(createElement(Finalize), { qc: listed([group([test(), test({ id: 2, quote: '', note: 'Sign out', state: 'passed' })])]) });
    expect(html).toMatch(/<h1[^>]*>Finalize<\/h1>/);
    expect(html).toMatch(/<a[^>]*href="\/s\/7"[^>]*>.*?Import flow/);
    expect(textOf(html)).toContain('completed 2d ago');
    expect(html).toMatch(/<input type="checkbox"[^>]*>.*Upload a CSV/);
    expect(html).toMatch(/<details[^>]*><summary[^>]*>Done \(1\)<\/summary>.*Sign out.*<\/details>/);
    expect(html).not.toMatch(/<details[^>]*open/);
  });

  it('says how a session ended that was not completed', () => {
    expect(textOf(renderPage(createElement(Finalize), { qc: listed([group([test()], { status: 'stopped' })]) }))).toContain('stopped 2d ago');
  });

  it('says so when there is nothing to do', () => {
    const html = renderPage(createElement(Finalize), { qc: listed([]) });
    expect(textOf(html)).toContain('All caught up');
    expect(textOf(html)).toContain('they wait here so you can tick them off later'); // what the list is for (DISP-320)
    expect(html).toContain('href="/activity"');
  });

  it('counts the open tests only', () => {
    expect(openTestCount([group([test(), test({ id: 2, state: 'passed' })]), group([test({ id: 3 }), test({ id: 4, state: 'failed' })])])).toBe(2);
    expect(openTestCount(undefined)).toBe(0);
  });
});

describe('the way to the Finalize page', () => {
  const entry = (el: Parameters<typeof renderPage>[0], tests: ManualTest[]) => {
    const qc = listed(tests.length ? [group(tests)] : []);
    qc.setQueryData(['inbox'], { inputs: [], sessions: [], idle: [], failed: [], prs: [], cleanup: null });
    const html = renderPage(el, { qc });
    return { link: /<a[^>]*href="\/finalize"[^>]*>.*?<\/a>/.exec(html)?.[0] ?? '', text: textOf(html) };
  };

  it('the menu and the Inbox link to it with a quiet count, which is no "needs you"', () => {
    for (const el of [() => createElement(Layout), () => createElement(Inbox)]) {
      const { link, text } = entry(el(), [test(), test({ id: 2 }), test({ id: 3, state: 'passed' })]);
      expect(textOf(link)).toBe('Finalize 2');
      expect(link).toMatch(/text-faint[^>]*>2</);
      expect(text).not.toMatch(/2 waiting/);
      expect(textOf(entry(el(), []).link)).toBe('Finalize');
    }
    expect(entry(createElement(Inbox), [test()]).text).toContain('Nothing needs you right now.');
  });
});

describe('live updates of manual tests', () => {
  it('read the lists again when a test, its session or a pull request of it changed', async () => {
    const { apply } = await import('../web/src/live.ts');
    const stale = (e: unknown) => {
      const qc = seeded([]);
      qc.setQueryData(['manual-tests'], []);
      qc.setQueryData(['inbox'], { idle: [] });
      apply(qc, e as never);
      return [['manual-tests'], ['session-tests', 7], ['inbox']].map((k) => qc.getQueryState(k)!.isInvalidated);
    };
    expect(stale({ t: 'manual_tests', session_id: 7 })).toEqual([true, true, true]);
    expect(stale({ t: 'manual_tests', session_id: 8 })).toEqual([true, false, true]);
    expect(stale({ t: 'session', session: session({ status: 'completed' }) })).toEqual([true, true, true]);
    // whether it may move depends on its pull requests, and on an orchestrator's phase
    expect(stale({ t: 'pr', pr: { id: 1, session_id: 7, state: 'merged' } })).toEqual([false, true, true]);
    expect(stale({ t: 'orchestration', orchestration: { session_id: 7 } })).toEqual([false, true, true]);
  });
});
