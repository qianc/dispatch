// DISP-317: Dispatch never writes over, or leaves out, what the owner of a plan wrote or picked without saying so.
// What an orchestrator says of a phase counts only for the text it was given, a goal that the owner typed only for
// the phase it was typed for, and Later is the last word on a start.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Plan, PlanPhase } from '../src/shared/types.ts';
import { planAttention } from '../src/shared/attention.ts';
import { startServer } from './helpers.ts';
import { HANDOVER, phased } from './phase-helpers.ts';
import type { Server } from './plan-helpers.ts';

let s: Server;
let p: Awaited<ReturnType<typeof phased>>;
beforeEach(async () => {
  s = await startServer();
  p = await phased(s);
});
afterEach(async () => {
  await p.w.close();
  await s.app.close();
});

const view = async () => (await s.call('GET', `/plan-records/${p.plan().id}`)).data as Plan;
const edit = async (n: number, patch: Record<string, unknown>) => {
  const r = await s.call('PATCH', `/plan-records/${p.plan().id}/phases/${p.phase(n).id}`, { version: p.plan().version, ...patch });
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  await p.settle();
};
const answer = async (accept: boolean) => {
  expect((await s.call('POST', `/phase-changes/${p.plan().changes[0].id}`, { accept, version: p.plan().version })).status).toBe(200);
  await p.settle();
};
const again = async (body: Record<string, unknown> = {}) => {
  const r = await p.post('/documents', body);
  await s.ctx.finishes.settled(p.plan().id);
  await p.settle();
  return r;
};
const picked = async (extra: Record<string, unknown> = {}) => {
  const { start } = await view();
  return { phase_id: start!.phase_id, goal: start!.goal, project_keys: ['AA'], title: 'Apps', max_children: 4, cost_limit_usd: 12, answer_children: false, ...extra };
};
/** phase 1 is done, and phase 2 can start */
const firstDone = async (changes?: Record<number, Record<string, unknown>>) => {
  const id = await p.start(1);
  await p.finish(id, { changes });
  await p.complete(id);
};
const newest = () => s.ctx.orchestrator.list().sort((a, b) => b.session_id - a.session_id)[0];
const everywhere = (id: number) => p.chat(id).join('\n');

describe('what an orchestrator says of a phase', () => {
  let id: number;
  const say = (changes: Record<number, Record<string, unknown>> = {}) => p.agent(id, 'finish', { result: 'x', handover: HANDOVER, look_ahead: p.looks(changes) });
  const refused = async (changes: Record<number, Record<string, unknown>> = {}) => {
    const before = p.plan().version;
    const why = await say(changes).then(() => '', (e: Error) => e.message);
    expect([p.plan().version, p.phase(1).handover, s.ctx.store.orchestration(id)!.phase]).toEqual([before, null, 'run']);
    return why;
  };
  beforeEach(async () => {
    id = await p.start(1);
    await p.w.started(id);
    s.ctx.store.updateSession(id, { sdk_session_id: 'sdk-o' });
    p.steps(id, 'done');
  });

  it('is not taken once for a text that the owner changed after its last message; then it is, for the text it was told', async () => {
    await edit(3, { outline_md: 'Keep the audit table' });
    const why = await refused({ 3: { outline: 'Remove it all' } });
    expect(why).toMatch(/^Phase 3 "Remove the old path" \(id \d+\) changed since you got it\./);
    expect(why).toContain('Outline: Keep the audit table');
    expect(why).not.toContain('Phase 2');
    await say({ 3: { outline: 'Remove it all but the audit table' } });
    expect(p.plan().changes).toMatchObject([{ outline_md: 'Remove it all but the audit table', moved: [] }]);
  });

  it.each<[string, () => unknown]>([
    ['its title', () => edit(3, { title: 'Take away the old path' })],
    ['a note of the owner', () => p.post(`/phases/${p.phase(3).id}/notes`, { text: 'The export reads it' })],
    ['a note of the planning', () => p.rpc('note_phase', { phase: p.phase(3).id, text: 'The export reads it' })],
  ])('that it stays does not count either when it never saw %s', async (_n, change) => {
    await change();
    expect(await refused()).toMatch(/Phase 3 .* changed since you got it/);
    await say();
    expect(p.phase(1).looked.map((x) => x.state)).toEqual(['kept', 'kept']);
  });

  it('counts for a note that it wrote itself', async () => {
    await p.agent(id, 'note_phase', { phase: p.phase(3).id, text: 'The export reads it' });
    await say();
    expect(p.phase(1).handover).toEqual(HANDOVER);
  });

  it('counts for what a message that began its turn told it', async () => {
    p.status(id, 'idle');
    await edit(3, { goal: 'All of it' });
    await s.call('POST', `/sessions/${id}/messages`, { text: 'Go on' });
    await say();
    expect(p.phase(1).handover).toEqual(HANDOVER);
  });

  it('does not count for what a message in the middle of its turn told it: it can have finished before it read that', async () => {
    p.status(id, 'running');
    await edit(3, { goal: 'All of it' });
    await s.call('POST', `/sessions/${id}/messages`, { text: 'Look at phase 3 again' });
    expect(await refused()).toMatch(/Phase 3 .* changed since you got it/);
    await say();
  });

  it('counts for a message that was lost and sent again, as it is then', async () => {
    p.status(id, 'idle');
    await s.call('POST', `/sessions/${id}/messages`, { text: 'Go on' });
    await edit(3, { goal: 'All of it' });
    const worker = s.ctx.store.session(id)!.worker_id!;
    s.ctx.sessions.onWorkerHello(worker, [id, p.sessionId], [], { [id]: 'the one before' });
    expect(everywhere(id)).toContain('Dispatch sent it again');
    await say();
    expect(p.phase(1).handover).toEqual(HANDOVER);
  });

  it('counts for nothing when nobody knows what it was given: a phase that ran before this was kept', async () => {
    s.ctx.store.db.run('UPDATE plan_phases SET given = NULL');
    expect(await refused()).toMatch(/Phase 2 .* changed since you got it[^]*Phase 3 .* changed since you got it/);
    await say();
  });
});

describe('a goal that the owner typed', () => {
  const mine = 'Only the shop, please';
  beforeEach(() => firstDone({ 2: { goal: 'Both apps use the token' } }));

  it('is not used by a later "Create and start", which does not show it; what else was picked is', async () => {
    await answer(false);
    p.world.mergeable = null;
    expect((await again({ start: await picked({ goal: mine }) })).status).toBe(200);
    s.ctx.records.setPhase(p.phase(2).id, { goal: 'Three apps use it' }, 'agent');
    await p.onGitHub('merge', 'aa');
    expect(p.phase(2)).toMatchObject({ status: 'ready', start_note: expect.stringMatching(/Claude changed its goal.*The goal you typed is not used any more: it is in the planning chat/) });
    expect(everywhere(p.sessionId)).toContain(mine);
    expect((await view()).start!.input).toMatchObject({ goal: null, cost_limit_usd: 12 });
    p.world.mergeable = true;
    await p.propose({ items: [], documents: p.proposal().documents.map((d) => ({ ...d, body: `${d.body} More.` })) });
    await p.create({ start: true });
    await p.sync();
    await p.sync();
    expect(newest()).toMatchObject({ title: 'Apps', cost_limit_usd: 12, goal: expect.stringContaining('Three apps use it') });
    expect(newest().goal).not.toContain(mine);
  });

  it('is not used by "Create and start" of Claude either when writing the documents was cut off by a restart', async () => {
    await answer(false);
    p.world.mergeable = null;
    s.ctx.records.keepStart(p.phase(2).id, await picked({ goal: mine }) as never);
    p.world.mergeable = true;
    await p.propose({ items: [], documents: p.proposal().documents.map((d) => ({ ...d, body: `${d.body} More.` })) });
    await p.create({ start: true });
    await p.sync();
    await p.sync();
    expect(newest()).toMatchObject({ title: 'Apps', cost_limit_usd: 12, goal: expect.stringContaining('Phase 2 of 3') });
    expect(everywhere(p.sessionId)).toContain(mine);
  });

  it.each<[string, string, () => Promise<unknown>]>([
    ['edits the phase', 'Three apps use it', () => edit(2, { goal: 'Three apps use it' })],
    ['notes on it', 'Not the admin yet', () => p.post(`/phases/${p.phase(2).id}/notes`, { text: 'Not the admin yet' })],
  ])('gives way when the owner %s while it waits: it starts with the goal of the plan, and says so', async (_n, text, act) => {
    await answer(false);
    p.world.mergeable = null;
    await again({ start: await picked({ goal: mine }) });
    await act();
    p.world.mergeable = true;
    await p.sync();
    await p.sync();
    expect(p.statuses()[1]).toBe('running');
    expect(newest()).toMatchObject({ cost_limit_usd: 12, goal: expect.stringContaining(text) });
    expect(newest().goal).not.toContain(mine);
    expect(everywhere(newest().session_id)).toMatch(/after you typed a goal[^]*Only the shop, please/);
  });

  it('is not lost either when the owner starts the phase at the form, which does not show it any more', async () => {
    await answer(false);
    p.world.mergeable = null;
    await again({ start: await picked({ goal: mine }) });
    await p.post(`/phases/${p.phase(2).id}/later`);
    await edit(2, { goal: 'Three apps use it' });
    expect((await view()).start!.input).toMatchObject({ goal: null, cost_limit_usd: 12 });
    await p.onGitHub('merge', 'aa');
    expect(everywhere(await p.start(2))).toMatch(/after you typed a goal[^]*Only the shop, please/);
  });

  it('stays when the start failed and the phase says the same: Continue uses it', async () => {
    await answer(false);
    let times = 0;
    p.world.trip = (o) => (o === 'pulls.create aa' && !times++ ? 'before' : null);
    await again({ start: await picked({ goal: mine }) });
    expect(p.phase(2).start_note).toBe('Phase 2 did not start by itself. The documents are not written to the end: pulls.create aa failed');
    expect(everywhere(p.sessionId)).not.toContain(mine);
    await p.create({ start: true });
    await p.sync();
    await p.sync();
    expect(newest()).toMatchObject({ goal: mine, cost_limit_usd: 12 });
  });

  it('is in the planning chat when another start takes its place unseen, and is there still when that one is refused', async () => {
    await answer(false);
    p.world.mergeable = null;
    await again({ start: await picked({ goal: mine }) });
    await p.post(`/phases/${p.phase(2).id}/later`);
    const { goal } = p.phase(2);
    await edit(2, { goal: 'Three apps use it' });
    // the form does not show it any more
    const body = { start: await picked() };
    const { cmd } = s.ctx.hub;
    s.ctx.hub.cmd = (() => Promise.reject(new Error('away'))) as never;
    const connected = s.ctx.hub.isConnected;
    s.ctx.hub.isConnected = () => false;
    expect((await again(body)).status).toBe(503);
    s.ctx.hub.cmd = cmd;
    s.ctx.hub.isConnected = connected;
    expect(everywhere(p.sessionId)).not.toContain(mine);
    await edit(2, { goal });
    expect((await view()).start!.input).toMatchObject({ goal: mine });
    await edit(2, { goal: 'Three apps use it' });
    expect((await again({ start: await picked() })).status).toBe(200);
    expect(everywhere(p.sessionId)).toContain(mine);
  });

  it('gives way when the owner accepts a change of the phase while it waits', async () => {
    p.world.mergeable = null;
    await again({ start: await picked({ goal: mine }) });
    await answer(true);
    p.world.mergeable = true;
    await p.sync();
    await p.sync();
    expect(newest()).toMatchObject({ cost_limit_usd: 12, goal: expect.stringContaining('Both apps use the token') });
  });
});

describe('Later while the documents are written', () => {
  beforeEach(() => firstDone());
  const later = () => { s.ctx.phases.putOff(p.phase(2).id); };
  /** press Later in the middle of this operation */
  const during = (op: string) => {
    let times = 0;
    p.world.trip = (o) => {
      if (o === op && !times++) later();
      return null;
    };
    return () => times;
  };

  it.each(['commit_docs aa', 'pulls.create aa'])('starts nothing, then or later, when it comes at %s, and forgets no limit', async (op) => {
    const times = during(op);
    await again({ start: await picked() });
    await p.sync();
    await p.sync();
    expect(times()).toBeGreaterThan(0);
    expect([p.statuses()[1], p.phase(2).start_when_merged, p.plan().proposal, s.ctx.orchestrator.list().length]).toEqual(['ready', false, null, 1]);
    expect((await view()).start!.input).toMatchObject({ cost_limit_usd: 12 });
  });

  it('starts nothing when it comes before the first step', async () => {
    const body = await picked();
    const read = s.ctx.finishes.readReviews.bind(s.ctx.finishes);
    s.ctx.finishes.readReviews = async (...a) => {
      later();
      s.ctx.finishes.readReviews = read;
      return read(...a);
    };
    await again({ start: body });
    await p.sync();
    await p.sync();
    expect([p.statuses()[1], p.plan().proposal]).toEqual(['ready', null]);
  });

  it('starts nothing when it comes with the last look at the reviews', async () => {
    // nothing is left to review: the start would come right after this look
    const { startAfterCreate } = s.ctx.phases;
    let asked = 0;
    s.ctx.finishes.start = (phase, made) => {
      const read = s.ctx.finishes.readReviews.bind(s.ctx.finishes);
      s.ctx.finishes.readReviews = async (...a) => {
        await read(...a);
        for (const pr of p.prs) if (pr.state === 'open') p.unseen('merge', pr.repo);
        await read(...a);
        asked++;
        later();
      };
      return startAfterCreate.call(s.ctx.phases, phase, made);
    };
    p.world.mergeable = null;
    await again({ start: await picked() });
    expect([asked, p.statuses()[1], p.plan().proposal]).toEqual([1, 'ready', null]);
  });

  it('is also the last word when writing them stopped: Continue writes them, and starts nothing', async () => {
    p.world.trip = (o) => (o === 'pulls.create aa' ? 'before' : null);
    await again({ start: await picked() });
    await p.post(`/phases/${p.phase(2).id}/later`);
    expect(p.plan().proposal!.steps.map((x) => x.kind)).toEqual(['documents']);
  });

  it('ends an update of which only the start was left', async () => {
    p.world.mergeable = null;
    s.ctx.finishes.start = () => Promise.reject(new Error('No'));
    await again({ start: await picked() });
    expect(p.plan().proposal!.steps.map((x) => [x.kind, x.state])).toEqual([['documents', 'made'], ['start', 'failed']]);
    await p.post(`/phases/${p.phase(2).id}/later`);
    expect([p.plan().proposal, p.statuses()[1], (await p.inbox()).phases]).toEqual([null, 'ready', []]);
  });

  it('of another phase does not hold it back', async () => {
    p.world.trip = (o) => {
      if (o === 'commit_docs aa') s.ctx.phases.putOff(p.phase(3).id);
      return null;
    };
    await again({ start: await picked() });
    await p.sync();
    await p.sync();
    expect(p.statuses()[1]).toBe('running');
  });

  it('a phase that is dropped meanwhile gets no word that it did not start, whether the documents are written or not', async () => {
    const drop = (op: string, then: 'before' | null) => {
      p.world.trip = (o) => {
        if (o !== op || p.statuses()[1] === 'dropped') return null;
        s.ctx.records.setStatus(p.phase(2).id, 'dropped', { reason: 'No time' });
        return then;
      };
    };
    drop('pulls.create aa', 'before');
    await again({ start: await picked() });
    expect(p.phase(2)).toMatchObject({ status: 'dropped', start_note: null });
    expect(p.pushes('planPhases.notStarted')).toEqual([]);
    // the documents are news all the same
    expect(p.pushes('planPhases.documents')).toHaveLength(1);
    await p.post(`/phases/${p.phase(2).id}/status`, { to: 'outline' });
    await p.post(`/phases/${p.phase(3).id}/status`, { to: 'dropped', reason: 'x' });
    expect(p.statuses()).toEqual(['done', 'ready', 'dropped']);
    drop('pulls.create aa', null);
    s.ctx.finishes.drop(p.plan().proposal!.id);
    await again({ start: await picked() });
    expect([p.phase(2).status, p.phase(2).start_note, p.plan().proposal]).toEqual(['dropped', null, null]);
    expect(p.pushes('planPhases.notStarted')).toEqual([]);
  });

  it('a phase whose orchestration had a limit does not start by itself without one', async () => {
    const id = await p.start(2, { cost_limit_usd: 9 });
    s.ctx.sessions.finish(id, 'stopped');
    await p.settle();
    await p.propose({ items: [], documents: p.proposal().documents.map((d) => ({ ...d, body: `${d.body} More.` })) });
    await p.create({ start: true });
    await p.sync();
    await p.sync();
    expect(newest().session_id).not.toBe(id);
    expect(newest().cost_limit_usd).toBe(9);
  });
});

describe('a plan that is closed while Claude\'s proposal is there', () => {
  const close = async () => {
    for (const n of [2, 3]) await p.post(`/phases/${p.phase(n).id}/status`, { to: 'done' });
    expect(p.plan().state).toBe('closed');
  };
  const more = () => p.propose({ items: [], documents: p.proposal().documents.map((d) => ({ ...d, body: `${d.body} More.` })) });
  beforeEach(() => firstDone());

  it.each(['not begun', 'half made'])('has its documents written over a proposal that is %s, and nothing waits in Needs you then', async (how) => {
    await more();
    if (how === 'half made') {
      p.world.trip = (o) => (o === 'pulls.create aa' ? 'before' : null);
      await p.create();
      p.world.trip = () => null;
      expect(planAttention(p.plan())).toMatch(/stopped halfway/);
    }
    await close();
    expect((await view()).documents_behind).toContain('me/aa');
    expect((await again()).status).toBe(200);
    expect([(await view()).documents_behind, p.plan().proposal, planAttention(p.plan())]).toEqual([[], null, null]);
    expect(everywhere(p.sessionId)).toContain("Put away Claude's proposal to finish");
  });

  it('on an open plan only an old one gives way', async () => {
    await more();
    expect((await again()).status).toBe(409);
    await edit(3, { goal: 'All of it' });
    expect((await again()).status).toBe(200);
  });

  it('says in Needs you what stopped, and one push does when the planning is over too', async () => {
    await close();
    await p.complete(p.sessionId);
    p.world.trip = (o) => (o === 'pulls.create aa' ? 'before' : null);
    await again();
    expect(p.pushes('planPhases.documents')).toMatchObject([{ title: 'Shared sign-in: the documents are not written', body: 'pulls.create aa failed', url: `/plans/${p.plan().id}` }]);
  });

  it('one push also for an update that a restart of the server cut off, once', async () => {
    await close();
    const id = p.plan().id;
    p.world.trip = (o) => (o === 'pulls.create aa' ? 'before' : null);
    await again();
    s.ctx.notifier.sent.length = 0;
    // the restart forgets what only the memory held: the step is still waiting
    s.ctx.store.db.run("UPDATE plan_finish_steps SET state = 'waiting', error = NULL WHERE state = 'failed'");
    s.ctx.phases.resume();
    s.ctx.phases.resume();
    await p.settle();
    expect(p.pushes('planPhases.documents')).toMatchObject([{ url: `/plans/${id}` }]);
    expect(p.plan().proposal!.steps).toMatchObject([{ state: 'failed', error: expect.stringMatching(/restarted/) }]);
  });
});

it('merging a phase into one with a change that waits ends that change, and the chat says so', async () => {
  const id = await p.start(1);
  await p.finish(id, { changes: { 3: { outline: 'Only the code' } } });
  await p.rpc('propose_phase_removal', { phase: p.phase(2).id, into: p.phase(3).id, reason: 'One step' });
  expect((await s.call('POST', `/phase-removals/${p.plan().removal!.id}`, { accept: true })).status).toBe(200);
  expect(p.plan().changes).toEqual([]);
  expect(p.phase(3).outline_md).toMatch(/Remove the code and its tables[^]*From "Move both apps"/);
  expect(everywhere(p.sessionId)).toContain("Claude's change to phase 3 was not answered, and is gone: the phase says more now.");
  // it was not the owner's no
  expect(p.phase(1).looked.map((x) => x.state)).toEqual(['kept', 'lapsed']);
});

it('a change of a phase that is dropped before it was answered is not one that the owner declined', async () => {
  await firstDone({ 3: { outline: 'Only the code' } });
  await p.post(`/phases/${p.phase(3).id}/status`, { to: 'dropped', reason: 'No time' });
  expect(p.phase(1).looked.at(-1)!.state).toBe('lapsed');
});

describe('a phase that finished, and that a question opened again', () => {
  let id: number;
  beforeEach(async () => {
    id = await p.start(1);
    await p.finish(id);
    s.ctx.store.updateSession(id, { sdk_session_id: 'sdk-o' });
    await s.call('POST', `/sessions/${id}/messages`, { text: 'Which token is it?' });
  });
  const got = () => p.w.got.filter((m) => m.t === 'send' && m.session_id === id).at(-1)!.text!;

  it('tells its orchestrator to finish again, with this message and those after it, until it did', async () => {
    const line = /You had finished this phase, and it is open again\. .*call `finish` again/;
    await p.settle();
    expect(got()).toMatch(line);
    expect(everywhere(id)).toContain("Opened again by the owner's message. Phase 1 is not done until it finishes again.");
    p.status(id, 'idle');
    await s.call('POST', `/sessions/${id}/messages`, { text: 'And which key?' });
    await p.settle();
    expect(got()).toMatch(line);
  });

  it('does not say so while a step of its plan still has to run', async () => {
    p.status(id, 'idle');
    for (const state of ['pending', 'running', 'review'] as const) {
      p.steps(id, 'done', state);
      await s.call('POST', `/sessions/${id}/messages`, { text: `Now ${state}` });
      await p.settle();
      expect(got()).toContain(`Now ${state}`);
      expect(got()).not.toContain('You had finished this phase');
      p.status(id, 'idle');
    }
    p.steps(id, 'done', 'failed', 'skipped');
    await s.call('POST', `/sessions/${id}/messages`, { text: 'And now?' });
    await p.settle();
    expect(got()).toContain('You had finished this phase');
  });

  it('stopped and started again begins anew: the new orchestrator had finished nothing, and is told what the old one said', async () => {
    s.ctx.store.db.run('UPDATE plan_phases SET handover = ? WHERE id = ?', JSON.stringify({ ...HANDOVER, left: 'The page for a forgotten password' }), p.phase(1).id);
    s.ctx.sessions.finish(id, 'stopped');
    await p.settle();
    const { goal } = (await view()).start!;
    expect(goal).toContain('An orchestration of this phase was stopped after it had finished once. It said:\n- What was built: The service\n- What differs from the plan: No tables\n- What you must know: Use the token\n- What it left undone: The page for a forgotten password');
    const second = await p.start(1, { goal });
    const text = (await p.w.started(second))!.prompt;
    expect(text).toContain('was stopped after it had finished once');
    expect(text).not.toContain('You had finished this phase');
    expect(p.phase(1).handover).toBeNull();
    // the goal of the phase itself has no such part for one that never finished
    s.ctx.sessions.finish(second, 'stopped');
    await p.settle();
    expect((await view()).start!.goal).not.toContain('was stopped after it had finished once');
    // a worker of before gives no handover: what the first one left is not what this one left
    const third = await p.start(1);
    p.steps(third, 'done');
    s.ctx.sessions.workerCan = () => false;
    await p.agent(third, 'finish', { result: 'x' });
    expect(p.phase(1).ended).toMatchObject({ met: true });
  });

  it('its changes that wait can be answered after that, and the next finish takes their place', async () => {
    p.status(id, 'idle');
    await p.finish(id, { changes: { 2: { outline: 'Two' }, 3: { outline: 'Three' } } });
    await s.call('POST', `/sessions/${id}/messages`, { text: 'Which key is it?' });
    s.ctx.sessions.finish(id, 'stopped');
    await p.settle();
    const second = await p.start(1);
    expect(p.plan().changes).toHaveLength(2);
    await answer(true);
    expect(p.phase(2).outline_md).toBe('Two');
    const say = () => p.finish(second, { changes: { 3: { outline: 'Third' } } });
    await expect(say()).rejects.toThrow(/Phase 2 .* changed since you got it/);
    await say();
    expect(p.plan().changes).toMatchObject([{ outline_md: 'Third' }]);
  });

  it('says why it is ready again when it is stopped then', async () => {
    s.ctx.sessions.finish(id, 'stopped');
    await p.settle();
    expect(p.phase(1)).toMatchObject({ status: 'ready', next_up: false, start_note: 'Its orchestration was stopped before the phase was done, so phase 1 is ready again. Start it again, or mark it done when nothing is left of it.' });
    // gone with the next start
    await p.start(1);
    expect(p.phase(1).start_note).toBeNull();
  });
});

describe('a change that the owner declined', () => {
  let id: number;
  const change = { 3: { outline: 'Only the code' } };
  beforeEach(async () => {
    id = await p.start(1);
    await p.finish(id, { changes: change });
    s.ctx.store.updateSession(id, { sdk_session_id: 'sdk-o' });
    await answer(false);
    await s.call('POST', `/sessions/${id}/messages`, { text: 'Which token is it?' });
    await p.settle();
  });

  it('is in the plan that the agents get', () => {
    const text = p.w.got.filter((m) => m.t === 'send' && m.session_id === id).at(-1)!.text!;
    expect(text).toContain('  The owner kept this phase as it was when this change of it was proposed (outline): It turned out otherwise');
    expect(text.split('The owner kept this phase as it was')).toHaveLength(2);
  });

  it('is not asked again while the phase says the same; the look says that they declined it', async () => {
    await p.finish(id, { changes: change });
    expect([p.plan().changes, p.phase(1).looked.at(-1)!.state]).toEqual([[], 'declined']);
    // said twice, it stands in the plan once
    expect(s.ctx.records.text(p.plan()).split('The owner kept this phase as it was')).toHaveLength(2);
  });

  it.each<[string, () => Promise<unknown>, typeof change]>([
    ['another change', async () => {}, { 3: { outline: 'The code, not the tables' } }],
    ['the same one once the owner changed the phase', () => edit(3, { goal: 'All of it' }), change],
    ['the same one once the owner noted on it', () => p.post(`/phases/${p.phase(3).id}/notes`, { text: 'Think again' }), change],
  ])('does not hold back %s', async (_n, act, now) => {
    await act();
    await p.finish(id, { changes: now }).catch(() => p.finish(id, { changes: now }));
    expect(p.plan().changes).toHaveLength(1);
  });
});

it('one plan that cannot be put right at a server start does not hold up the server', () => {
  s.ctx.finishes.cutOff = () => { throw new Error('No'); };
  expect(() => s.ctx.phases.resume()).not.toThrow();
});

describe('a phase that was brought back in front of one that started', () => {
  let id: number;
  beforeEach(async () => {
    await p.post(`/phases/${p.phase(1).id}/status`, { to: 'dropped', reason: 'Not now' });
    id = await p.start(2);
    await p.post(`/phases/${p.phase(1).id}/status`, { to: 'outline' });
    expect(p.statuses()).toEqual(['outline', 'running', 'outline']);
  });

  it('does not stand in the way of a new phase, by the owner or by Claude', async () => {
    expect((await p.post('/phases', { title: 'One more' })).status).toBe(200);
    await p.rpc('set_phases', { phases: [...p.plan().phases.map((x) => ({ id: x.id })), { title: 'And one' }] });
    expect(p.plan().phases.map((x: PlanPhase) => x.title).slice(3)).toEqual(['One more', 'And one']);
    // a new one still comes after what started
    await expect(p.rpc('set_phases', { phases: [{ title: 'First' }, ...p.plan().phases.map((x) => ({ id: x.id }))] })).rejects.toThrow(/Phase \d has started/);
  });

  it('nor of moving the rest to a new phase, also when that one is worked on itself', async () => {
    await p.finish(id, { handover: { left: 'The second app' } });
    expect((await p.post(`/phases/${p.phase(2).id}/end`, { how: 'move', into: null })).status).toBe(200);
    expect(p.plan().phases.map((x) => [x.title, x.status])).toEqual([['Sign-in service', 'outline'], ['Move both apps', 'done'], ['Left over from phase 2', 'ready'], ['Remove the old path', 'outline']]);
    // the first one, its turn at last, has one behind it that is done
    for (const n of [3, 4]) await p.post(`/phases/${p.phase(n).id}/status`, { to: 'done' });
    const first = await p.start(1);
    await p.finish(first, { handover: { left: 'The page' } });
    expect((await p.post(`/phases/${p.phase(1).id}/end`, { how: 'move', into: null })).status).toBe(200);
    expect(p.plan().phases.at(-1)).toMatchObject({ title: 'Left over from phase 1', status: 'ready', position: 5 });
  });
});

describe('the goal of the next phase', () => {
  const goal = async () => (await view()).start!.goal;
  const left = async (body: Record<string, unknown>) => {
    const id = await p.start(1);
    await p.finish(id, { handover: { left: 'The page for a forgotten password' } });
    expect((await p.post(`/phases/${p.phase(1).id}/end`, body)).status).toBe(200);
    return goal();
  };

  it('names what the phase before it left undone', async () => {
    expect(await left({ how: 'done' })).toContain('- What it left undone: The page for a forgotten password');
  });

  it('says where it went when the owner moved it', async () => {
    expect(await left({ how: 'move', into: p.phase(3).id })).toContain('- What it left undone: Moved to the phase "Remove the old path":\nThe page for a forgotten password');
  });
});
