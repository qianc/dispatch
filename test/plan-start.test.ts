// DISP-317: a phase starts as an orchestration, once the plan's documents are merged; it ends when the
// owner says so, and the next one is then in Needs you. Nothing starts twice, and no phase is forgotten.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { itemInput, type Orchestration, type Plan } from '../src/shared/types.ts';
import { as, startMultiUser, startServer } from './helpers.ts';
import { phased } from './phase-helpers.ts';
import { planWorld, type Server } from './plan-helpers.ts';

type World = Awaited<ReturnType<typeof planWorld>>;
let s: Server;
let p: World;
afterEach(async () => {
  await p.w.close();
  await s.app.close();
});
/** A plan of three phases, finished: its documents to review, its items made, phase 1 ready. */
const setup = async (o: { headers?: Record<string, string>; merged?: boolean; start?: boolean; mergeable?: boolean | null } = {}, server = startServer) => {
  s = await server();
  p = await planWorld(s, { headers: o.headers });
  if (o.mergeable !== undefined) p.world.mergeable = o.mergeable;
  await p.phases();
  s.ctx.records.addPhase(p.plan().id, { title: 'Remove the old path', goal: '', outline_md: '', done_when: '' }, 'owner');
  await p.propose();
  const r = await p.create({ start: !!o.start });
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  await p.settle();
  if (o.merged) for (const repo of ['aa', 'bb']) await p.onGitHub('merge', repo);
  return p;
};
const phase = (n: number) => p.plan().phases[n - 1];
const statuses = () => p.plan().phases.map((x) => x.status);
const orchestrations = () => s.ctx.orchestrator.list();
const view = async (headers?: Record<string, string>) => (await s.call('GET', `/plan-records/${p.plan().id}`, undefined, headers)).data as Plan;
const start = async (n = 1, extra: Record<string, unknown> = {}, headers?: Record<string, string>) => s.call('POST', '/orchestrations', { phase_id: phase(n).id, title: 'Phase', goal: 'Do it', project_keys: ['AA', 'BB'], ...extra }, headers);
const status = (n: number, to: string, extra = {}) => s.call('POST', `/plan-records/${p.plan().id}/phases/${phase(n).id}/status`, { to, version: p.plan().version, ...extra });
const pushes = (source: string) => s.ctx.notifier.sent.filter((x) => x.source === source);
const nextUp = async (headers?: Record<string, string>) => ((await s.call('GET', '/inbox', undefined, headers)).data.phases as { position: number }[]).map((x) => x.position);
const batch = (i = 0) => s.ctx.store.session(p.plan().documents[i].session_id)!;

describe('Start', () => {
  it('links the orchestration and the phase, which then runs', async () => {
    await setup({ merged: true });
    const r = await start();
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(phase(1)).toMatchObject({ status: 'running', orchestration_id: (r.data as Orchestration).session_id });
    expect((await s.call('GET', `/sessions/${r.data.session_id}`)).data.phase_of).toEqual({ plan_id: p.plan().id, title: 'Shared sign-in', position: 1, changes: 0 });
  });

  it('pressed twice makes one orchestration', async () => {
    await setup({ merged: true });
    const answers = await Promise.all([start(), start()]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(orchestrations()).toHaveLength(1);
  });

  it('gives the form all that the phase says, and where its documents are', async () => {
    await setup({ merged: true });
    expect((await view()).start!.documents_behind).toEqual([]);
    await p.rpc('note_phase', { phase: phase(1).id, text: 'Keep the redirect' });
    const { start: form, phases } = await view();
    expect(form).toMatchObject({ phase_id: phases[0].id });
    for (const t of ['Phase 1 of 3', '"Shared sign-in"', 'Sign-in service', 'One service', 'Keep the redirect', 'AA-1 Token store', 'BB-1 Login page', '/me/aa/blob/main/docs/plans/', '/me/bb/blob/main/docs/plans/', '3. Remove the old path']) expect(form!.goal).toContain(t);
    // the note came after the documents were written
    expect(form!.documents_behind).toEqual(['me/aa']);
    await start();
    expect((await view()).start).toBeNull();
  });

  it('is refused while the plan has documents to merge, and makes nothing', async () => {
    await setup();
    const no = async () => expect(await start()).toMatchObject({ status: 409, data: { error: expect.stringMatching(/^Merge the plan's documents first: /) } });
    await no();
    await p.onGitHub('merge', 'aa');
    await no();
    expect([orchestrations().length, statuses()]).toEqual([0, ['ready', 'outline', 'outline']]);
    await p.onGitHub('merge', 'bb');
    expect((await start()).status).toBe(200);
  });

  it('only of the phase that is ready, by who started the plan, in projects that are not disabled', async () => {
    await setup({ headers: as('alice'), merged: true }, startMultiUser);
    expect(await start(2, {}, as('alice'))).toMatchObject({ status: 409, data: { error: expect.stringMatching(/Phase 2 is an outline/) } });
    expect((await start(1, {}, as('bob'))).status).toBe(403);
    expect((await s.call('POST', `/plan-records/${p.plan().id}/phases/${phase(1).id}/later`, {}, as('bob'))).status).toBe(403);
    expect((await s.call('POST', '/projects/BB/disable', {}, as('alice'))).status).toBe(200);
    expect((await start(1, {}, as('alice'))).status).toBe(423);
    expect([orchestrations().length, statuses()[0]]).toEqual([0, 'ready']);
  });
});

describe('Create and start', () => {
  it('merges the documents when their checks pass, and starts then, once', async () => {
    await setup({ start: true, mergeable: null });
    expect(phase(1)).toMatchObject({ status: 'ready', start_when_merged: true });
    expect(p.plan().proposal).toBeNull();
    expect(p.plan().documents.map((d) => s.ctx.store.session(d.session_id)!.options.auto_merge)).toEqual(['github', 'github']);
    expect(orchestrations()).toEqual([]);
    p.world.mergeable = true;
    await p.sync();
    await p.sync();
    expect(p.prs.every((x) => x.merged_at)).toBe(true);
    expect(statuses()).toEqual(['running', 'outline', 'outline']);
    expect(orchestrations()).toHaveLength(1);
    expect(orchestrations()[0]).toMatchObject({ title: 'Sign-in service', project_keys: ['AA', 'BB'], goal: expect.stringContaining('/me/aa/blob/main/docs/plans/') });
  });

  it('starts at the last merge that the owner makes by hand', async () => {
    await setup({ start: true, mergeable: null });
    await p.onGitHub('merge', 'aa');
    expect(orchestrations()).toEqual([]);
    await p.onGitHub('merge', 'bb');
    expect(orchestrations()).toHaveLength(1);
    expect(phase(1)).toMatchObject({ status: 'running', start_when_merged: false });
  });

  it('stops waiting when the owner closes a review: the phase stays ready, and the plan and one push say why', async () => {
    await setup({ start: true, mergeable: null });
    await p.onGitHub('close', 'bb');
    expect(phase(1)).toMatchObject({ status: 'ready', start_when_merged: false, start_note: expect.stringMatching(/me\/bb was closed without a merge/) });
    expect(pushes('planPhases.notStarted')).toHaveLength(1);
    // the other one is the owner's to merge now, and starts nothing
    expect(batch(0).options.auto_merge).toBe('off');
    p.world.mergeable = true;
    await p.sync();
    expect(p.prs.find((x) => x.repo === 'aa')!.state).toBe('open');
    await p.onGitHub('merge', 'aa');
    expect([orchestrations().length, statuses()[0], pushes('planPhases.notStarted').length]).toEqual([0, 'ready', 1]);
  });

  it('starts nothing when a review was closed on GitHub and Dispatch had not seen that yet', async () => {
    await setup();
    p.unseen('merge', 'aa');
    p.unseen('close', 'bb');
    const { items } = p.proposal();
    await p.propose({ items: [...items, { ...items[0], title: 'Third' }] });
    await p.create({ start: true });
    expect(p.items('AA').map((i) => i.title)).toContain('Third');
    expect([orchestrations().length, statuses()[0]]).toEqual([0, 'ready']);
    expect(phase(1)).toMatchObject({ start_when_merged: false, start_note: expect.stringMatching(/me\/bb was closed without a merge/) });
    expect(p.plan().proposal).toBeNull();
    // the owner still can
    expect((await start()).status).toBe(200);
  });

  it('starts nothing when the owner leaves out the documents of a review that was closed', async () => {
    await setup();
    await p.onGitHub('merge', 'aa');
    await p.onGitHub('close', 'bb');
    await p.propose();
    const doc = p.plan().proposal!.steps[0];
    expect(doc.label).toContain('bb');
    await p.create({ start: true, leave_out: [doc.ref] });
    expect([orchestrations().length, statuses()[0], phase(1).start_note]).toEqual([0, 'ready', expect.stringMatching(/me\/bb was closed without a merge/)]);
  });

  it('nor when the documents were not written to the end, and are left out then', async () => {
    await setup();
    await p.onGitHub('merge', 'aa');
    await p.onGitHub('close', 'bb');
    await p.propose();
    p.world.trip = (o) => (o === 'commit_docs bb' ? 'before' : null);
    await p.create({ start: true });
    const doc = p.plan().proposal!.steps[0];
    expect(doc.state).toBe('failed');
    await p.create({ start: true, leave_out: [doc.ref] });
    expect([orchestrations().length, statuses()[0], phase(1).start_note]).toEqual([0, 'ready', expect.stringMatching(/The documents in me\/bb are not written to the end/)]);
  });

  it('starts at once when the reviews were merged on GitHub and Dispatch had not seen that yet', async () => {
    await setup({ mergeable: null });
    for (const repo of ['aa', 'bb']) p.unseen('merge', repo);
    const { items } = p.proposal();
    await p.propose({ items: [...items, { ...items[0], title: 'Third' }] });
    await p.create({ start: true });
    expect([orchestrations().length, statuses()[0]]).toEqual([1, 'running']);
  });

  it('starts after a restart of the server between the merge and the start, once', async () => {
    await setup({ start: true, mergeable: null });
    s.ctx.github.onPrChange = null; // the server went away right after the merges
    for (const repo of ['aa', 'bb']) await p.onGitHub('merge', repo);
    expect(orchestrations()).toEqual([]);
    s.ctx.phases.resume();
    s.ctx.phases.resume();
    await p.settle();
    expect(orchestrations()).toHaveLength(1);
    expect(statuses()[0]).toBe('running');
  });

  it('starts also when the worker is not back yet after that restart: the orchestration waits for it', async () => {
    await setup({ start: true, mergeable: null });
    s.ctx.github.onPrChange = null;
    for (const repo of ['aa', 'bb']) await p.onGitHub('merge', repo);
    await p.w.close();
    await expect.poll(() => s.ctx.hub.isConnected(s.ctx.store.session(p.id)!.worker_id!)).toBe(false);
    s.ctx.phases.resume();
    expect([orchestrations().length, statuses()[0], phase(1).start_note]).toEqual([1, 'running', null]);
    expect(orchestrations()[0].status).toBe('queued');
  });

  it('starts at once when no document waits for a merge', async () => {
    s = await startServer();
    p = await planWorld(s);
    await p.phases();
    await p.propose();
    const refs = p.plan().proposal!.steps.filter((x) => x.kind === 'documents').map((x) => x.ref);
    await p.create({ start: true, leave_out: refs });
    expect([orchestrations().length, statuses()[0], p.plan().proposal]).toEqual([1, 'running', null]);
  });

  it('says why it could not start, and Continue starts it once', async () => {
    s = await startServer();
    p = await planWorld(s);
    await p.phases();
    await p.propose();
    const real = s.ctx.orchestrator.start.bind(s.ctx.orchestrator);
    s.ctx.orchestrator.start = () => { throw new Error('No worker'); };
    const refs = p.plan().proposal!.steps.filter((x) => x.kind === 'documents').map((x) => x.ref);
    await p.create({ start: true, leave_out: refs });
    expect(p.plan().proposal!.steps.at(-1)).toMatchObject({ kind: 'start', state: 'failed', error: 'No worker' });
    s.ctx.orchestrator.start = real;
    await p.create({ start: true, leave_out: refs });
    expect([orchestrations().length, p.items('AA').length, p.plan().proposal]).toEqual([1, 1, null]);
  });

  it('starts nothing for somebody who may not use the install any more', async () => {
    await setup({ headers: as('alice'), start: true, mergeable: null }, startMultiUser);
    // carol started it, and was taken out of AUTH_USERS since
    s.ctx.store.db.run("UPDATE sessions SET started_by = 'carol'");
    p.world.mergeable = true;
    await p.sync();
    expect(p.prs.map((x) => x.state)).toEqual(['open', 'open']);
    for (const x of p.prs) Object.assign(x, { state: 'closed', merged_at: 'x' });
    await p.sync();
    expect([orchestrations().length, statuses()[0]]).toEqual([0, 'ready']);
    expect(phase(1).start_note).toMatch(/may no longer use this install/);
  });

  it('merges no documents that are half written, and goes on once they are whole', async () => {
    await setup({ start: true, mergeable: null });
    await p.rpc('note_phase', { phase: phase(2).id, text: 'Keep the old cookie' });
    await p.propose();
    const auto: string[] = [];
    p.world.trip = (op) => {
      if (op !== 'commit_docs aa') return null;
      auto.push(batch(0).options.auto_merge);
      return 'after';
    };
    p.world.mergeable = true;
    await p.create();
    await p.sync();
    expect(p.plan().proposal!.steps[0]).toMatchObject({ state: 'failed' });
    expect([auto, p.prs.find((x) => x.repo === 'aa')!.state, orchestrations().length]).toEqual([['off'], 'open', 0]);
    // put away: the owner merges what is half there by hand, or finishes again
    await s.call('DELETE', `/plan-finishes/${p.plan().proposal!.id}`);
    await p.sync();
    expect(p.prs.find((x) => x.repo === 'aa')!.state).toBe('open');
    p.world.trip = () => null;
    await p.propose();
    await p.create();
    await p.sync();
    await p.sync();
    expect([p.prs.map((x) => x.state), orchestrations().length, statuses()[0]]).toEqual([['closed', 'closed'], 1, 'running']);
  });

  it.each([
    ['dropped', () => status(1, 'dropped', { reason: 'No need' })],
    ['marked done', () => status(1, 'done')],
    ['merged into another one', async () => {
      await p.rpc('propose_phase_removal', { phase: phase(1).id, into: phase(2).id, reason: 'One thing' });
      return s.call('POST', `/phase-removals/${p.plan().removal!.id}`, { accept: true, version: p.plan().version });
    }],
    ['put off', () => s.call('POST', `/plan-records/${p.plan().id}/phases/${phase(1).id}/later`, {})],
  ])('merges nothing by itself any more once the phase that waited is %s', async (_n, end) => {
    await setup({ start: true, mergeable: null });
    expect(batch(0).options.auto_merge).toBe('github');
    expect((await end()).status).toBe(200);
    await p.settle();
    expect([batch(0), batch(1)].map((b) => b.options.auto_merge)).toEqual(['off', 'off']);
    p.world.mergeable = true;
    await p.sync();
    expect([p.prs.map((x) => x.state), orchestrations().length]).toEqual([['open', 'open'], 0]);
  });

  it('an auto-merge that Dispatch did not turn on stays as it is, on or off', async () => {
    await setup({ mergeable: null });
    s.ctx.sessions.setOptions(batch(0).id, { auto_merge: 'local' }, 'by the owner');
    s.ctx.phases.resume();
    await status(1, 'done');
    await p.settle();
    expect([batch(0), batch(1)].map((b) => b.options.auto_merge)).toEqual(['local', 'off']);
  });

  it('one that was turned off since stays off', async () => {
    await setup({ start: true, mergeable: null });
    s.ctx.sessions.setOptions(batch(0).id, { auto_merge: 'off' }, 'by somebody');
    s.ctx.phases.resume();
    await p.sync();
    expect([batch(0), batch(1)].map((b) => b.options.auto_merge)).toEqual(['off', 'github']);
  });

  it('starts nothing over documents that were half written when the owner put the Finish away', async () => {
    await setup({ start: true, mergeable: null });
    await p.rpc('note_phase', { phase: phase(2).id, text: 'Keep the old cookie' });
    await p.propose();
    p.world.trip = (o) => (o === 'commit_docs aa' ? 'before' : null);
    await p.create();
    p.world.trip = () => null;
    for (const repo of ['aa', 'bb']) await p.onGitHub('merge', repo);
    expect(p.plan().proposal!.steps[0].state).toBe('failed');
    await s.call('DELETE', `/plan-finishes/${p.plan().proposal!.id}`);
    await p.settle();
    expect([orchestrations().length, statuses()[0], phase(1).start_when_merged]).toEqual([0, 'ready', false]);
    expect(phase(1).start_note).toBe('Phase 1 did not start by itself. The documents in me/aa are not written to the end.');
    expect((await start()).status).toBe(200);
  });

  it('the owner can take the start back', async () => {
    await setup({ start: true, mergeable: null });
    expect((await s.call('POST', `/plan-records/${p.plan().id}/phases/${phase(1).id}/later`, {})).data.phases[0]).toMatchObject({ start_when_merged: false, start_note: null });
    for (const repo of ['aa', 'bb']) await p.onGitHub('merge', repo);
    expect(orchestrations()).toEqual([]);
  });
});

describe('Create and start starts what the owner approved', () => {
  const agent = (patch: Record<string, string>) => p.rpc('set_phases', { phases: p.plan().phases.map((x, i) => ({ id: x.id, ...(i === 0 ? patch : {}) })) });
  const owner = (patch: Record<string, string>) => s.call('PATCH', `/plan-records/${p.plan().id}/phases/${phase(1).id}`, { ...patch, version: p.plan().version });
  const merge = async () => { for (const repo of ['aa', 'bb']) await p.onGitHub('merge', repo); };

  it.each([['title', 'title'], ['goal', 'goal'], ['outline_md', 'outline'], ['done_when', 'done when']])('not when Claude changed its %s meanwhile: the plan and one push say why', async (field, word) => {
    await setup({ start: true, mergeable: null });
    await agent({ [field === 'outline_md' ? 'outline' : field]: 'Something else' });
    expect(phase(1).start_when_merged).toBe(true);
    await merge();
    expect([orchestrations().length, statuses()[0], phase(1).start_when_merged]).toEqual([0, 'ready', false]);
    expect(phase(1).start_note).toBe(`Phase 1 did not start by itself. Claude changed its ${word} after you pressed "Create and start". Read it, then start it.`);
    expect(pushes('planPhases.notStarted')).toHaveLength(1);
    // the owner starts it as it is now
    expect((await start()).status).toBe(200);
  });

  it('nor when it changed while Create was at work', async () => {
    s = await startServer();
    p = await planWorld(s);
    await p.phases();
    await p.propose();
    const refs = p.plan().proposal!.steps.filter((x) => x.kind === 'documents').map((x) => x.ref);
    p.world.trip = (o) => { if (o === 'item Login page') s.ctx.records.setPhase(phase(1).id, { goal: 'Something else' }, 'agent'); return null; };
    await p.create({ start: true, leave_out: refs });
    expect([orchestrations().length, statuses()[0], p.plan().proposal]).toEqual([0, 'ready', null]);
    expect(phase(1).start_note).toMatch(/Claude changed its goal/);
  });

  it('nor when Claude put a note on it since: the goal has the notes', async () => {
    await setup({ start: true, mergeable: null });
    await p.rpc('note_phase', { phase: phase(1).id, text: 'Drop the old table' });
    await merge();
    expect([orchestrations().length, statuses()[0]]).toEqual([0, 'ready']);
    expect(phase(1).start_note).toBe('Phase 1 did not start by itself. Claude changed its notes after you pressed "Create and start". Read it, then start it.');
    expect((await start()).status).toBe(200);
  });

  it('a note of the owner does not stop it, nor one of Claude from before, on another phase, or dealt with', async () => {
    s = await startServer();
    p = await planWorld(s);
    p.world.mergeable = null;
    await p.phases();
    await p.rpc('note_phase', { phase: phase(1).id, text: 'Seen before' });
    await p.propose();
    await p.create({ start: true });
    await s.call('POST', `/plan-records/${p.plan().id}/phases/${phase(1).id}/notes`, { text: 'Keep the redirect', version: p.plan().version });
    await p.rpc('note_phase', { phase: phase(2).id, text: 'Elsewhere' });
    await p.rpc('note_phase', { phase: phase(1).id, text: 'Not needed' });
    s.ctx.records.noteDone(phase(1).notes.at(-1)!.id, true, 'owner');
    await merge();
    expect(orchestrations()[0].goal).toMatch(/Notes from the planning:\n- Seen before\n- Keep the redirect\n\n/);
  });

  it('what the owner changed after pressing counts as approved, and nothing besides it', async () => {
    await setup({ start: true, mergeable: null });
    expect((await owner({ goal: 'Mine' })).status).toBe(200);
    await merge();
    expect(orchestrations()[0].goal).toContain('Goal: Mine');
  });

  it('a change of the owner does not approve what Claude changed in another field', async () => {
    await setup({ start: true, mergeable: null });
    await agent({ outline: 'Something else' });
    await owner({ goal: 'Mine' });
    await merge();
    expect([orchestrations().length, phase(1).start_note]).toEqual([0, expect.stringMatching(/changed its outline after/)]);
  });

  it('a phase that the owner merges into it counts as approved too', async () => {
    await setup({ start: true, mergeable: null });
    await p.rpc('note_phase', { phase: phase(2).id, text: 'Goes along' });
    await p.rpc('propose_phase_removal', { phase: phase(2).id, into: phase(1).id, reason: 'One thing' });
    await s.call('POST', `/phase-removals/${p.plan().removal!.id}`, { accept: true, version: p.plan().version });
    await merge();
    expect(orchestrations()[0].goal).toMatch(/Both use it[^]*Goes along/);
  });
});

describe('the end of a phase', () => {
  const run = async () => {
    await setup({ merged: true });
    return (await start()).data.session_id as number;
  };
  it('is ready again when its orchestration is stopped', async () => {
    const id = await run();
    await s.call('POST', `/orchestrations/${id}/stop`, {});
    await p.settle();
    expect(phase(1)).toMatchObject({ status: 'ready', next_up: false });
    expect(pushes('planPhases.ready')).toEqual([]);
    expect((await start()).status).toBe(200);
  });

  it('also when the session was closed by hand, or the server stopped right then', async () => {
    const id = await run();
    s.ctx.phases.stop();
    s.ctx.sessions.finish(id, 'completed');
    await p.settle();
    expect(statuses()[0]).toBe('running');
    s.ctx.phases.resume();
    expect(statuses()[0]).toBe('ready');
  });

  it.each([['met', 'done', /^Its orchestration reached the goal/, true], ['not fully met', 'failed', /^Its orchestration ended, but the goal is not fully met: .*failed/, false]] as const)('offers Mark phase done when the goal is %s, and nothing but its owner ends it', async (_, state, text, met) => {
    const id = await run();
    expect(phase(1).ended).toBeNull();
    expect(await status(1, 'done')).toMatchObject({ status: 409, data: { error: expect.stringMatching(/still works on it/) } });
    s.ctx.store.db.run('INSERT INTO orchestration_steps (orchestration_id, position, title, project_id, prompt_md, state) VALUES (?, 1, ?, ?, ?, ?)', id, 'One', s.ctx.store.projectByKey('AA')!.id, '', state);
    s.ctx.store.updateOrchestration(id, { phase: 'done' });
    s.ctx.phases.resume();
    expect(phase(1)).toMatchObject({ status: 'running', ended: { met, choose: !met, text: expect.stringMatching(text) } });
    expect((await status(1, 'done')).status).toBe(200);
    expect(statuses()).toEqual(['done', 'ready', 'outline']);
    // its documents say so at the next Finish; until then Start says that they do not
    expect((await view()).start!.documents_behind).toEqual(['me/aa']);
  });

  it('offers it for a phase without an orchestration, once all its items are done or canceled', async () => {
    await setup({ merged: true });
    const [a, b] = phase(1).item_ids;
    s.ctx.store.updateItem(a, { status: 'done' });
    expect(phase(1).ended).toBeNull();
    s.ctx.store.updateItem(b, { status: 'canceled' });
    expect(phase(1)).toMatchObject({ status: 'ready', ended: { met: true, text: 'All its items are done.' } });
  });
});

describe('the next phase', () => {
  it('is in Needs you with one push, until Later takes it out for good', async () => {
    await setup({ headers: as('alice'), merged: true }, startMultiUser);
    const mine = as('alice');
    expect(await nextUp(mine)).toEqual([]);
    const done = (n: number) => s.call('POST', `/plan-records/${p.plan().id}/phases/${phase(n).id}/status`, { to: 'done', version: p.plan().version }, mine);
    await done(1);
    await p.settle();
    expect(await nextUp(mine)).toEqual([2]);
    expect(await nextUp(as('bob'))).toEqual([]);
    expect(pushes('planPhases.ready')).toMatchObject([{ to: ['alice'], url: `/plans/${p.plan().id}`, body: expect.stringContaining('Move both apps') }]);
    // a change of the plan, or a restart, tells it no second time
    await p.rpc('note_phase', { phase: phase(2).id, text: 'x' });
    s.ctx.phases.resume();
    await p.settle();
    expect(pushes('planPhases.ready')).toHaveLength(1);

    expect((await s.call('POST', `/plan-records/${p.plan().id}/phases/${phase(2).id}/later`, {}, mine)).status).toBe(200);
    expect(await nextUp(mine)).toEqual([]);
    await p.rpc('note_phase', { phase: phase(2).id, text: 'y' });
    s.ctx.phases.resume();
    await p.settle();
    expect([await nextUp(mine), pushes('planPhases.ready').length, statuses()[1]]).toEqual([[], 1, 'ready']);
    // the phase after it is news again
    await done(2);
    await p.settle();
    expect([await nextUp(mine), pushes('planPhases.ready').length]).toEqual([[3], 2]);
  });

  it('is not lost when the one before it is dropped after the first was done', async () => {
    await setup({ merged: true });
    await status(1, 'done');
    await status(2, 'dropped', { reason: 'No need' });
    await p.settle();
    expect([statuses(), await nextUp()]).toEqual([['done', 'dropped', 'ready'], [3]]);
  });
});

describe('a documents batch', () => {
  it('completes itself when all its reviews are merged', async () => {
    await setup();
    await p.onGitHub('merge', 'aa');
    expect([batch(0).status, batch(1).status]).toEqual(['completed', 'idle']);
  });

  it('stays for the owner when a review was closed', async () => {
    await setup();
    await p.onGitHub('close', 'aa');
    expect(batch(0).status).toBe('idle');
  });

  it('never runs a deploy: it changes no code', async () => {
    await setup();
    expect(batch(0).options.deploy).toBe(false);
  });
});

it('a closed plan keeps the newest version of a page, and those with a comment or in a document', async () => {
  s = await startServer();
  p = await planWorld(s);
  await p.phases();
  const versions = [];
  for (let i = 1; i <= 5; i++) versions.push((await p.publish('Sign in', `<p>${i}</p>`)).id);
  await p.publish('Other', '<p>1</p>');
  s.ctx.store.addPageComment(versions[1], { pin: null, text: 'Bigger' } as never);
  await p.propose({ documents: [{ repo: 'aa', body: 'Main', pages: [{ name: 'Sign in', version: 3 }] }, { repo: 'bb', body: 'Part' }] });
  await p.create();
  const file = (id: number) => s.ctx.store.pageVersion(id)?.file;
  const [gone, kept] = [file(versions[0])!, file(versions[1])!];
  const left = () => s.ctx.store.planPages(p.id).map((x) => [x.name, x.versions.map((v) => v.version)]);
  await status(1, 'done');
  await p.settle();
  expect(left()).toEqual([['Sign in', [5, 4, 3, 2, 1]], ['Other', [1]]]);
  await status(2, 'dropped', { reason: 'No need' });
  await p.settle();
  expect(p.plan().state).toBe('closed');
  expect(left()).toEqual([['Sign in', [5, 3, 2]], ['Other', [1]]]);
  await vi.waitFor(async () => expect(await s.ctx.attachments.readPage(p.id, gone)).toBeNull());
  expect(await s.ctx.attachments.readPage(p.id, kept)).not.toBeNull();
});

describe('the next phase starts from the handover', () => {
  let w: Awaited<ReturnType<typeof phased>>;
  const next = async () => {
    s = await startServer();
    p = w = await phased(s);
  };
  const goal = async () => (await view()).start!.goal;
  /** phase 1 ran, and its owner is through with it */
  const first = async (o: Parameters<typeof w.finish>[1] = {}) => {
    const id = await w.start(1);
    await w.finish(id, o);
    await w.complete(id);
    return id;
  };

  it('its goal has what the phase before it left, after its own "Done when"', async () => {
    await next();
    s.ctx.records.setPhase(phase(2).id, { done_when: 'Both apps sign in' }, 'owner');
    await first();
    const text = await goal();
    expect(text).toContain([
      'Done when: Both apps sign in', '',
      'What the phase before it left for you (phase 1, "Sign-in service"):', '- What was built: The service', '- What differs from the plan: No tables', '- What you must know: Use the token', '',
      'It has no items yet. Ask me what is open, file the items it needs, then plan them.',
    ].join('\n'));
    expect(text).not.toContain('Its items are in the trackers');
  });

  it('says nothing of it when there is no handover, or no phase before it that is done', async () => {
    await next();
    await status(1, 'done');
    expect(await goal()).not.toContain('left for you');
    await p.w.close();
    await s.app.close();
    await next();
    await status(1, 'dropped', { reason: 'No need' });
    expect([statuses(), (await goal()).includes('left for you')]).toEqual([['dropped', 'ready', 'outline'], false]);
  });

  it('is that of the last phase that is done, over one that was dropped', async () => {
    await next();
    await first();
    await status(2, 'dropped', { reason: 'No need' });
    expect(await goal()).toContain('(phase 1, "Sign-in service")');
    expect(await goal()).toContain('- What you must know: Use the token');
  });

  it('it does not start while a change of Claude to it waits, and starts with the answer in its text', async () => {
    await next();
    await first({ changes: { 2: { goal: 'With the token' }, 3: { goal: 'All of it' } } });
    expect(await start(2)).toMatchObject({ status: 409, data: { error: "Answer Claude's change to phase 2 first." } });
    expect([statuses()[1], orchestrations().length]).toEqual(['ready', 1]);
    await s.call('POST', `/phase-changes/${p.plan().changes[0].id}`, { accept: true, version: p.plan().version });
    expect(await goal()).toContain('Goal: With the token');
    // the change to phase 3 holds nothing back
    expect((await start(2)).status).toBe(200);
  });

  it('"Create and start" gives up with the same words', async () => {
    await next();
    await first({ changes: { 2: { goal: 'With the token' } } });
    await p.propose({ items: [] });
    await p.create({ start: true });
    for (const repo of ['aa', 'bb']) if (p.prs.some((x) => x.repo === repo && x.state === 'open')) await p.onGitHub('merge', repo);
    expect(phase(2)).toMatchObject({ status: 'ready', start_when_merged: false, start_note: "Phase 2 did not start by itself. Answer Claude's change to phase 2 first." });
    expect(pushes('planPhases.notStarted')).toMatchObject([{ body: "Answer Claude's change to phase 2 first." }]);
  });
});

describe('the items of a phase', () => {
  let w: Awaited<ReturnType<typeof phased>>;
  const item = (title: string) => s.ctx.store.createItem(s.ctx.store.projectByKey('AA')!.id, itemInput.parse({ title }));
  const keys = (n: number) => phase(n).items.map((i) => i.title);
  const plan = (id: number, method: string, steps: { id?: number; title: string; item_keys: string[] }[], extra = {}) => w.agent(id, method, { plan_md: 'x', steps: steps.map((x) => ({ project_key: 'AA', prompt: 'Do it', after: [], ...x })), ...extra });

  it('are those that its orchestrator puts in its steps, once the owner approves them', async () => {
    s = await startServer();
    p = w = await phased(s);
    await status(1, 'done');
    const id = await w.start(2);
    const [mine, theirs, followUp, more] = [item('Move app one'), phase(1).items[0], item('Someday'), item('Move app two')];
    await plan(id, 'set_plan', [{ title: 'One', item_keys: [mine.key, theirs.key] }]);
    expect(keys(2)).toEqual([]);
    const version = p.plan().version;
    s.ctx.orchestrator.approve(id);
    // a proposal to finish that waits is not out of date by this
    expect([keys(2), keys(1).includes(theirs.title), p.plan().version]).toEqual([['Move app one'], true, version]);

    // a change that the owner approves
    const step = s.ctx.store.orchestration(id)!.steps[0].id;
    await plan(id, 'set_plan', [{ id: step, title: 'One', item_keys: [mine.key, theirs.key] }, { title: 'Two', item_keys: [more.key] }]);
    expect(keys(2)).toEqual(['Move app one']);
    s.ctx.orchestrator.approve(id);
    expect(keys(2)).toEqual(['Move app one', 'Move app two']);
    expect([...keys(1), ...keys(2), ...keys(3)]).not.toContain(followUp.title);
  });

  it('and those of a step that it adds without asking', async () => {
    s = await startServer();
    p = w = await phased(s);
    const id = await w.start(1);
    const [a, b, c] = [item('One'), item('Two'), item('Three')];
    await plan(id, 'set_plan', [{ title: 'Both', item_keys: [a.key, b.key] }]);
    s.ctx.orchestrator.approve(id);
    const step = s.ctx.store.orchestration(id)!.steps[0].id;
    await plan(id, 'amend_plan', [{ id: step, title: 'Both', item_keys: [a.key, b.key] }, { title: 'Fix', item_keys: [c.key] }], { change: { kind: 'fix_blocker', reason: 'The check fails', verification: 'npm test', touches: ['test_config'], unblocks: step } });
    expect(keys(1).slice(-3)).toEqual(['One', 'Two', 'Three']);
  });
});
