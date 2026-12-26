// DISP-317: the agent keeps the plan's phases with its tools, cannot drop one, and sees the whole plan at every turn.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { planTools } from '../src/worker/mcp.ts';
import { facts, fakeWorker, planned, type Server } from './plan-helpers.ts';
import { startServer, waitFor } from './helpers.ts';

const HEADER = 'The plan as it stands now (kept by Dispatch):';

describe('the plan tools', () => {
  let s: Server;
  let p: Awaited<ReturnType<typeof planned>>;
  beforeEach(async () => {
    s = await startServer();
    p = await planned(s);
  });
  afterEach(async () => {
    await p.w.close();
    await s.app.close();
  });

  const plan = () => s.ctx.records.ofSession(p.id)!;
  const lines = () => s.ctx.store.events(p.id).flatMap((e) => (e.body.kind === 'system' ? [e.body.text] : []));
  const input = (title: string, extra = {}) => ({ title, goal: `${title}: goal`, outline: `${title}: outline`, done_when: `${title}: done`, ...extra });
  /** three phases, as set_phases wants them back */
  const three = async () => {
    const r = await p.use('set_phases', { phases: [input('Sign-in service'), input('Move both apps'), input('Remove the old path')] });
    expect(r.failed, r.text).toBe(false);
    return plan().phases.map((x) => ({ id: x.id, title: x.title, goal: x.goal, outline: x.outline_md, done_when: x.done_when }));
  };

  it('names the plan and its main repo', async () => {
    expect((await p.use('set_plan_info', { title: 'One sign-in', summary: 'Why we do it', main_repo: 'bb' })).failed).toBe(false);
    const repo = s.ctx.store.repos(s.ctx.store.projectByKey('BB')!.id)[0];
    expect(plan()).toMatchObject({ title: 'One sign-in', summary_md: 'Why we do it', main_repo_id: repo.id });
    const bad = await p.use('set_plan_info', { title: 'Other', main_repo: 'cc' });
    expect(bad).toMatchObject({ failed: true, text: expect.stringContaining('No repo "cc" in this plan. There are: aa, bb.') });
    expect(plan().title).toBe('One sign-in');
  });

  it('names its session too, as Activity shows it, unless the owner gave that a name of its own (DISP-324)', async () => {
    const title = () => s.ctx.store.session(p.id)!.title;
    expect(title()).toBe(plan().title);
    await p.use('set_plan_info', { title: 'One sign-in' });
    expect(title()).toBe('One sign-in');
    s.ctx.store.updateSession(p.id, { title: 'Mine' });
    await p.use('set_plan_info', { title: 'Two sign-ins' });
    expect([title(), plan().title]).toEqual(['Mine', 'Two sign-ins']);
  });

  it('writes the phases down, and says in the chat what changed', async () => {
    const [a, b, c] = await three();
    expect(plan().phases).toMatchObject([
      { position: 1, title: 'Sign-in service', goal: 'Sign-in service: goal', outline_md: 'Sign-in service: outline', done_when: 'Sign-in service: done', status: 'outline' },
      { position: 2, title: 'Move both apps' }, { position: 3, title: 'Remove the old path' },
    ]);
    expect(lines()).toContain('Added phase 3: Remove the old path');
    const before = lines().length;
    await p.use('set_phases', { phases: [b, a, input('Tell the users'), { ...c, goal: 'Nobody uses it' }] });
    expect(plan().phases.map((x) => x.title)).toEqual(['Move both apps', 'Sign-in service', 'Tell the users', 'Remove the old path']);
    expect(lines().slice(before)).toEqual(['Changed phase 4: Remove the old path', 'Added phase 3: Tell the users', 'Phases reordered.']);
    // the same list again says nothing
    const again = lines().length;
    const version = plan().version;
    await p.use('set_phases', { phases: plan().phases.map((x) => ({ id: x.id, title: x.title })) });
    expect([lines().length, plan().version]).toEqual([again, version]);
  });

  it('refuses a list without one of the phases, and changes nothing', async () => {
    const [a, b] = await three();
    const before = plan();
    const said = lines().length;
    const r = await p.use('set_phases', { phases: [{ ...a, title: 'Other' }, b, input('New')] });
    expect(r).toEqual(expect.objectContaining({ failed: true, text: 'Error: Phase 3 "Remove the old path" is not in your list. You cannot remove a phase: put it back, or use propose_phase_removal.' }));
    expect(plan()).toEqual(before);
    expect(lines()).toHaveLength(said);
  });

  it('takes the same title without its id as another phase', async () => {
    const [a, b] = await three();
    const before = plan();
    expect((await p.use('set_phases', { phases: [a, b, input('Remove the old path')] })).text).toContain('Phase 3 "Remove the old path" is not in your list.');
    expect((await p.use('set_phases', { phases: [a, b, { ...b }] })).failed).toBe(true);
    expect((await p.use('set_phases', { phases: [a, b, { id: 999, ...input('x') }] })).text).toContain('No phase with id 999');
    expect(plan()).toEqual(before);
  });

  it('takes back everything when one phase of the list may not change', async () => {
    const [a, b, c] = await three();
    s.ctx.store.db.run("UPDATE plan_phases SET status = 'done' WHERE id = ?", a.id);
    const before = plan();
    for (const list of [[{ ...a, goal: 'x' }, { ...b, goal: 'y' }, c], [b, a, c], [input('First'), a, b, c]]) {
      expect((await p.use('set_phases', { phases: list })).failed).toBe(true);
      expect(plan()).toEqual(before);
    }
    expect((await p.use('set_phases', { phases: [{ id: a.id, title: a.title }, c, b] })).failed).toBe(false);
  });

  it('notes a thought on another phase, and closes it', async () => {
    const [, , c] = await three();
    const r = await p.use('note_phase', { phase: c.id, text: 'Keep the redirect until June' });
    expect(r.text).toContain('phase 3 "Remove the old path"');
    expect(lines().at(-1)).toBe('Noted on phase 3: Keep the redirect until June');
    const [note] = plan().phases[2].notes;
    expect(note).toMatchObject({ author: 'agent', done: false });
    await p.use('close_note', { note_id: note.id });
    expect(plan().phases[2].notes[0].done).toBe(true);
    expect((await p.use('note_phase', { phase: 99, text: 'x' })).text).toContain(`No phase with id 99 in this plan. There are: phase 1 (id ${plan().phases[0].id})`);
    // a note or phase of another plan is not reachable
    const other = await planned(s);
    expect((await other.use('close_note', { note_id: note.id })).failed).toBe(true);
    expect((await other.use('note_phase', { phase: c.id, text: 'x' })).failed).toBe(true);
    await other.w.close();
  });

  describe('proposing to drop a phase', () => {
    const answer = (accept: boolean) => s.call('POST', `/phase-removals/${plan().removal!.id}`, { accept });

    it('changes nothing until the owner says so', async () => {
      const [, , c] = await three();
      expect((await p.use('propose_phase_removal', { phase: c.id, reason: 'Nobody uses it' })).failed).toBe(false);
      expect(plan()).toMatchObject({ removal: { phase_id: c.id, into_phase_id: null, reason: 'Nobody uses it' } });
      expect(plan().phases[2].status).toBe('outline');
      expect((await p.use('propose_phase_removal', { phase: c.id, reason: 'Really' })).text).toContain('has not answered');
      expect((await answer(false)).status).toBe(200);
      expect(plan()).toMatchObject({ removal: null, phases: [{}, {}, { status: 'outline' }] });
      expect(lines().at(-1)).toBe('You kept phase 3: Remove the old path');
      expect(s.ctx.records.text(plan())).toContain('The owner kept this phase when you proposed to drop it.');
    });

    it('drops the phase with the reason, and it stays visible', async () => {
      const [, , c] = await three();
      await p.use('propose_phase_removal', { phase: c.id, reason: 'Nobody uses it' });
      const id = plan().removal!.id;
      expect((await answer(true)).data).toMatchObject({ removal: null, phases: [{}, {}, { status: 'dropped', dropped_reason: 'Nobody uses it' }] });
      expect((await s.call('POST', `/phase-removals/${id}`, { accept: true })).status).toBe(409);
    });

    it('takes what the phase says and its notes into the other one', async () => {
      const [, b, c] = await three();
      await p.use('note_phase', { phase: c.id, text: 'Keep the redirect until June' });
      await p.use('propose_phase_removal', { phase: c.id, into: b.id, reason: 'One step' });
      await answer(true);
      const [, two, gone] = plan().phases;
      expect(two.outline_md).toContain('Move both apps: outline');
      expect(two.outline_md).toContain('Remove the old path: goal');
      expect(two.outline_md).toContain('Remove the old path: outline');
      expect(two.outline_md).toContain('Remove the old path: done');
      expect(two.notes).toMatchObject([{ text: 'Keep the redirect until June', author: 'agent', done: false }]);
      expect(gone).toMatchObject({ status: 'dropped', dropped_reason: 'Merged into phase 2: One step' });
    });

    it('refuses what cannot be dropped or merged, also when that changed meanwhile', async () => {
      const [a, b, c] = await three();
      expect((await p.use('propose_phase_removal', { phase: c.id, into: c.id, reason: 'x' })).failed).toBe(true);
      expect((await p.use('propose_phase_removal', { phase: c.id, reason: '  ' })).failed).toBe(true);
      s.ctx.store.db.run("UPDATE plan_phases SET status = 'running' WHERE id = ?", a.id);
      expect((await p.use('propose_phase_removal', { phase: a.id, reason: 'x' })).text).toContain('Phase 1 is running');
      expect((await p.use('propose_phase_removal', { phase: c.id, into: a.id, reason: 'x' })).text).toContain('Phase 1 is running');
      await p.use('propose_phase_removal', { phase: c.id, into: b.id, reason: 'x' });
      s.ctx.store.db.run("UPDATE plan_phases SET status = 'dropped' WHERE id = ?", b.id);
      const before = plan();
      expect((await answer(true)).status).toBe(409);
      expect(plan().phases).toEqual(before.phases);
    });

    it('goes away when the owner drops the phase without it', async () => {
      const [, , c] = await three();
      await p.use('propose_phase_removal', { phase: c.id, reason: 'x' });
      s.ctx.records.move(c.id, 'dropped', { reason: 'My own' });
      expect(plan().removal).toBeNull();
    });
  });

  it('has no tool that sets a status or presses a button', async () => {
    await three();
    const names = planTools(p.rpc as never, p.dir).map((t) => t.name);
    expect(names.filter((n) => /status|start|create|done|merge|drop|finish_plan/.test(n))).toEqual([]);
    for (const method of ['move', 'set_status', 'create', 'answer_removal', 'start_phase']) await expect(p.rpc(method, { phase: plan().phases[0].id, to: 'done' })).rejects.toThrow('cannot call');
    await p.use('set_phases', { phases: plan().phases.map((x) => ({ id: x.id, title: x.title, status: 'done' })) });
    expect(plan().phases.map((x) => x.status)).toEqual(['outline', 'outline', 'outline']);
  });

  it('puts the plan in front of every turn, and not in the chat', async () => {
    const start = p.w.got.find((m) => m.t === 'start')!.spec!;
    expect(start.prompt!.startsWith(HEADER)).toBe(true);
    expect(start.prompt).toMatch(/No phases yet\.[\s\S]*Shared sign-in$/);
    await three();
    await s.call('POST', `/sessions/${p.id}/messages`, { text: 'And the old path?' });
    const second = p.w.got.filter((m) => m.t === 'send').at(-1) ?? await waitFor(() => p.w.got.find((m) => m.t === 'send'), 'the message');
    expect(second.text).toContain(HEADER);
    expect(second.text).toContain('Phase 3 (id');
    expect(second.text!.endsWith('And the old path?')).toBe(true);
    const typed = () => s.ctx.store.events(p.id).flatMap((e) => (e.body.kind === 'user' ? [e.body.text] : []));
    expect(typed().at(-1)).toBe('And the old path?');
    expect(JSON.stringify(s.ctx.store.events(p.id))).not.toContain(HEADER);

    // the worker went away during the turn: resumed, it gets the plan as it is now, with the note
    await p.w.close();
    s.ctx.records.edit(plan().id, { title: 'Newer title' }, 'owner');
    const back = await fakeWorker(s);
    const resumed = await waitFor(() => back.got.find((m) => m.t === 'start')?.spec, 'the resumed start');
    expect(resumed.resume_note).toContain('Title: Newer title');
    expect(resumed.resume_note).toContain('The Dispatch worker restarted');
    expect(resumed.prompt).toContain('Title: Newer title');
    await back.close();

    // a reply that waited for its worker, too: as typed in the queue, with the plan when it goes
    s.ctx.store.updateSession(p.id, { status: 'idle' });
    await s.call('POST', `/sessions/${p.id}/messages`, { text: 'Go on' });
    expect(s.ctx.store.session(p.id)!.pending_prompt).toBe('Go on');
    const later = await fakeWorker(s, facts());
    const spec = await waitFor(() => later.got.find((m) => m.t === 'start')?.spec, 'the waiting message');
    expect(spec.prompt.split(HEADER)).toHaveLength(2);
    expect(spec.prompt.endsWith('Go on')).toBe(true);
    await later.close();
  });
});
