// DISP-317: the screens of a planning session: its start form, its pages, and what the viewer takes from a page.
import { createElement } from 'react';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RUN_OPTIONS, type PageComment, type PlanPage, type Session } from '../src/shared/types.ts';
import type { SessionDetail, SessionPages } from '../web/src/api.ts';
import { apply } from '../web/src/live.ts';
import { pinsOf, readPick, readSaid } from '../web/src/pageFrame.ts';
import { renderPage, stubBrowser, textOf } from './web-render.ts';

const layout = { wide: false };
vi.mock('../web/src/wide.ts', () => ({ useWide: () => layout.wide, useVeryWide: () => layout.wide }));

let ui: typeof import('../web/src/components/planSession.tsx');
let PageViewer: typeof import('../web/src/pages/PageViewer.tsx').PageViewer;
let SessionView: typeof import('../web/src/pages/Session.tsx').SessionView;
let FailedActions: typeof import('../web/src/components/failedActions.tsx').FailedActions;
let Activity: typeof import('../web/src/pages/Activity.tsx').Activity;
beforeEach(async () => {
  layout.wide = false;
  vi.resetModules();
  stubBrowser();
  ui = await import('../web/src/components/planSession.tsx');
  ({ PageViewer } = await import('../web/src/pages/PageViewer.tsx'));
  ({ SessionView } = await import('../web/src/pages/Session.tsx'));
  ({ FailedActions } = await import('../web/src/components/failedActions.tsx'));
  ({ Activity } = await import('../web/src/pages/Activity.tsx'));
});
afterEach(() => vi.unstubAllGlobals());

const PIN = { selector: '#go', text: 'button "Continue"', view: 'login', x: 0.5, y: 0.25, width: 390 };
const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const pages: PlanPage[] = [
  { id: 1, session_id: 7, name: 'Sign in', kind: 'html', versions: [
    { id: 12, page_id: 1, version: 2, note: 'Blue button', size: 10, created_at: at(5) },
    { id: 11, page_id: 1, version: 1, note: '', size: 10, created_at: at(180) },
  ] },
  { id: 2, session_id: 7, name: 'Data flow', kind: 'image', versions: [{ id: 21, page_id: 2, version: 1, note: '', size: 10, created_at: at(60) }] },
];
const comment = (over: Partial<PageComment> = {}): PageComment => ({ id: 1, version_id: 12, pin: PIN, text: 'Make this blue', state: 'draft', reply: null, handled_version_id: null, created_at: at(1), ...over });
const session = (over: Partial<Session> = {}): Session => ({
  id: 7, project_id: null, project_key: null, kind: 'plan', title: 'Shared sign-in', status: 'idle', force_plan: false, branch: null, sdk_session_id: null, run_model: null,
  initial_prompt: 'Shared sign-in', source_id: null, waiting_reason: null, last_text: null, usage: null, options: DEFAULT_RUN_OPTIONS, claude_account: null, worker_id: 1,
  paused: false, pending_prompt: null, moved_from: null, item_ids: [], release: null, schedule_id: null, login_needed: null, limit_wait: null, unclean: null, started_by: 'local', github_login: null,
  closed_at: null, closed_reason: null, retry_of: null, about_session: null, github_check: false, orchestrator_id: null,
  created_at: at(200), updated_at: at(1), ended_at: null, ...over,
});
function seeded(comments: PageComment[] = [], drive = true) {
  const qc = new QueryClient();
  qc.setQueryData(['plan-pages', 7], { pages, comments } satisfies SessionPages);
  qc.setQueryData(['session', 7], {
    session: session(), events: [], inputs: [], items: [], prs: [], attention: { kind: 'turn', text: 'Claude finished its turn and waits for your reply.' }, repos: [], source: null, project: null,
    access: { drive, stop: drive }, plan: { id: 3, project_keys: ['AA', 'BB'] },
  } satisfies SessionDetail);
  return qc;
}
const sessionPage = (over: Partial<Session> = {}) => {
  const qc = seeded();
  qc.setQueryData(['session', 7], { ...qc.getQueryData<SessionDetail>(['session', 7])!, session: session(over) });
  return renderPage(createElement(SessionView), { qc, path: '/s/7', route: '/s/:id' });
};
const viewer = (path: string, comments: PageComment[] = [], drive = true) => renderPage(createElement(PageViewer), { qc: seeded(comments, drive), path, route: '/s/:id/pages/:pageId' });

describe('what a page says', () => {
  const frame = {} as Window;
  const event = (data: unknown, source: unknown = frame) => ({ data, source }) as MessageEvent;

  it('is taken from the frame only, and only in the right shape', () => {
    expect(readPick(event({ dispatch: 'pick', pin: PIN }), frame)).toEqual(PIN);
    expect(readPick(event({ dispatch: 'pick', pin: PIN }, {}), frame)).toBeNull();
    expect(readPick(event({ dispatch: 'pick', pin: PIN }, null), null as unknown as Window)).toBeNull();
    for (const data of [null, 'pick', 7, {}, { dispatch: 'pick' }, { dispatch: 'pick', pin: null }, { dispatch: 'pick', pin: { ...PIN, x: 'left' } }, { dispatch: 'pick', pin: { ...PIN, text: undefined } }, { dispatch: 'ready' }, [PIN]]) {
      expect(readPick(event(data), frame), JSON.stringify(data)).toBeNull();
    }
    // what is too long or outside the element is cut, as the server does
    expect(readPick(event({ dispatch: 'pick', pin: { ...PIN, text: 'a\n'.repeat(500), y: 9 } }), frame)).toMatchObject({ text: expect.stringMatching(/^a a/), y: 1 });
  });

  it('is that it is ready, or which pin was tapped', () => {
    expect(readSaid(event({ dispatch: 'ready' }), frame)).toEqual({ say: 'ready' });
    expect(readSaid(event({ dispatch: 'pin', id: 3 }), frame)).toEqual({ say: 'pin', id: 3 });
    expect(readSaid(event({ dispatch: 'pin', id: 'x' }), frame)).toBeNull();
    expect(readSaid(event({ dispatch: 'mode', mode: 'use' }), frame)).toBeNull();
    expect(readSaid(event({ dispatch: 'ready' }, {}), frame)).toBeNull();
  });

  it('gets the pins of its own version, without what the comments say', () => {
    const all = [comment({ id: 1, version_id: 11 }), comment({ id: 2 }), comment({ id: 3, state: 'handled' })];
    expect(pinsOf(all, 12)).toEqual([{ id: 2, n: 1, selector: '#go', x: 0.5, y: 0.25 }, { id: 3, n: 2, selector: '#go', x: 0.5, y: 0.25 }]);
    expect(pinsOf(all, 11)).toEqual([{ id: 1, n: 1, selector: '#go', x: 0.5, y: 0.25 }]);
  });
});

describe('starting one', () => {
  it('names what is missing', () => {
    expect(ui.planProblem(' ', ['AA'])).toBe('Say what you want to plan.');
    expect(ui.planProblem('Sign-in', [])).toBe('Pick at least one project.');
    expect(ui.planProblem('Sign-in', ['AA'])).toBeNull();
    const text = textOf(renderPage(createElement(ui.PlanForm, { onDone() {} })));
    expect(text).toContain('Say what you want to plan.');
  });

  it('says before Start that no connected worker can render, and offers none when no worker can at all', () => {
    const form = (workers: { name: string; connected: boolean; caps: string[] | null }[]) => {
      const qc = new QueryClient();
      qc.setQueryData(['workers'], { workers: workers.map((w, i) => ({ id: i + 1, owner: 'local', ...w, facts: w.caps && { caps: w.caps } })), default_worker_id: 1 });
      return textOf(renderPage(createElement(ui.PlanForm, { onDone() {} }), { qc }));
    };
    const able = ['plan', 'browser'];
    expect(form([{ name: 'desk', connected: true, caps: able }])).toContain('Say what you want to plan.');
    expect(form([{ name: 'desk', connected: true, caps: able }])).not.toMatch(/worker/i);
    expect(form([{ name: 'old', connected: true, caps: [] }, { name: 'desk', connected: true, caps: able }])).not.toMatch(/worker/i);
    // one that can, but is away: the session waits for it
    expect(form([{ name: 'plain', connected: true, caps: ['plan'] }, { name: 'desk', connected: false, caps: able }])).toMatch(/No connected worker can show pages.*desk.*Say what you want to plan\./);
    for (const none of [[], [{ name: 'plain', connected: true, caps: ['plan'] }], [{ name: 'new', connected: false, caps: null }], [{ name: 'old', connected: true, caps: ['github_cred'] }]]) {
      const text = form(none);
      expect(text).toMatch(/Chrome or Chromium.*BROWSER_PATH/);
      expect(text).toMatch(/No worker can run it$/);
    }
  });

  it('is beside New orchestration in Activity, where planning sessions can be found too', () => {
    const html = renderPage(createElement(Activity));
    expect(textOf(html)).toMatch(/New orchestration[\s\S]*Plan a change/);
  });
});

describe('the pages of a session', () => {
  const list = (comments: PageComment[]) => textOf(renderPage(createElement(ui.PageList, { sessionId: 7 }), { qc: seeded(comments) }));

  it('are listed with name, version and time, and the comments not sent', () => {
    const text = list([comment(), comment({ id: 2, version_id: 11 }), comment({ id: 3, state: 'sent' })]);
    expect(text).toMatch(/Sign in.*Version 2 · 5m · Blue button/);
    expect(text).toMatch(/2 not sent/);
    expect(text).toMatch(/Data flow.*Version 1 · 1h/);
    // the server gives drafts to their writer only: others see no count
    expect(list([comment({ state: 'sent' })])).not.toContain('not sent');
  });

  it('are not one tap away from the end of the session: its primary button is not to complete it', () => {
    const button = sessionPage().match(/<button[^>]*>[^<]*Mark as complete/)?.[0] ?? '';
    expect(button).toContain('Mark as complete');
    expect(button).not.toContain('bg-accent-strong');
  });

  it('that failed names the way that works: write to it. The server refuses a retry and a discussion', () => {
    const failure = { reason: 'The worker went away.', retried_as: null, discussion: null };
    const page = (kind: Session['kind']) => {
      const qc = seeded();
      qc.setQueryData(['session', 7], { ...qc.getQueryData<SessionDetail>(['session', 7])!, session: session({ kind, status: 'failed' }), attention: { kind: 'failed', text: '' }, failure });
      return textOf(renderPage(createElement(SessionView), { qc, path: '/s/7', route: '/s/:id' }));
    };
    expect(page('plan')).toMatch(/Mark as ignored.*write to the session/);
    expect(page('plan')).not.toMatch(/What would fix the issue|please retry/);
    expect(page('work')).toMatch(/What would fix the issue.*please retry/);
    expect(page('work')).not.toMatch(/write to the session/);
    const inbox = (kind: Session['kind']) => renderPage(createElement(FailedActions, { s: session({ kind, status: 'failed' }) }));
    expect(textOf(inbox('plan'))).toMatch(/write to the session/);
    expect(inbox('plan')).toContain('href="/s/7"');
    expect(textOf(inbox('plan'))).not.toMatch(/What would fix the issue|please retry/);
  });

  it('are a tab of the session on the phone, and in its side panel on a wide screen', () => {
    const show = () => renderPage(createElement(SessionView), { qc: seeded([comment()]), path: '/s/7', route: '/s/:id' });
    const phone = show();
    expect(phone).toMatch(/role="radio"[^>]*>Chat</);
    expect(textOf(phone)).toContain('Pages (2)');
    expect(textOf(phone)).toContain('AA · BB · planning session');
    layout.wide = true;
    const wide = show();
    expect(textOf(wide)).not.toContain('Pages (2)');
    expect(textOf(wide)).toContain('Data flow');
  });

  it('open on the newest version, or the one asked for', () => {
    expect(viewer('/s/7/pages/1')).toContain('src="/api/page-versions/12/content"');
    const old = viewer('/s/7/pages/1?v=1');
    expect(old).toContain('src="/api/page-versions/11/content"');
    expect(old).toContain('sandbox="allow-scripts"');
    expect(textOf(old)).toContain('There is a newer version');
    expect(textOf(viewer('/s/7/pages/99'))).toContain('no such page');
  });

  it('show a comment on its own version, and what a version handled', () => {
    const all = [comment({ id: 1, version_id: 11, state: 'handled', reply: 'It is blue now.', handled_version_id: 12 }), comment({ id: 2, version_id: 11, state: 'sent', text: 'Second' })];
    expect(textOf(viewer('/s/7/pages/1?v=1', all))).toContain('Comments (2)');
    // on version 2 only the one it dealt with
    expect(textOf(viewer('/s/7/pages/1?v=2', all))).toContain('Comments (1)');
    const listed = textOf(renderPage(createElement(ui.VersionComments, { pages, comments: all, versionId: 12, onOpen() {} })));
    expect(listed).toContain('Handled in this version');
    expect(listed).toContain('It is blue now.');
    expect(listed).not.toContain('Second');
  });

  it('let only the starter comment', () => {
    const mine = textOf(viewer('/s/7/pages/1', [comment()]));
    expect(mine).toContain('Comment');
    expect(mine).toContain('1 comment not sent');
    const theirs = viewer('/s/7/pages/1', [], false);
    expect(theirs).not.toMatch(/role="radio"[^>]*>Comment</);
    // an image has no buttons to try
    const image = viewer('/s/7/pages/2');
    expect(image).toContain('<img');
    expect(image).not.toMatch(/role="radio"[^>]*>Use</);
  });

  it('are read again when they change', () => {
    const qc = seeded();
    apply(qc, { t: 'pages', session_id: 7 });
    expect(qc.getQueryState(['plan-pages', 7])!.isInvalidated).toBe(true);
  });
});
