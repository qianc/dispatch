// DISP-314: manual tests over the API: noting them, moving a session to Finalize, and failing one.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FinalizeGroup, LiveEvent, ManualTest, Session, SessionKind, SessionStatus } from '../src/shared/types.ts';
import type { Inbox } from '../web/src/api.ts';
import { as, OWNER, startMultiUser, startServer } from './helpers.ts';
import { setup } from './orchestrator-helpers.ts';

type Tests = { tests: ManualTest[]; can_move: boolean; project_keys: string[] };
type Failure = { error: string };

describe('manual tests', () => {
  let s: Awaited<ReturnType<typeof startServer>>;
  let projectId: number;
  let number = 1;
  beforeAll(async () => {
    s = await startServer();
    await s.call('POST', '/projects', { key: 'MAN', name: 'Manual' });
    await s.call('POST', '/projects/MAN/repos', { github_owner: 'me', github_name: 'man' });
    projectId = s.ctx.store.projectByKey('MAN')!.id;
  });
  afterAll(() => s.app.close());

  const session = (status: SessionStatus = 'idle', kind: SessionKind = 'work') => {
    const made = s.ctx.store.createSession({
      project_id: projectId, kind, title: 'Import flow', status: 'idle', force_plan: false, branch: `dispatch/man-${number++}`, initial_prompt: '', source_id: null,
      item_ids: [], worker_id: s.ctx.store.defaultWorkerId(), started_by: OWNER,
    });
    return s.ctx.store.updateSession(made.id, { status, ended_at: ['completed', 'failed', 'stopped'].includes(status) ? new Date().toISOString() : null });
  };
  const pr = (id: number, state: 'open' | 'merged') => s.ctx.store.upsertPr({
    session_id: id, repo_id: s.ctx.store.repos(projectId)[0].id, number: number++, url: '', title: 't', state, mergeable: true, mergeable_state: null, head_ref: 'b', head_sha: 'abc',
  });
  const add = async (id: number, body: Record<string, unknown> = { quote: 'Upload a CSV', note: 'also on the iPad' }) => (await s.call<ManualTest>('POST', `/sessions/${id}/manual-tests`, body)).data;
  const list = async () => (await s.call<FinalizeGroup[]>('GET', '/manual-tests')).data;
  const listed = async (id: number) => (await list()).some((g) => g.session.id === id);
  const of = async (id: number) => (await s.call<Tests>('GET', `/sessions/${id}/manual-tests`)).data;
  const status = (id: number) => s.ctx.store.session(id)!.status;
  const chat = (id: number) => s.ctx.store.events(id).flatMap((e) => (e.body.kind === 'user' ? [e.body.text] : []));
  const card = async (id: number) => (await s.call<Inbox>('GET', '/inbox')).data.idle.find((x) => x.id === id);

  it('are added to an idle, a running and a completed session; the completed one is on the page at once', async () => {
    for (const st of ['idle', 'running', 'completed'] as const) {
      const x = session(st);
      const r = await s.call<ManualTest>('POST', `/sessions/${x.id}/manual-tests`, { quote: ' Sign out ', note: '' });
      expect(r.status).toBe(200);
      expect(r.data).toMatchObject({ session_id: x.id, quote: 'Sign out', note: '', state: 'open', event_id: null });
      expect((await of(x.id)).tests).toEqual([r.data]);
      expect(await listed(x.id)).toBe(st === 'completed');
    }
  });

  it('only work sessions and orchestrators have them', async () => {
    const r = await s.call<Failure>('POST', `/sessions/${session('idle', 'planner').id}/manual-tests`, { note: 'x' });
    expect(r).toMatchObject({ status: 400, data: { error: 'Only work sessions and orchestrators have manual tests.' } });
  });

  it("quote one of Claude's messages in this session, or none", async () => {
    const [x, other] = [session(), session()];
    const said = s.ctx.store.addEvent(x.id, { kind: 'assistant', text: 'Upload a CSV' });
    const mine = s.ctx.store.addEvent(x.id, { kind: 'user', text: 'Go on' });
    const elsewhere = s.ctx.store.addEvent(other.id, { kind: 'assistant', text: 'Other' });
    expect(await add(x.id, { event_id: said.id, quote: 'a CSV' })).toMatchObject({ event_id: said.id, quote: 'a CSV' });
    for (const event_id of [mine.id, elsewhere.id]) {
      const r = await s.call<Failure>('POST', `/sessions/${x.id}/manual-tests`, { event_id, quote: 'x' });
      expect(r).toMatchObject({ status: 400, data: { error: "That message is not one of Claude's in this session." } });
    }
    expect((await s.call('POST', `/sessions/${x.id}/manual-tests`, { quote: ' ', note: '' })).status).toBe(400);
    expect((await of(x.id)).tests).toHaveLength(1);
  });

  it('a merged session with an open test moves to Finalize', async () => {
    const x = session();
    pr(x.id, 'merged');
    expect(await card(x.id)).toMatchObject({ open_tests: 0, can_move: true });
    await add(x.id);
    expect(await card(x.id)).toMatchObject({ open_tests: 1, can_move: true });
    expect((await of(x.id)).can_move).toBe(true);
    const r = await s.call<Session>('POST', `/sessions/${x.id}/finalize`);
    expect(r).toMatchObject({ status: 200, data: { id: x.id, status: 'completed' } });
    expect(await card(x.id)).toBeUndefined();
    const group = (await list()).find((g) => g.session.id === x.id)!;
    expect(group).toMatchObject({ session: { id: x.id, title: 'Import flow', kind: 'work', project_key: 'MAN', ended_at: r.data.ended_at }, project_keys: ['MAN'] });
    expect(Object.keys(group.session).sort()).toEqual(['ended_at', 'id', 'kind', 'project_key', 'status', 'title']);
    expect(group.tests).toHaveLength(1);
    expect((await of(x.id)).can_move).toBe(false);
  });

  it('not without an open test', async () => {
    const x = session();
    const r = await s.call<Failure>('POST', `/sessions/${x.id}/finalize`);
    expect(r).toMatchObject({ status: 409, data: { error: 'Add a test first, or mark the session as complete.' } });
    expect(status(x.id)).toBe('idle');
  });

  it('not with an open pull request, while it runs, or while it asks something', async () => {
    const reviewed = session();
    pr(reviewed.id, 'merged');
    pr(reviewed.id, 'open'); // also one opened after it was reopened
    for (const x of [reviewed, session('running'), session('waiting_input')]) {
      await add(x.id);
      const before = status(x.id);
      const r = await s.call<Failure>('POST', `/sessions/${x.id}/finalize`);
      expect(r).toMatchObject({ status: 409, data: { error: 'This session is not ready to move: it still runs, or has something open.' } });
      expect(status(x.id)).toBe(before);
      expect((await of(x.id)).can_move).toBe(false);
    }
    expect(await card(reviewed.id)).toMatchObject({ open_tests: 1, can_move: false });
  });

  it('a ticked test takes the session off the page, an unticked one brings it back', async () => {
    const x = session('completed');
    const t = await add(x.id);
    const tick = (state: string) => s.call<ManualTest>('PATCH', `/manual-tests/${t.id}`, { state });
    expect((await tick('passed')).data).toMatchObject({ state: 'passed', closed_at: expect.any(String) });
    expect(await listed(x.id)).toBe(false);
    expect((await of(x.id)).tests).toHaveLength(1);
    expect((await tick('open')).data).toMatchObject({ state: 'open', closed_at: null });
    expect(await listed(x.id)).toBe(true);
    // failing it goes through its own route
    expect((await tick('failed')).status).toBe(400);
  });

  it('is edited and deleted, but not emptied', async () => {
    const x = session();
    const t = await add(x.id);
    expect((await s.call<ManualTest>('PATCH', `/manual-tests/${t.id}`, { note: ' on the phone ' })).data).toMatchObject({ quote: 'Upload a CSV', note: 'on the phone' });
    expect((await s.call('PATCH', `/manual-tests/${t.id}`, { quote: '', note: '' })).status).toBe(400);
    expect((await s.call('DELETE', `/manual-tests/${t.id}`)).data).toEqual({ ok: true });
    expect((await of(x.id)).tests).toEqual([]);
    expect((await s.call('PATCH', `/manual-tests/${t.id}`, { note: 'x' })).status).toBe(404);
  });

  it('a failed one reopens the session with what the owner saw, and stays open', async () => {
    const x = session('completed');
    const t = await add(x.id);
    const r = await s.call<ManualTest>('POST', `/manual-tests/${t.id}/fail`, { how: 'reopen', saw: 'The bar stops at 40%.' });
    expect(r).toMatchObject({ status: 200, data: { id: t.id, state: 'open' } });
    expect(chat(x.id)).toEqual(['A manual test of this work failed.\n\nTest: Upload a CSV\nMy note: also on the iPad\nWhat I saw: The bar stops at 40%.\n\nFind the cause and fix it.']);
    expect(['queued', 'running']).toContain(status(x.id));
    expect(await listed(x.id)).toBe(false);
    // lines with nothing to say are left out
    const y = session('completed');
    const bare = await add(y.id, { note: 'Try it on the phone' });
    await s.call('POST', `/manual-tests/${bare.id}/fail`, { how: 'reopen', saw: '' });
    expect(chat(y.id)[0]).toBe('A manual test of this work failed.\n\nMy note: Try it on the phone\n\nFind the cause and fix it.');
  });

  it('says to start from the newest default branch only when the earlier work is merged, all of it', async () => {
    for (const [states, last] of [
      [['merged'], 'Find the cause and fix it. The earlier work is merged, so start from the newest default branch.'],
      [['merged', 'open'], 'Find the cause and fix it.'],
      [['open'], 'Find the cause and fix it.'],
    ] as const) {
      const x = session('completed');
      for (const state of states) pr(x.id, state);
      const t = await add(x.id, { note: 'Sign out' });
      await s.call('POST', `/manual-tests/${t.id}/fail`, { how: 'reopen', saw: '' });
      expect(chat(x.id)[0], states.join()).toBe(`A manual test of this work failed.\n\nMy note: Sign out\n\n${last}`);
    }
  });

  it('a refused message leaves the test open and the chat as it was', async () => {
    const x = session('waiting_input');
    const t = await add(x.id);
    const r = await s.call<Failure>('POST', `/manual-tests/${t.id}/fail`, { how: 'reopen', saw: 'x' });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.data.error).toBe('Answer the open question first.');
    expect(chat(x.id)).toEqual([]);
    expect(s.ctx.store.manualTest(t.id)!.state).toBe('open');
  });

  it('a failed one becomes one bug, linked to the session', async () => {
    const x = session('completed');
    const t = await add(x.id);
    const body = { how: 'bug', saw: 'The bar stops at 40%.', title: 'Progress bar stops' };
    const [a, b] = await Promise.all([1, 2].map(() => s.call<ManualTest & Failure>('POST', `/manual-tests/${t.id}/fail`, body)));
    const [ok, twice] = a.status === 200 ? [a, b] : [b, a];
    expect(ok).toMatchObject({ status: 200, data: { state: 'failed', item: { key: expect.stringMatching(/^MAN-\d+$/) } } });
    const { key, id } = ok.data.item!;
    expect(twice).toMatchObject({ status: 409, data: { error: `This test failed and has a bug: ${key}.` } });
    expect(s.ctx.store.items(projectId).filter((i) => i.title === 'Progress bar stops')).toHaveLength(1);
    const item = s.ctx.store.item(id)!;
    expect(item).toMatchObject({ type: 'bug', status: 'triage', body_md: `A manual test of this work failed.\n\nTest: Upload a CSV\nMy note: also on the iPad\nWhat I saw: The bar stops at 40%.\n\nFrom session [#${x.id}](/s/${x.id}).` });
    expect(s.ctx.store.source(item.source_id!)).toMatchObject({ kind: 'agent_session', session_id: x.id });
    expect(await listed(x.id)).toBe(false);
    // closed for good: the bug has it now
    for (const patch of [{ state: 'open' }, { note: 'x' }]) {
      expect(await s.call('PATCH', `/manual-tests/${t.id}`, patch)).toMatchObject({ status: 409, data: { error: `This test failed and has a bug: ${key}.` } });
    }
  });

  it('a failed one whose bug was deleted is edited and opened again', async () => {
    const x = session('completed');
    const t = await add(x.id);
    const { item } = (await s.call<ManualTest>('POST', `/manual-tests/${t.id}/fail`, { how: 'bug', saw: 'x', title: 'Not a bug' })).data;
    s.ctx.store.deleteItem(item!.id);
    expect(await s.call('PATCH', `/manual-tests/${t.id}`, { note: 'on the phone' })).toMatchObject({ status: 200, data: { state: 'failed', item: null, note: 'on the phone' } });
    expect(await s.call('POST', `/manual-tests/${t.id}/fail`, { how: 'reopen', saw: 'x' })).toMatchObject({ status: 409, data: { error: 'This test failed already: open it again first.' } });
    expect(await s.call('PATCH', `/manual-tests/${t.id}`, { state: 'open' })).toMatchObject({ status: 200, data: { state: 'open', item: null, closed_at: null } });
    expect(await listed(x.id)).toBe(true);
  });

  it('a ticked test does not fail', async () => {
    const x = session('completed');
    const t = await add(x.id);
    await s.call('PATCH', `/manual-tests/${t.id}`, { state: 'passed' });
    for (const body of [{ how: 'reopen', saw: 'x' }, { how: 'bug', saw: 'x', title: 'x' }]) {
      expect((await s.call('POST', `/manual-tests/${t.id}/fail`, body)).status).toBe(409);
    }
    expect(status(x.id)).toBe('completed');
  });

  it('a disabled project takes no writes', async () => {
    const x = session('idle');
    const t = await add(x.id);
    await s.call('POST', '/projects/MAN/disable');
    try {
      for (const [method, path, body] of [
        ['POST', `/sessions/${x.id}/manual-tests`, { note: 'x' }], ['POST', `/sessions/${x.id}/finalize`, undefined], ['PATCH', `/manual-tests/${t.id}`, { state: 'passed' }],
        ['DELETE', `/manual-tests/${t.id}`, undefined], ['POST', `/manual-tests/${t.id}/fail`, { how: 'reopen', saw: 'x' }],
      ] as const) expect((await s.call(method, path, body)).status, `${method} ${path}`).toBe(423);
      expect((await of(x.id)).tests).toHaveLength(1);
    } finally {
      await s.call('POST', '/projects/MAN/enable');
    }
  });

  it('tell the stream the session, and nothing of the test', async () => {
    const x = session('completed');
    const seen: LiveEvent[] = [];
    const off = s.ctx.bus.on((e) => { if (e.t === 'manual_tests') seen.push(e); });
    const t = await add(x.id);
    await s.call('PATCH', `/manual-tests/${t.id}`, { note: 'secret' });
    await s.call('POST', `/manual-tests/${t.id}/fail`, { how: 'bug', saw: 'x', title: 'x' });
    await s.call('DELETE', `/manual-tests/${t.id}`);
    off();
    expect(seen).toEqual(Array.from({ length: 4 }, () => ({ t: 'manual_tests', session_id: x.id })));
  });
});

describe('manual tests of a session that goes on in a new one', () => {
  let s: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => {
    s = await startServer();
    await s.call('POST', '/projects', { key: 'NXT', name: 'Next' });
    await s.call('POST', '/projects/NXT/repos', { github_owner: 'me', github_name: 'nxt' });
  });
  afterAll(() => s.app.close());

  /** a session with an open, a passed and a failed test, each from one of its messages */
  const tested = async (status: SessionStatus) => {
    const x = s.ctx.store.createSession({
      project_id: s.ctx.store.projectByKey('NXT')!.id, kind: 'work', title: 'Import flow', status, force_plan: false, branch: 'dispatch/nxt-1', initial_prompt: '', source_id: null,
      item_ids: [], worker_id: s.ctx.store.defaultWorkerId(), started_by: OWNER,
    });
    const said = s.ctx.store.addEvent(x.id, { kind: 'assistant', text: 'open passed failed' });
    const [open, passed, failed] = ['open', 'passed', 'failed'].map((quote) => s.ctx.store.createManualTest(x.id, { event_id: said.id, quote, note: '' }));
    s.ctx.store.updateManualTest(passed.id, { state: 'passed' });
    s.ctx.store.updateManualTest(failed.id, { state: 'failed' });
    return { x, open, passed, failed };
  };
  const goesOn = async ({ x, open, passed, failed }: Awaited<ReturnType<typeof tested>>, go: () => Promise<{ status: number; data: Session }>) => {
    const seen: number[] = [];
    const off = s.ctx.bus.on((e) => { if (e.t === 'manual_tests') seen.push(e.session_id); });
    const r = await go();
    off();
    expect(r.status).toBe(200);
    expect(r.data.id).not.toBe(x.id);
    // the message it quotes stays in the old chat
    expect(s.ctx.store.manualTests(r.data.id)).toEqual([{ ...open, session_id: r.data.id, event_id: null }]);
    expect(s.ctx.store.manualTests(x.id).map((t) => [t.id, t.state])).toEqual([[passed.id, 'passed'], [failed.id, 'failed']]);
    expect(seen.sort()).toEqual([x.id, r.data.id]);
  };

  it('Retry takes the open ones along', async () => {
    const t = await tested('failed');
    await goesOn(t, () => s.call('POST', `/sessions/${t.x.id}/retry`));
  });

  it('so does a move to another worker', async () => {
    const t = await tested('idle');
    const other = s.ctx.workers.create('other', '', OWNER).worker.id;
    await goesOn(t, () => s.call('POST', `/sessions/${t.x.id}/move`, { worker_id: other }));
  });
});

describe('manual tests of an orchestrator', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  let id: number;
  let test: ManualTest;
  beforeEach(async () => {
    t = await setup();
    id = (await t.approved()).id;
    test = (await t.s.call<ManualTest>('POST', `/sessions/${id}/manual-tests`, { quote: 'Sign in with a token' })).data;
    return () => t.s.app.close();
  });

  it('moves once it is finished, and reopening it runs it again', async () => {
    t.store.updateSession(id, { status: 'idle' }); // its turn after the approval has ended
    expect((await t.s.call('POST', `/sessions/${id}/finalize`)).status).toBe(409);
    t.store.updateOrchestration(id, { phase: 'done' });
    expect((await t.s.call<Session>('POST', `/sessions/${id}/finalize`)).data.status).toBe('completed');
    expect((await t.s.call<FinalizeGroup[]>('GET', '/manual-tests')).data).toMatchObject([{ session: { id, project_key: null }, project_keys: ['AA', 'BB'] }]);
    expect((await t.s.call('POST', `/manual-tests/${test.id}/fail`, { how: 'reopen', saw: 'x' })).status).toBe(200);
    expect(t.store.orchestration(id)!.phase).toBe('run');
  });

  it('files its bug in the project the owner picks, one of its own', async () => {
    const fail = (project_key?: string) => t.s.call<ManualTest>('POST', `/manual-tests/${test.id}/fail`, { how: 'bug', saw: 'x', title: 'Token refused', project_key });
    expect((await t.s.call<Tests>('GET', `/sessions/${id}/manual-tests`)).data.project_keys).toEqual(['AA', 'BB']);
    expect((await fail()).status).toBe(400);
    expect((await fail('CC')).status).toBe(400);
    const bug = (await fail('BB')).data.item!;
    expect(bug.key).toMatch(/^BB-/);
    expect(t.store.source(t.store.item(bug.id)!.source_id!)!.session_id).toBe(id);
  });

  it('files no bug in a disabled project', async () => {
    await t.s.call('POST', '/projects/BB/disable');
    const r = await t.s.call('POST', `/manual-tests/${test.id}/fail`, { how: 'bug', saw: 'x', title: 'Token refused', project_key: 'BB' });
    expect(r.status).toBe(423);
    expect(t.store.manualTest(test.id)!.state).toBe('open');
  });
});

describe("another person's manual tests", () => {
  // alice is the install owner: she may stop bob's sessions, which is not enough here
  it.each([['alice', 'bob'], ['bob', 'alice']])("%s's are not %s's to see or change", async (starter, other) => {
    const s = await startMultiUser();
    try {
      await s.call('POST', '/projects', { key: 'TWO', name: 'Two' }, as('alice'));
      const x = s.ctx.store.createSession({
        project_id: s.ctx.store.projectByKey('TWO')!.id, kind: 'work', title: 'Import flow', status: 'idle', force_plan: false, branch: 'b', initial_prompt: '', source_id: null,
        item_ids: [], worker_id: s.ctx.workers.legacy().id, started_by: starter,
      });
      const t = (await s.call<ManualTest>('POST', `/sessions/${x.id}/manual-tests`, { note: 'mine' }, as(starter))).data;
      const refused = async () => {
        for (const [method, path, body] of [
          ['GET', `/sessions/${x.id}/manual-tests`, undefined], ['POST', `/sessions/${x.id}/manual-tests`, { note: 'x' }], ['PATCH', `/manual-tests/${t.id}`, { note: 'x' }],
          ['POST', `/manual-tests/${t.id}/fail`, { how: 'bug', saw: 'x', title: 'x' }], ['DELETE', `/manual-tests/${t.id}`, undefined], ['POST', `/sessions/${x.id}/finalize`, undefined],
        ] as const) expect((await s.call(method, path, body, as(other))).status, `${method} ${path}`).toBe(403);
        expect((await s.call('GET', '/manual-tests', undefined, as(other))).data).toEqual([]);
        expect(s.ctx.store.manualTests(x.id)).toEqual([t]);
      };
      await refused();
      // and once it is on the starter's Finalize page
      expect((await s.call('POST', `/sessions/${x.id}/finalize`, undefined, as(starter))).status).toBe(200);
      expect((await s.call('GET', '/manual-tests', undefined, as(starter))).data).toHaveLength(1);
      await refused();
    } finally {
      await s.app.close();
    }
  });
});
