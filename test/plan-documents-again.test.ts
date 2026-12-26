// DISP-317: between two phases Dispatch writes the plan's documents again by itself: from its record, with no agent,
// and "Update the documents and start" starts the next phase once they are merged, with what its owner picked.
import { afterEach, describe, expect, it } from 'vitest';
import type { Plan } from '../src/shared/types.ts';
import { startServer } from './helpers.ts';
import { phased } from './phase-helpers.ts';
import type { Server } from './plan-helpers.ts';

let s: Server;
let p: Awaited<ReturnType<typeof phased>>;
afterEach(async () => {
  await p.w.close();
  await s.app.close();
});
/** phase 1 is done with a handover: the main document does not say so yet */
const setup = async () => {
  s = await startServer();
  p = await phased(s);
  const id = await p.start(1);
  await p.finish(id);
  await p.complete(id);
  p.ops.length = 0;
};
const view = async () => (await s.call('GET', `/plan-records/${p.plan().id}`)).data as Plan;
const again = async (body: Record<string, unknown> = {}) => {
  const r = await p.post('/documents', body);
  await s.ctx.finishes.settled(p.plan().id);
  await p.settle();
  return r;
};
/** what the owner picks in the form of the phase that is ready */
const PICKED = { title: 'Apps', max_children: 4, cost_limit_usd: 12, answer_children: false, model: 'sonnet' };
const picked = async (extra: Record<string, unknown> = {}) => {
  const { start } = await view();
  return { phase_id: start!.phase_id, goal: start!.goal, project_keys: ['AA'], ...PICKED, ...extra };
};
const newest = () => s.ctx.orchestrator.list().sort((a, b) => b.session_id - a.session_id)[0];
const started = () => {
  const o = newest();
  expect(o).toMatchObject({ title: 'Apps', max_children: 4, cost_limit_usd: 12, answer_children: false, project_keys: ['AA'] });
  expect(s.ctx.store.session(o.session_id)!.options.model).toBe('sonnet');
  return o;
};
const main = () => [...p.branches].filter(([k]) => k.startsWith('aa@')).map(([, b]) => [...b.files.values()][0]);
const restart = async () => {
  s.ctx.phases.resume();
  await p.settle();
};

describe('Update the documents', () => {
  it('writes what the plan says now in the repos that are behind, for review, and asks no agent', async () => {
    await setup();
    expect((await view()).documents_behind).toEqual(['me/aa']);
    const chat = p.chat(p.sessionId).length;
    expect((await again()).status).toBe(200);
    expect(p.ops.filter((x) => x.startsWith('commit_docs') || x.startsWith('pulls.create') || x.startsWith('item'))).toEqual(['commit_docs aa', 'pulls.create aa']);
    expect(main().at(-1)).toMatch(/The main plan\.[^]*### 1\. Sign-in service \(done\)[^]*\*\*What was built:\*\* The service/);
    expect([(await view()).documents_behind, p.plan().proposal, p.statuses()]).toEqual([[], null, ['done', 'ready', 'outline']]);
    expect(p.chat(p.sessionId).slice(chat)).toEqual(["Dispatch wrote the plan's documents again: 1 to review"]);
    expect(s.ctx.store.session(p.sessionId)!.status).toBe('idle');
    // nothing merges it by itself: no phase waits for it
    await p.sync();
    expect(p.prs.at(-1)!.state).toBe('open');
  });

  it('is refused when nothing is behind, and while Claude\'s proposal or Dispatch\'s own work is there', async () => {
    await setup();
    await p.propose({ items: [] });
    expect(await again()).toMatchObject({ status: 409, data: { error: "Claude's proposal is not answered yet: create it, or put it away." } });
    await s.call('DELETE', `/plan-finishes/${p.plan().proposal!.id}`);
    const answers = await Promise.all([p.post('/documents'), p.post('/documents')]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    await s.ctx.finishes.settled(p.plan().id);
    expect(p.ops.filter((x) => x === 'pulls.create aa')).toHaveLength(1);
    expect(await again()).toMatchObject({ status: 409, data: { error: 'The documents say what the plan says: there is nothing to update.' } });
    expect(await again({ version: 1 })).toMatchObject({ status: 409, data: { error: expect.stringMatching(/plan changed/) } });
  });

  it('that cannot be done now leaves nothing behind', async () => {
    await setup();
    const body = { start: await picked() };
    await p.w.close();
    expect(await again(body)).toMatchObject({ status: 503 });
    expect([p.plan().proposal, (await view()).start!.input, (await view()).documents_behind]).toEqual([null, null, ['me/aa']]);
  });

  it('leaves out a repo that is not in Dispatch any more', async () => {
    await setup();
    const bb = s.ctx.store.repos(s.ctx.store.projectByKey('BB')!.id)[0];
    s.ctx.store.db.run('DELETE FROM repos WHERE id = ?', bb.id);
    expect((await again()).status).toBe(200);
    expect(main().at(-1)).not.toContain('me/bb');
    expect((await view()).documents_behind).toEqual([]);
  });

  it('of a plan that is closed: the last phase is in them too, also when it stopped and the plan has moved since', async () => {
    await setup();
    for (const n of [2, 3]) await p.post(`/phases/${p.phase(n).id}/status`, { to: 'done' });
    expect(await view()).toMatchObject({ state: 'closed', start: null, documents_behind: ['me/aa'] });
    p.world.trip = (o) => (o === 'pulls.create aa' ? 'before' : null);
    await again();
    expect(p.plan().proposal!.steps).toMatchObject([{ state: 'failed' }]);
    await p.post(`/phases/${p.phase(3).id}/notes`, { text: 'Tell the others' });
    p.world.trip = () => null;
    // it cannot go on as it was; pressed again it is written as the plan is now
    expect((await again()).status).toBe(200);
    expect([p.plan().state, p.plan().proposal, (await view()).documents_behind]).toEqual(['closed', null, []]);
    expect(main().at(-1)).toMatch(/### 3\. Remove the old path \(done\)[^]*Tell the others/);
    expect(p.prs.filter((x) => x.repo === 'aa' && x.state === 'open')).toHaveLength(1);
  });
});

describe('Update the documents and start', () => {
  it('starts once they are merged, with what the owner picked, also after a restart', async () => {
    await setup();
    p.world.mergeable = null;
    expect((await again({ start: await picked() })).status).toBe(200);
    expect([p.phase(2).status, p.phase(2).start_when_merged, p.prs.at(-1)!.state]).toEqual(['ready', true, 'open']);
    await restart();
    p.world.mergeable = true;
    await p.sync();
    await p.sync();
    expect([p.statuses(), p.prs.at(-1)!.state]).toEqual([['done', 'running', 'outline'], 'closed']);
    // the goal is made again: the documents are at their new place
    const { goal } = started();
    for (const t of ['Phase 2 of 3', '- What was built: The service', '/me/aa/blob/main/docs/plans/', '/me/bb/blob/main/docs/plans/']) expect(goal).toContain(t);
    // used once
    s.ctx.sessions.finish(newest().session_id, 'stopped');
    await p.settle();
    expect((await view()).start).toMatchObject({ input: null });
  });

  it('keeps a goal that the owner changed in the form', async () => {
    await setup();
    await again({ start: await picked({ goal: 'My own words' }) });
    await p.sync();
    expect(started().goal).toBe('My own words');
  });

  it.each(['commit_docs aa', 'pulls.list aa', 'pulls.create aa'].flatMap((op) => [[op, 'before'], [op, 'after']] as const))('that stops at %s (%s its work) starts nothing; Continue makes nothing twice and keeps what was picked', async (op, at) => {
    await setup();
    let times = 0;
    p.world.trip = (o) => (o === op && !times++ ? at : null);
    await again({ start: await picked() });
    expect(times).toBe(1);
    expect(p.plan().proposal!.steps.map((x) => [x.kind, x.state])).toEqual([['documents', 'failed'], ['start', 'waiting']]);
    await restart();
    await p.sync();
    expect([p.statuses()[1], p.phase(2).start_when_merged]).toEqual(['ready', false]);
    // whoever closed the page hears of it, once
    const why = `The documents are not written to the end: ${op} ${at === 'before' ? 'failed' : 'lost'}`;
    expect(p.phase(2).start_note).toBe(`Phase 2 did not start by itself. ${why}`);
    expect(p.pushes('planPhases.notStarted')).toMatchObject([{ body: why }]);
    expect((await p.inbox()).phases).toMatchObject([{ kind: 'next', position: 2, note: p.phase(2).start_note }]);
    await p.create({ start: true });
    await p.sync();
    await p.sync();
    expect(p.statuses()).toEqual(['done', 'running', 'outline']);
    started();
    expect([p.prs.filter((x) => x.repo === 'aa').length, s.ctx.orchestrator.list().length]).toEqual([2, 2]);
  });

  it('when the start itself fails, says why, and starts with what was picked at the next try', async () => {
    await setup();
    const start = s.ctx.orchestrator.start.bind(s.ctx.orchestrator);
    s.ctx.orchestrator.start = () => { throw new Error('No worker is free'); };
    await again({ start: await picked() });
    await p.sync();
    expect(p.phase(2)).toMatchObject({ status: 'ready', start_note: 'Phase 2 did not start by itself. No worker is free' });
    s.ctx.orchestrator.start = start;
    // the form has it again
    expect((await view()).start!.input).toMatchObject(PICKED);
    await p.propose({ items: [], documents: p.proposal().documents.map((d) => ({ ...d, body: `${d.body} More.` })) });
    await p.create({ start: true });
    await p.sync();
    started();
  });

  it('when the review is closed: the phase does not start, the plan says why, and it can be done again', async () => {
    await setup();
    p.world.mergeable = null;
    await again({ start: await picked() });
    await p.onGitHub('close', 'aa');
    expect(p.phase(2)).toMatchObject({ status: 'ready', start_when_merged: false, start_note: expect.stringMatching(/was closed without a merge/) });
    const { start, documents_behind } = await view();
    expect([documents_behind, start!.input]).toEqual([['me/aa'], expect.objectContaining(PICKED)]);
    p.world.mergeable = true;
    await again({ start: await picked() });
    await p.sync();
    started();
  });

  it('what was picked stays with Later, for the next start; it starts nothing', async () => {
    await setup();
    p.world.mergeable = null;
    await again({ start: await picked() });
    await p.post(`/phases/${p.phase(2).id}/later`);
    expect((await view()).start!.input).toMatchObject({ cost_limit_usd: 12 });
    await p.onGitHub('merge', 'aa');
    expect(p.statuses()[1]).toBe('ready');
  });

  it('is refused for a phase that cannot start, and makes nothing', async () => {
    await setup();
    const start = await picked();
    expect(await again({ start: { ...start, phase_id: p.phase(3).id } })).toMatchObject({ status: 409, data: { error: expect.stringMatching(/Phase 3 is an outline/) } });
    expect(await again({ start: { ...start, project_keys: ['ZZ'] } })).toMatchObject({ status: 400, data: { error: 'Unknown project ZZ' } });
    expect([p.ops, p.plan().proposal]).toEqual([[], null]);
  });
});
