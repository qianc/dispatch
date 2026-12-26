// DISP-317: a phase ends when its orchestration is completed with its goal met, or as its owner chooses.
import { afterEach, describe, expect, it } from 'vitest';
import { startServer } from './helpers.ts';
import { phased } from './phase-helpers.ts';
import type { Server } from './plan-helpers.ts';

type World = Awaited<ReturnType<typeof phased>>;
let s: Server;
let p: World;
const setup = async () => {
  s = await startServer();
  p = await phased(s);
};
afterEach(async () => {
  await p.w.close();
  await s.app.close();
});

const end = (n: number, body: Record<string, unknown>) => p.post(`/phases/${p.phase(n).id}/end`, body);
const session = (id: number) => s.ctx.store.session(id)!.status;
const ready = () => p.pushes('planPhases.ready');
const cards = async () => (await p.inbox()).phases.map((x) => [x.kind, x.position]);
/** a server that starts again: what it was told while it was down is lost */
const restart = async () => {
  s.ctx.phases.resume();
  await p.settle();
};
const LEFT = { left: 'The second app still uses the old path' };

describe('with its goal met', () => {
  it.each([
    ['the orchestration is completed', (id: number) => p.complete(id)],
    ['the phase is marked done', () => end(1, { how: 'done' })],
    ['it is marked done by a page that was open since before the update', () => p.post(`/phases/${p.phase(1).id}/status`, { to: 'done' })],
  ])('it is done, its session completed and the next one ready with one push, once %s', async (_n, act) => {
    await setup();
    const id = await p.start(1);
    await p.finish(id);
    expect([p.statuses()[0], ready().length]).toEqual(['running', 0]);
    expect((await act(id)).status).toBe(200);
    expect([p.statuses(), session(id)]).toEqual([['done', 'ready', 'outline'], 'completed']);
    expect(ready()).toMatchObject([{ body: `Phase 2 is ready: ${p.phase(2).title}` }]);
    // the other one after it, and a restart, change nothing
    await p.complete(id);
    expect((await end(1, { how: 'done' })).status).toBe(409);
    await restart();
    expect([p.statuses(), ready().length, await cards()]).toEqual([['done', 'ready', 'outline'], 1, [['next', 2]]]);
  });

  it('says how many changes wait for the owner', async () => {
    await setup();
    const id = await p.start(1);
    await p.finish(id, { changes: { 2: { goal: 'Both apps use the token' }, 3: { goal: 'It is gone everywhere' } } });
    await p.complete(id);
    expect(ready()).toMatchObject([{ body: `Phase 2 is ready: ${p.phase(2).title}. Claude proposes 2 changes.` }]);
    expect((await p.inbox()).phases).toMatchObject([{ kind: 'next', position: 2, changes: 2 }]);
    // and its own page
    expect((await s.call('GET', `/sessions/${id}`)).data.phase_of).toMatchObject({ position: 1, changes: 2 });
    await s.call('POST', `/phase-changes/${p.plan().changes[0].id}`, { accept: false, version: p.plan().version });
    expect((await p.inbox()).phases).toMatchObject([{ kind: 'next', position: 2, changes: 1 }]);
  });

  it('is found after a restart between the two', async () => {
    await setup();
    const id = await p.start(1);
    await p.finish(id);
    s.ctx.phases.stop();
    await p.complete(id);
    expect(p.statuses()[0]).toBe('running');
    await restart();
    expect([p.statuses()[0], ready().length]).toEqual(['done', 1]);
  });

  it('is also done when the finished session was stopped; one that failed at its last words stays in Needs you', async () => {
    await setup();
    const a = await p.start(1);
    await p.finish(a);
    await s.call('POST', `/sessions/${a}/finish`, { status: 'stopped' });
    await p.settle();
    expect(p.statuses()).toEqual(['done', 'ready', 'outline']);
    const b = await p.start(2);
    await p.finish(b);
    p.status(b, 'failed');
    await p.settle();
    expect(p.statuses()[1]).toBe('running');
    expect(((await s.call('GET', '/inbox')).data.failed as { id: number }[]).map((x) => x.id)).toEqual([b]);
    expect((await end(2, { how: 'done' })).status).toBe(200);
    expect(p.statuses()).toEqual(['done', 'done', 'ready']);
  });

  it('has nothing left to go on with or to move', async () => {
    await setup();
    const id = await p.start(1);
    await p.finish(id);
    for (const body of [{ how: 'go_on' }, { how: 'move', into: p.phase(2).id }]) expect(await end(1, body)).toMatchObject({ status: 409, data: { error: expect.stringMatching(/Nothing is left of phase 1/) } });
  });

  it('goes on as an ordinary orchestration when its owner writes to it later: the phase stays done, and the next one runs', async () => {
    await setup();
    const id = await p.start(1);
    await p.finish(id);
    await p.complete(id);
    const second = await p.start(2);
    const handover = p.phase(1).handover;
    expect((await s.call('POST', `/sessions/${id}/messages`, { text: 'One thing more' })).status).toBe(200);
    await p.settle();
    expect([s.ctx.store.orchestration(id)!.phase, p.statuses()]).toEqual(['run', ['done', 'running', 'outline']]);
    await p.agent(id, 'finish', { result: 'That too' });
    p.status(id, 'idle');
    await p.settle();
    expect((await p.inbox()).idle.find((x) => x.id === id)!.attention.text).toBe('Finished. Read its summary, then mark it complete.');
    await p.complete(id);
    expect([p.statuses(), p.phase(1).handover, p.phase(2).orchestration_id, ready().length]).toEqual([['done', 'running', 'outline'], handover, second, 1]);
  });
});

describe('with its goal not met', () => {
  const unmet = async (o: Parameters<World['finish']>[1] = { handover: LEFT }) => {
    await setup();
    const id = await p.start(1);
    await p.finish(id, o);
    return id;
  };

  it('stays, also when its owner completes the orchestration and forgets the plan: it is in Needs you', async () => {
    const id = await unmet();
    // while the session is open its own card is there, and says where the choice is
    expect(await cards()).toEqual([]);
    expect((await p.inbox()).idle.find((x) => x.id === id)!.attention.text).toBe('Finished, but the goal is not fully met: something is left to do. Read its summary, then choose on its plan what happens with phase 1.');
    await p.complete(id);
    await restart();
    expect([p.statuses(), await cards(), ready().length]).toEqual([['running', 'outline', 'outline'], [['choose', 1]], 0]);
    // Later does not take it away: that would be the last word of it
    await s.call('POST', `/plan-records/${p.plan().id}/phases/${p.phase(1).id}/later`, {});
    expect(await cards()).toEqual([['choose', 1]]);
  });

  it.each([['open', false], ['completed', true]])('goes on with what is left, from a session that is %s', async (_n, completed) => {
    const id = await unmet();
    if (completed) await p.complete(id);
    s.ctx.store.updateSession(id, { sdk_session_id: 'sdk-o' });
    expect((await end(1, { how: 'go_on' })).status).toBe(200);
    expect([p.statuses()[0], p.phase(1).ended, s.ctx.store.orchestration(id)!.phase, await cards()]).toEqual(['running', null, 'run', []]);
    expect(p.chat(id)).toContain(`Go on with this phase. What is left:\n\n${LEFT.left}\n\nPlan it with set_plan, and finish again.`);
    // a second press is not a second message
    expect((await end(1, { how: 'go_on' })).status).toBe(409);
    await p.finish(id);
    await p.complete(id);
    expect([p.statuses()[0], p.phase(1).handover!.left]).toEqual(['done', '']);
  });

  it('goes on with the steps that did not get done, when it left no handover', async () => {
    await setup();
    const id = await p.start(1);
    p.steps(id, 'done', 'failed');
    s.ctx.store.updateOrchestration(id, { phase: 'done' });
    s.ctx.store.updateSession(id, { status: 'idle', sdk_session_id: 'sdk-o' });
    expect((await end(1, { how: 'go_on' })).status).toBe(200);
    expect(p.chat(id)).toContain('Go on with this phase. What is left:\n\nStep 2 failed.\n\nPlan it with set_plan, and finish again.');
  });

  it('moves the rest to a later phase, with the items that are not done', async () => {
    const id = await unmet();
    const [a, b] = p.phase(1).item_ids;
    s.ctx.store.updateItem(a, { status: 'done' });
    expect((await end(1, { how: 'move', into: p.phase(3).id })).status).toBe(200);
    expect([p.statuses(), session(id), ready().length]).toEqual([['done', 'ready', 'outline'], 'completed', 1]);
    expect(p.phase(3).notes.map((n) => [n.text, n.done])).toEqual([[`Left over from phase 1:\n${LEFT.left}`, false]]);
    expect([p.phase(1).item_ids, p.phase(3).item_ids]).toEqual([[a], [b]]);
    expect(p.phase(1).handover!.left).toBe(`Moved to the phase "Remove the old path":\n${LEFT.left}`);
  });

  it('moves the rest to a new phase right after it, which is the next one', async () => {
    await unmet();
    const items = p.phase(1).item_ids;
    expect((await end(1, { how: 'move', into: null })).status).toBe(200);
    expect(p.plan().phases.map((x) => [x.position, x.status])).toEqual([[1, 'done'], [2, 'ready'], [3, 'outline'], [4, 'outline']]);
    expect(p.phase(2)).toMatchObject({ title: 'Left over from phase 1', outline_md: LEFT.left, item_ids: items });
    expect(ready()).toMatchObject([{ body: 'Phase 2 is ready: Left over from phase 1' }]);
  });

  it('is called done, and what is left stays in its handover', async () => {
    const id = await unmet();
    await p.complete(id);
    expect((await end(1, { how: 'done' })).status).toBe(200);
    expect([p.statuses(), p.phase(1).handover!.left, await cards()]).toEqual([['done', 'ready', 'outline'], LEFT.left, [['next', 2]]]);
  });

  it('moves nothing to a phase that is not there to do it any more, and stays as it is', async () => {
    const id = await unmet();
    s.ctx.records.setStatus(p.phase(3).id, 'dropped', { reason: 'No need' });
    const before = p.plan();
    expect(await end(1, { how: 'move', into: p.phase(3).id })).toMatchObject({ status: 409, data: { error: 'Phase 3 is dropped: move it to a phase that has not started.' } });
    expect(await end(1, { how: 'move', into: p.phase(1).id })).toMatchObject({ status: 409 });
    expect(await end(1, { how: 'move', into: 9999 })).toMatchObject({ status: 400 });
    // one who saw the plan before that
    expect(await end(1, { how: 'move', into: p.phase(3).id, version: before.version - 1 })).toMatchObject({ status: 409, data: { error: expect.stringMatching(/plan changed/) } });
    expect(await end(1, { how: 'move' })).toMatchObject({ status: 400 });
    expect([p.plan(), session(id)]).toEqual([before, 'idle']);
  });
});

it('nothing of it while the orchestration works; one that was stopped makes the phase ready again', async () => {
  await setup();
  const id = await p.start(1);
  for (const body of [{ how: 'done' }, { how: 'go_on' }, { how: 'move', into: null }]) expect(await end(1, body)).toMatchObject({ status: 409, data: { error: expect.stringMatching(/still works on it/) } });
  expect(await end(2, { how: 'done' })).toMatchObject({ status: 409, data: { error: expect.stringMatching(/Phase 2 is an outline/) } });
  s.ctx.sessions.finish(id, 'completed');
  await p.settle();
  expect([p.statuses(), await cards(), ready().length]).toEqual([['ready', 'outline', 'outline'], [], 0]);
});

it('a phase that comes to a plan whose others are all over is the next one', async () => {
  await setup();
  for (const n of [1, 2, 3]) await p.post(`/phases/${p.phase(n).id}/status`, { to: 'dropped', reason: 'No need' });
  expect(p.plan().state).toBe('closed');
  await p.post(`/phases/${p.phase(2).id}/status`, { to: 'outline' });
  expect(p.statuses()).toEqual(['dropped', 'ready', 'dropped']);
  await p.post(`/phases/${p.phase(2).id}/status`, { to: 'done' });
  expect((await p.post('/phases', { title: 'One more' })).status).toBe(200);
  expect(p.statuses()).toEqual(['dropped', 'done', 'dropped', 'ready']);
  expect(ready()).toMatchObject([{ body: 'Phase 4 is ready: One more' }]);
});
