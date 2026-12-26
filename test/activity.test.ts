import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asksOrchestrator, attentionOf, waitsOnOwner } from '../src/shared/attention.ts';
import { markTerms, searchTerms, snippetOf } from '../src/shared/search.ts';
import { DEFAULT_RUN_OPTIONS, type Attention, type PullRequest, type Session, type SessionSearch } from '../src/shared/types.ts';
import { NO_FILTER, OPEN_STATUSES, busyStatus, filtering, liveGroups, recentDiscussions, searchQuery, sessionLink, swipeOffset, waitingCount } from '../web/src/activity.ts';
import type { Inbox } from '../web/src/api.ts';
import { startServer, OWNER } from './helpers.ts';

const pr = (patch: Partial<PullRequest>): PullRequest => ({
  id: 1, session_id: 1, repo_id: 1, repo_full_name: 'me/r', number: 7, url: '', title: '', state: 'open', mergeable: true, mergeable_state: null,
  head_ref: 'b', head_sha: null, last_synced: null, local: false, blocked: null, behind_at_merge: null, started_by: null, github_login: null,
  author: null, base_ref: null, fork_sha: null, draft: false, changed_files: null, ci_state: null, gh_updated_at: null, approval: null, ...patch,
});
const session = (id: number, status: Session['status']) => ({ id, status, title: `S${id}`, project_key: 'DISP' }) as Session;
const idle = (id: number, attention: Attention) => ({ ...session(id, 'idle'), attention });
const inbox = (idleSessions: Inbox['idle']): Inbox => ({ inputs: [], idle: idleSessions, prs: [], sessions: [], cleanup: null });

describe('attention while a merge runs (DISP-31)', () => {
  it('an open PR being merged is "merging", even if it was blocked before', () => {
    const work = { kind: 'work' as const, options: DEFAULT_RUN_OPTIONS };
    expect(attentionOf(work, [pr({ id: 4 })], [], new Set([4]))).toMatchObject({ kind: 'merging', pr_id: 4, text: 'Merging PR #7.' });
    expect(attentionOf(work, [pr({ id: 4, blocked: 'checks failed' })], [], new Set([4])).kind).toBe('merging');
    expect(attentionOf(work, [pr({ id: 4 })]).kind).toBe('review');
  });

  it('checking and merging do not wait on the owner; the rest does', () => {
    expect(waitsOnOwner({ kind: 'checking', text: '', pr_id: 1 })).toBe(false);
    expect(waitsOnOwner({ kind: 'merging', text: '', pr_id: 1 })).toBe(false);
    expect(waitsOnOwner({ kind: 'review', text: '', pr_id: 1 })).toBe(true);
    expect(waitsOnOwner({ kind: 'turn', text: '' })).toBe(true);
  });
});

describe('Activity grouping (DISP-31)', () => {
  const checking = idle(2, { kind: 'checking', text: 'Checking PR #7, then auto-merge.', pr_id: 1 });
  const merging = idle(3, { kind: 'merging', text: 'Merging PR #8.', pr_id: 2 });
  const review = idle(4, { kind: 'review', text: 'PR #9 is ready to review and merge.', pr_id: 3 });
  const live = [session(1, 'running'), checking, merging, review, session(5, 'queued')];
  const data = inbox([checking, merging, review]);

  it('sessions Dispatch checks or merges are not in "needs you": they wait (DISP-312)', () => {
    const g = liveGroups(live, data);
    expect(g.needs.map((n) => n.id)).toEqual([4]);
    expect(g.running.map((r) => r.session.id)).toEqual([1]);
    expect(g.waiting.map((w) => [w.session.id, w.reason, w.text])).toEqual([[2, 'checks', 'Checking PR #7, then auto-merge.'], [3, 'merge', 'Merging PR #8.']]);
    expect(g.queued.map((s) => s.id)).toEqual([5]);
    expect(waitingCount(data)).toBe(1);
  });

  it('their row shows checking or merging, not "Your turn"', () => {
    expect(busyStatus(checking, checking.attention)).toEqual({ label: 'Checking', text: 'Checking PR #7, then auto-merge.' });
    expect(busyStatus(merging, merging.attention)).toEqual({ label: 'Merging', text: 'Merging PR #8.' });
    expect(busyStatus(review, review.attention)).toBeNull();
    expect(busyStatus(session(1, 'running'))).toBeNull();
  });
});

it('a session is listed once while the inbox and the live list come one after the other (DISP-331)', () => {
  // it was answered or reopened, and one of the two lists still has the state before that
  const asked = { ...inbox([idle(7, { kind: 'turn', text: '' })]), inputs: [{ session_id: 6 }] as Inbox['inputs'], sessions: [session(6, 'waiting_input')] };
  const g = liveGroups([session(6, 'running'), session(7, 'queued'), session(8, 'running')], asked);
  expect(g.needs.map((n) => n.id)).toEqual([6, 7]);
  expect(g.running.map((r) => r.session.id)).toEqual([8]);
  expect(g.queued).toEqual([]);
  // a phase of a plan has ids of its own: it hides no session
  const phase = { kind: 'next' as const, changes: 0, plan_id: 3, phase_id: 8, plan_title: 'Shared sign-in', position: 2, title: 'Move both apps', note: null, project_keys: ['AA'] };
  expect(liveGroups([session(8, 'running')], { ...inbox([]), phases: [phase] }).running.map((r) => r.session.id)).toEqual([8]);
});

it('the next phase of a plan needs you, and leads to its plan (DISP-317)', () => {
  const data = { ...inbox([]), phases: [{ kind: 'next' as const, changes: 0, plan_id: 3, phase_id: 32, plan_title: 'Shared sign-in', position: 2, title: 'Move both apps', note: null, project_keys: ['AA'] }] };
  expect(liveGroups([], data).needs).toEqual([{ id: 32, to: '/plans/3', key: null, title: 'Shared sign-in: phase 2', tone: 'wait' }]);
  expect(waitingCount(data)).toBe(1);
});

describe('a batch whose question is with its orchestrator (DISP-164)', () => {
  const asking = (reason: string) => ({ ...session(6, 'waiting_input'), waiting_reason: reason }) as Session;
  const delegated = asking('Asked the orchestrator: which port?');
  const handedOver = asking('Waiting for your answer: which port?');

  it('is not yours: "With orchestrator" in its chip, and in the menu\'s Waiting group (DISP-312)', () => {
    expect(asksOrchestrator(delegated)).toBe(true);
    expect(busyStatus(delegated)).toEqual({ label: 'With orchestrator', text: 'Asked the orchestrator: which port?' });
    const g = liveGroups([session(1, 'running'), delegated], inbox([]));
    expect(g.running.map((r) => r.session.id)).toEqual([1]);
    expect(g.waiting.map((w) => [w.session.id, w.reason])).toEqual([[6, 'orchestrator']]);
    expect(g.needs).toEqual([]);
  });

  it('after a hand-over it needs the owner again', () => {
    expect(asksOrchestrator(handedOver)).toBe(false);
    expect(busyStatus(handedOver)).toBeNull();
    const g = liveGroups([handedOver], { ...inbox([]), inputs: [{ session_id: 6 }] as Inbox['inputs'] });
    expect(g.running).toEqual([]);
    expect(g.waiting).toEqual([]);
    expect(g.needs.map((n) => n.id)).toEqual([6]);
  });
});

describe('the menu\'s Waiting group (DISP-312)', () => {
  const orchestrator = (id: number) => ({ ...session(id, 'idle'), kind: 'orchestrator' }) as Session;

  it('holds idle orchestrators that wait for their steps, or are paused, and sessions on the usage limit', () => {
    const limited = { ...session(9, 'running'), limit_wait: { resets_at: null } } as Session;
    const g = liveGroups([session(1, 'running'), orchestrator(7), orchestrator(8), limited], inbox([]), [
      { session_id: 7, phase: 'run', waiting: 'Waiting for #12 (running) in DISP' },
      { session_id: 8, phase: 'paused', waiting: 'Paused' },
    ]);
    expect(g.running.map((r) => r.session.id)).toEqual([1]);
    expect(g.waiting.map((w) => [w.session.id, w.reason, w.text])).toEqual([
      [7, 'sub-agents', 'Waiting for #12 (running) in DISP'],
      [8, 'paused', 'Paused'],
      [9, 'usage limit', 'Waiting for the usage limit to reset. It tries again every 15 minutes.'],
    ]);
  });

  it('leaves out an orchestrator that needs you, and idle sessions that are not orchestrators', () => {
    const asking = orchestrator(7);
    const g = liveGroups([asking, session(3, 'idle')], inbox([{ ...asking, attention: { kind: 'plan', text: 'The plan is ready: read it and approve it.' } }]));
    expect(g.waiting).toEqual([]);
    expect(g.needs.map((n) => n.id)).toEqual([7]);
  });

  it('is not in its project\'s waiting count until it is handed over', async () => {
    const s = await startServer();
    try {
      await s.call('POST', '/projects', { key: 'OW', name: 'OW' });
      const project_id = (await s.call('GET', '/projects/OW')).data.id;
      const made = s.ctx.store.createSession({ started_by: OWNER, worker_id: s.ctx.store.defaultWorkerId(), project_id, kind: 'work', title: 't',
        status: 'waiting_input', force_plan: false, branch: null, initial_prompt: '', source_id: null, item_ids: [], options: DEFAULT_RUN_OPTIONS });
      const counts = async () => (await s.call('GET', '/projects')).data.find((p: { key: string }) => p.key === 'OW').counts;
      s.ctx.store.updateSession(made.id, { waiting_reason: 'Asked the orchestrator: which port?' });
      expect((await counts()).waiting).toBe(0);
      s.ctx.store.updateSession(made.id, { waiting_reason: 'Waiting for your answer: which port?' });
      expect((await counts()).waiting).toBe(1);
    } finally {
      await s.app.close();
    }
  });
});

describe('Activity search over the full history (DISP-54)', () => {
  let s: Awaited<ReturnType<typeof startServer>>;
  const ids: Record<string, number> = {};
  beforeAll(async () => {
    s = await startServer();
    await s.call('POST', '/projects', { key: 'SRCH', name: 'Search' });
    await s.call('POST', '/projects', { key: 'OTHR', name: 'Other' });
    const { store } = s.ctx;
    const make = (key: string, kind: Session['kind'], title: string, at: string, messages: string[], prompt = '') => {
      const p = store.projectByKey(key)!;
      const made = store.createSession({ started_by: OWNER, worker_id: store.defaultWorkerId(), project_id: p.id, kind, title, status: 'completed', force_plan: false, branch: null, initial_prompt: prompt, source_id: null, item_ids: [] });
      messages.forEach((text, i) => store.addEvent(made.id, { kind: i % 2 ? 'assistant' : 'user', text }));
      // a chat that ran long ago: dated after its events were written
      store.db.run('UPDATE sessions SET created_at = ?, updated_at = ? WHERE id = ?', at, at, made.id);
      ids[title] = made.id;
    };
    make('SRCH', 'work', 'Old fix', '2026-03-02T10:00:00.000Z', ['please look at the flaky Zebra parser', 'The zebra parser fails on tabs. Fixed it.']);
    make('SRCH', 'planner', 'Spring plan', '2026-04-10T10:00:00.000Z', ['plan the zebra release', 'Here is the plan.']);
    make('OTHR', 'work', 'Other work', '2026-05-20T10:00:00.000Z', ['nothing here about it'], 'zebra in the prompt only');
    make('SRCH', 'discuss', 'A chat', '2026-06-01T10:00:00.000Z', ['100%_done is a literal']);
    // tool output is not a chat message
    make('SRCH', 'work', 'Tools', '2026-06-02T10:00:00.000Z', []);
    store.addEvent(ids.Tools, { kind: 'tool_result', tool_use_id: 't', is_error: false, text: 'zebra in a tool result' });
    for (let i = 0; i < 5; i++) make('OTHR', 'work', `Filler ${i}`, `2026-07-0${i + 1}T10:00:00.000Z`, ['filler']);
  });
  afterAll(() => s.app.close());

  const search = async (query: string) => {
    const r = await s.call<SessionSearch>('GET', `/sessions/search?${query}`);
    expect(r.status).toBe(200);
    return r.data;
  };
  const titles = (r: SessionSearch) => r.sessions.map((x) => x.title);

  it('finds words in messages, title and first prompt, newest first, with a snippet of the message', async () => {
    const r = await search('q=zebra');
    expect(titles(r)).toEqual(['Other work', 'Spring plan', 'Old fix']);
    expect(r.has_more).toBe(false);
    // the message with the most words of the query; the prompt when only the prompt matched
    expect(r.sessions.find((x) => x.title === 'Old fix')!.snippet).toBe('The zebra parser fails on tabs. Fixed it.');
    expect(r.sessions.find((x) => x.title === 'Other work')!.snippet).toBe('zebra in the prompt only');
    expect(titles(await search('q=ZEBRA%20tabs'))).toEqual(['Old fix']);
    expect(titles(await search('q=Spring'))).toEqual(['Spring plan']);
    expect(titles(await search(`q=${encodeURIComponent('"plan the zebra"')}`))).toEqual(['Spring plan']);
  });

  it('% and _ in the query are plain characters, and chats (discuss, assistant) are searched too', async () => {
    expect(titles(await search(`q=${encodeURIComponent('100%_done')}`))).toEqual(['A chat']);
    expect(titles(await search('q=100x'))).toEqual([]);
  });

  it('filters narrow the list: project, kind, start dates', async () => {
    expect(titles(await search('q=zebra&project=SRCH'))).toEqual(['Spring plan', 'Old fix']);
    expect(titles(await search('q=zebra&kind=planner'))).toEqual(['Spring plan']);
    expect(titles(await search('q=zebra&from=2026-04-01T00:00:00.000Z&to=2026-05-01T00:00:00.000Z'))).toEqual(['Spring plan']);
    expect(titles(await search('project=SRCH&kind=discuss'))).toEqual(['A chat']);
    expect((await s.call('GET', '/sessions/search?kind=nope')).status).toBe(400);
    expect((await s.call('GET', '/sessions/search?project=NOPE')).status).toBe(404);
  });

  it('pages with limit and offset', async () => {
    const first = await search('project=OTHR&limit=4');
    expect(titles(first)).toEqual(['Filler 4', 'Filler 3', 'Filler 2', 'Filler 1']);
    expect(first.has_more).toBe(true);
    const next = await search('project=OTHR&limit=4&offset=4');
    expect(titles(next)).toEqual(['Filler 0', 'Other work']);
    expect(next.has_more).toBe(false);
  });
});

describe('search words and snippets (DISP-54)', () => {
  it('splits words, keeps quoted phrases', () => {
    expect(searchTerms('  Zebra "flaky  Parser" zebra ')).toEqual(['zebra', 'flaky parser']);
    expect(searchTerms('')).toEqual([]);
  });
  it('cuts a long message around the first word', () => {
    const text = `${'word '.repeat(60)}the zebra here ${'tail '.repeat(60)}`;
    const snip = snippetOf(text, ['zebra'], 80);
    expect(snip.startsWith('…')).toBe(true);
    expect(snip.endsWith('…')).toBe(true);
    expect(snip).toContain('the zebra here');
    expect(snippetOf('short zebra', ['zebra'])).toBe('short zebra');
  });
  it('marks the words', () => {
    expect(markTerms('A Zebra and a zebra.', ['zebra'])).toEqual([
      { text: 'A ', hit: false }, { text: 'Zebra', hit: true }, { text: ' and a ', hit: false }, { text: 'zebra', hit: true }, { text: '.', hit: false },
    ]);
  });
});

describe('Activity search query (DISP-54)', () => {
  it('is only active with a word or a filter', () => {
    expect(filtering(NO_FILTER)).toBe(false);
    expect(filtering({ ...NO_FILTER, q: '  ' })).toBe(false);
    expect(filtering({ ...NO_FILTER, kind: 'work' })).toBe(true);
  });
  it('sends local days as times, with the "to" day included', () => {
    const p = new URLSearchParams(searchQuery({ q: ' zebra ', project: 'DISP', kind: 'planner', from: '2026-03-01', to: '2026-03-31' }, 30));
    expect(p.get('q')).toBe('zebra');
    expect(p.get('project')).toBe('DISP');
    expect(p.get('kind')).toBe('planner');
    expect(p.get('from')).toBe(new Date(2026, 2, 1).toISOString());
    expect(p.get('to')).toBe(new Date(2026, 3, 1).toISOString());
    expect(p.get('offset')).toBe('30');
    expect(new URLSearchParams(searchQuery(NO_FILTER)).has('offset')).toBe(false);
  });
});

describe('open item discussions in Activity (DISP-58)', () => {
  let s: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => {
    s = await startServer();
    await s.call('POST', '/projects', { key: 'OD', name: 'Open discussions' });
  });
  afterAll(() => s.app.close());
  const open = async () => (await s.call<Session[]>('GET', `/sessions?kind=discuss&status=${OPEN_STATUSES}`)).data.map((x) => x.item_ids[0]);

  it('lists a discussion until it is closed, answered or not', async () => {
    const a = (await s.call('POST', '/projects/OD/items', { title: 'Asked, not answered' })).data;
    const b = (await s.call('POST', '/projects/OD/items', { title: 'Answered' })).data;
    await s.call('POST', `/items/${a.id}/discuss`, { text: 'What is this?' });
    const chat = (await s.call<Session>('POST', `/items/${b.id}/discuss`, { text: 'And this?' })).data;
    s.ctx.store.updateSession(chat.id, { status: 'idle' });
    expect((await open()).sort()).toEqual([a.id, b.id].sort());
    // leaving the page changes nothing; closing ("New chat") takes it off the list
    await s.call('POST', `/items/${b.id}/discuss/new`);
    expect(await open()).toEqual([a.id]);
  });

  it('one left alone for 10 days is not shown as ongoing', () => {
    const now = Date.parse('2026-11-20T12:00:00.000Z');
    const at = (updated_at: string) => ({ updated_at });
    expect(recentDiscussions([at('2026-11-19T12:00:00.000Z'), at('2026-11-10T12:00:01.000Z'), at('2026-11-10T12:00:00.000Z'), at('2026-10-01T00:00:00.000Z')], now))
      .toEqual([at('2026-11-19T12:00:00.000Z'), at('2026-11-10T12:00:01.000Z')]);
  });

  it('a sideways drag to the left moves the row; a scroll or a drag to the right does not', () => {
    expect(swipeOffset(-4, 0, false)).toEqual({ dragging: false, offset: 0 }); // too small yet
    expect(swipeOffset(-20, 40, false)).toEqual({ dragging: false, offset: 0 }); // a scroll
    expect(swipeOffset(-30, 5, false)).toEqual({ dragging: true, offset: -30 });
    expect(swipeOffset(-30, 60, true)).toEqual({ dragging: true, offset: -30 }); // once dragging, it follows
    expect(swipeOffset(25, 0, true)).toEqual({ dragging: true, offset: 0 }); // never right of its place
  });

  it('an open discussion opens on its item and thread; a finished one on its session page', () => {
    const chat = { id: 9, kind: 'discuss' as const, status: 'idle' as const, item_ids: [4] };
    expect(sessionLink(chat, false)).toBe('/items/4/discuss');
    expect(sessionLink(chat, true)).toBe('/items/4?discuss=1');
    expect(sessionLink({ ...chat, status: 'completed' }, true)).toBe('/s/9');
    expect(sessionLink({ id: 3, kind: 'assistant', status: 'running', item_ids: [] }, false)).toBe('/assistant');
    expect(sessionLink({ id: 5, kind: 'work', status: 'running', item_ids: [4] }, true)).toBe('/s/5');
  });
});
