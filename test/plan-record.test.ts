// DISP-317: the plan of a planning session and its phases: which changes are allowed, by whom, and what follows from them.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Db } from '../src/server/db.ts';
import { PHASE_STATUSES, type PhaseStatus, type Plan } from '../src/shared/types.ts';
import { as, dbBeforeMigration, startMultiUser, startServer } from './helpers.ts';
import { planned, type Server } from './plan-helpers.ts';

const NEXT: Record<PhaseStatus, PhaseStatus[]> = {
  outline: ['ready', 'dropped'], ready: ['running', 'done', 'dropped'], running: ['done', 'ready'], done: [], dropped: ['outline'],
};
const STALE = 'The plan changed since you opened it. Read it again.';

describe('a plan and its phases', () => {
  let s: Server;
  let p: Awaited<ReturnType<typeof planned>>;
  let planId: number;
  beforeEach(async () => {
    s = await startServer();
    p = await planned(s);
    planId = s.ctx.records.ofSession(p.id)!.id;
  });
  afterEach(async () => {
    await p.w.close();
    await s.app.close();
  });

  const plan = () => s.ctx.records.get(planId);
  const phases = (...titles: string[]) => titles.map((title) => s.ctx.records.addPhase(planId, { title, goal: `Goal of ${title}` }, 'owner'));
  /** put a phase in a status, past the rules */
  const force = (id: number, status: PhaseStatus) => void s.ctx.store.db.run('UPDATE plan_phases SET status = ? WHERE id = ?', status, id);
  const finished = () => void s.ctx.store.db.run("UPDATE plans SET finished_at = '2026-01-01T00:00:00Z' WHERE id = ?", planId);
  const statuses = () => plan().phases.map((x) => x.status);
  const move = (id: number, to: PhaseStatus) => s.ctx.records.move(id, to, { reason: 'Not needed' });

  it('is there from the start of the session, as a draft with its title and projects', () => {
    expect(plan()).toMatchObject({ session_id: p.id, title: 'Shared sign-in', state: 'draft', phases: [], documents: [], removal: null, project_keys: ['AA', 'BB'], main_repo_id: null });
  });

  it('its session is called what the plan is called, until its owner gave it a name of its own', async () => {
    const title = () => s.ctx.store.session(p.id)!.title;
    await p.rpc('set_plan_info', { title: 'One account' });
    expect([plan().title, title()]).toEqual(['One account', 'One account']);
    await s.call('PATCH', `/plan-records/${planId}`, { title: 'One sign-in', version: plan().version });
    expect(title()).toBe('One sign-in');
    s.ctx.sessions.setTitle(p.id, 'My talk');
    await p.rpc('set_plan_info', { title: 'Something else' });
    expect([plan().title, title()]).toEqual(['Something else', 'My talk']);
  });

  it.each(PHASE_STATUSES.flatMap((from) => PHASE_STATUSES.map((to) => [from, to] as const)))('%s to %s follows the table', (from, to) => {
    const [a] = phases('One');
    force(a.id, from);
    if (NEXT[from].includes(to)) {
      move(a.id, to);
      expect(statuses()).toEqual([to]);
    } else {
      expect(() => move(a.id, to)).toThrow();
      expect(statuses()).toEqual([from]);
    }
  });

  it('asks why a phase is dropped, keeps the reason, and forgets it when the phase comes back', () => {
    const [a] = phases('One', 'Two');
    expect(() => s.ctx.records.move(a.id, 'dropped', { reason: '  ' })).toThrow('Say why');
    move(a.id, 'dropped');
    expect(plan().phases[0]).toMatchObject({ status: 'dropped', dropped_reason: 'Not needed' });
    move(a.id, 'outline');
    expect(plan().phases[0].dropped_reason).toBeNull();
  });

  it('runs one phase at a time', () => {
    const [a, b] = phases('One', 'Two');
    force(a.id, 'running');
    force(b.id, 'ready');
    expect(() => move(b.id, 'running')).toThrow('Phase 1 is still running.');
    expect(statuses()).toEqual(['running', 'ready']);
  });

  it('makes the next outline ready when a phase is done, past a dropped one, and closes after the last', () => {
    const [a, b, c] = phases('One', 'Two', 'Three');
    finished();
    force(a.id, 'running');
    move(b.id, 'dropped');
    expect(plan().state).toBe('open');
    move(a.id, 'done');
    expect(statuses()).toEqual(['done', 'dropped', 'ready']);
    move(c.id, 'done');
    expect(statuses()).toEqual(['done', 'dropped', 'done']);
    expect(plan().state).toBe('closed');
    move(b.id, 'outline');
    expect(plan().state).toBe('open');
  });

  it('makes only one phase ready, and leaves none behind', () => {
    const [a, b, c] = phases('One', 'Two', 'Three');
    finished();
    force(a.id, 'running');
    force(b.id, 'ready');
    move(a.id, 'done');
    expect(statuses()).toEqual(['done', 'ready', 'outline']);
    // the ready one goes: the next one counts
    move(b.id, 'dropped');
    expect(statuses()).toEqual(['done', 'dropped', 'ready']);
    // one that came back before the last one is not forgotten
    move(b.id, 'outline');
    move(c.id, 'done');
    expect(statuses()).toEqual(['done', 'ready', 'done']);
  });

  it('gives every change a new version', () => {
    const [a] = phases('One', 'Two');
    let v = plan().version;
    const up = () => {
      expect(plan().version).toBeGreaterThan(v);
      v = plan().version;
    };
    s.ctx.records.edit(planId, { title: 'New name', summary_md: 'Why' }, 'agent');
    up();
    s.ctx.records.setPhase(a.id, { goal: 'Sign in once' }, 'agent');
    up();
    const n = s.ctx.records.note(a.id, 'Check the old path', 'agent');
    up();
    s.ctx.records.noteDone(n.id, true, 'agent');
    up();
    move(a.id, 'dropped');
    up();
    // nothing changed: the same version
    s.ctx.records.edit(planId, { title: 'New name' }, 'agent');
    expect(plan().version).toBe(v);
  });

  it.each(['running', 'done', 'dropped'] as const)('keeps the agent out of a %s phase; the owner may still note on it', (status) => {
    const [a, b, c] = phases('One', 'Two', 'Three');
    const note = s.ctx.records.note(a.id, 'Before', 'owner');
    force(a.id, status);
    const before = plan();
    expect(() => s.ctx.records.setPhase(a.id, { title: 'Other' }, 'agent')).toThrow(`Phase 1 is ${status}`);
    expect(() => s.ctx.records.note(a.id, 'More', 'agent')).toThrow(`Phase 1 is ${status}`);
    expect(() => s.ctx.records.noteDone(note.id, true, 'agent')).toThrow(`Phase 1 is ${status}`);
    if (status !== 'dropped') expect(() => s.ctx.records.reorder(planId, [b.id, a.id, c.id], 'agent')).toThrow('Phase 1 has started');
    if (status !== 'dropped') expect(() => s.ctx.records.addPhase(planId, { title: 'New' }, 'agent', 1)).toThrow('Phase 1 has started');
    expect(plan()).toEqual(before);
    s.ctx.records.note(a.id, 'Seen in use', 'owner');
    s.ctx.records.noteDone(note.id, true, 'owner');
    expect(plan().phases[0].notes).toMatchObject([{ text: 'Before', done: true }, { text: 'Seen in use', author: 'owner', done: false }]);
  });

  it('adds a phase at a place and reorders, and refuses a list with one missing', () => {
    const [a, b] = phases('One', 'Two');
    const c = s.ctx.records.addPhase(planId, { title: 'Between' }, 'agent', 2);
    expect(plan().phases.map((x) => [x.position, x.title])).toEqual([[1, 'One'], [2, 'Between'], [3, 'Two']]);
    s.ctx.records.reorder(planId, [b.id, a.id, c.id], 'agent');
    expect(plan().phases.map((x) => x.title)).toEqual(['Two', 'One', 'Between']);
    for (const bad of [[a.id, b.id], [a.id, a.id, b.id], [a.id, b.id, c.id, 999]]) expect(() => s.ctx.records.reorder(planId, bad, 'agent')).toThrow();
    expect(plan().phases.map((x) => x.title)).toEqual(['Two', 'One', 'Between']);
  });

  it('takes a main repo of its own projects only', () => {
    const own = s.ctx.store.repos(s.ctx.store.projectByKey('BB')!.id)[0];
    const other = s.ctx.store.repos(s.ctx.store.projectByKey('CC')!.id)[0];
    s.ctx.records.edit(planId, { main_repo_id: own.id }, 'agent');
    expect(() => s.ctx.records.edit(planId, { main_repo_id: other.id }, 'agent')).toThrow('not in this plan');
    expect(plan().main_repo_id).toBe(own.id);
  });

  it('says the whole plan as text, with ids and open notes', () => {
    const [a, b] = phases('One', 'Two');
    s.ctx.records.note(b.id, 'Keep the old path until June', 'agent');
    s.ctx.records.noteDone(s.ctx.records.note(b.id, 'Solved', 'agent').id, true, 'agent');
    move(a.id, 'dropped');
    const text = s.ctx.records.text(plan());
    expect(text).toContain(`Phase 1 (id ${a.id}): One [dropped: Not needed]`);
    expect(text).toContain(`Phase 2 (id ${b.id}): Two [outline]`);
    expect(text).toContain('Goal: Goal of Two');
    expect(text).toContain('Keep the old path until June');
    expect(text).not.toContain('Solved');
  });

  describe('over the api', () => {
    const at = (path = '') => `/plan-records/${planId}${path}`;
    const version = () => plan().version;

    it('lists plans with phases, and shows one', async () => {
      expect((await s.call('GET', '/plan-records')).data).toEqual([]);
      phases('One');
      expect((await s.call<Plan[]>('GET', '/plan-records')).data).toMatchObject([{ id: planId, state: 'draft', can_edit: true }]);
      expect((await s.call('GET', at())).data).toMatchObject({ id: planId, phases: [{ title: 'One' }] });
      expect((await s.call('GET', '/plan-records/999')).status).toBe(404);
    });

    it('edits the plan, its phases and their notes', async () => {
      expect((await s.call('PATCH', at(), { version: version(), title: 'Renamed' })).data).toMatchObject({ title: 'Renamed' });
      const made = await s.call<Plan>('POST', at('/phases'), { version: version(), title: 'One', goal: 'G' });
      const phase = made.data.phases[0];
      expect((await s.call('PATCH', at(`/phases/${phase.id}`), { version: version(), done_when: 'It works' })).data.phases[0]).toMatchObject({ goal: 'G', done_when: 'It works' });
      const noted = await s.call<Plan>('POST', at(`/phases/${phase.id}/notes`), { version: version(), text: 'Think of it' });
      const note = noted.data.phases[0].notes[0];
      expect(note).toMatchObject({ text: 'Think of it', author: 'owner', done: false });
      expect((await s.call('PATCH', `/phase-notes/${note.id}`, { version: version(), done: true })).data.phases[0].notes[0].done).toBe(true);
      expect((await s.call('POST', at(`/phases/${phase.id}/status`), { version: version(), to: 'dropped' })).status).toBe(400);
      expect((await s.call('POST', at(`/phases/${phase.id}/status`), { version: version(), to: 'dropped', reason: 'No time' })).data.phases[0]).toMatchObject({ status: 'dropped', dropped_reason: 'No time' });
    });

    it('refuses every write of an old version, and changes nothing', async () => {
      const [a] = phases('One', 'Two');
      const note = s.ctx.records.note(a.id, 'N', 'owner');
      const old = version() - 1;
      const before = plan();
      const writes: [string, string, object][] = [
        ['PATCH', at(), { title: 'x' }], ['POST', at('/phases'), { title: 'x' }], ['PATCH', at(`/phases/${a.id}`), { title: 'x' }],
        ['POST', at(`/phases/${a.id}/notes`), { text: 'x' }], ['PATCH', `/phase-notes/${note.id}`, { done: true }], ['POST', at(`/phases/${a.id}/status`), { to: 'dropped', reason: 'x' }],
      ];
      for (const [m, path, body] of writes) {
        expect(await s.call(m, path, { ...body, version: old })).toMatchObject({ status: 409, data: { error: STALE } });
        expect((await s.call(m, path, body)).status).toBe(400);
      }
      expect(plan()).toEqual(before);
    });

    it('starts no phase by its status, and makes none ready in a draft or beside another', async () => {
      const [a, b] = phases('One', 'Two');
      const to = (id: number, t: string) => s.call('POST', at(`/phases/${id}/status`), { version: version(), to: t });
      expect((await to(a.id, 'ready')).data.error).toContain('Finish the plan first');
      finished();
      expect((await to(a.id, 'ready')).status).toBe(200);
      expect((await to(b.id, 'ready')).data.error).toContain('Phase 1 is ready');
      expect((await to(a.id, 'running')).data.error).toContain('Start the phase');
      force(a.id, 'running');
      expect((await to(a.id, 'ready')).data.error).toContain('Stop its orchestration');
    });

    it('reaches a phase only through its own plan', async () => {
      const [a] = phases('One');
      const other = await planned(s);
      const otherPlan = s.ctx.records.ofSession(other.id)!;
      expect((await s.call('PATCH', `/plan-records/${otherPlan.id}/phases/${a.id}`, { version: otherPlan.version, title: 'x' })).status).toBe(404);
      expect(plan().phases[0].title).toBe('One');
      await other.w.close();
    });
  });
});

it('is read by everyone and changed only by who started its session', async () => {
  const s = await startMultiUser();
  const p = await planned(s, as('alice'));
  const { records } = s.ctx;
  const { id } = records.ofSession(p.id)!;
  const phase = records.addPhase(id, { title: 'One' }, 'owner');
  const note = records.note(phase.id, 'N', 'owner');
  const { version } = records.get(id);
  expect((await s.call('GET', '/plan-records', undefined, as('bob'))).data).toMatchObject([{ id, can_edit: false }]);
  expect((await s.call('GET', `/plan-records/${id}`, undefined, as('bob'))).data).toMatchObject({ id, can_edit: false });
  const before = records.get(id);
  for (const [m, path] of [['PATCH', `/plan-records/${id}`], ['POST', `/plan-records/${id}/phases`], ['PATCH', `/plan-records/${id}/phases/${phase.id}`], ['POST', `/plan-records/${id}/phases/${phase.id}/notes`], ['PATCH', `/phase-notes/${note.id}`], ['POST', `/plan-records/${id}/phases/${phase.id}/status`]]) {
    const r = await s.call(m, path, { version, title: 'x', text: 'x', done: true, to: 'dropped', reason: 'x' }, as('bob'));
    expect([path, r.status]).toEqual([path, 403]);
  }
  expect(records.get(id)).toEqual(before);
  await p.w.close();
  await s.app.close();
});

it('gives each planning session of before a draft plan with its title', () => {
  const { file, raw } = dbBeforeMigration('073');
  raw.exec("INSERT INTO sessions (id, kind, title, status) VALUES (5, 'plan', 'Shared sign-in', 'idle'), (6, 'assistant', 'Chat', 'idle')");
  raw.exec("INSERT INTO plan_sessions (session_id, project_ids) VALUES (5, '[]')");
  raw.close();
  const db = new Db(file);
  expect(db.all('SELECT session_id, title, finished_at FROM plans')).toEqual([{ session_id: 5, title: 'Shared sign-in', finished_at: null }]);
  db.raw.close();
});
