// DISP-317: what a phase's orchestrator leaves behind: a handover, and a word on every phase that is left.
// It names all of them or nothing is kept, and what it wants to change waits for the owner.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Db } from '../src/server/db.ts';
import { DEFAULT_RUN_OPTIONS, type PhaseStatus, type Plan } from '../src/shared/types.ts';
import { as, dbBeforeMigration, startMultiUser, startServer } from './helpers.ts';
import { planned, type Server } from './plan-helpers.ts';

const STALE = 'The plan changed since you opened it. Read it again.';

let s: Server;
let p: Awaited<ReturnType<typeof planned>>;
let planId: number;
const plan = () => s.ctx.records.get(planId);
const phase = (n: number) => plan().phases[n - 1];
const force = (id: number, status: PhaseStatus) => void s.ctx.store.db.run('UPDATE plan_phases SET status = ? WHERE id = ?', status, id);
const chat = () => s.ctx.store.events(p.id).flatMap((e) => (e.body.kind === 'system' ? [e.body.text] : []));

const setup = async (headers: Record<string, string> = {}, server = startServer) => {
  s = await server();
  p = await planned(s, headers);
  planId = s.ctx.records.ofSession(p.id)!.id;
  for (const [title, goal] of [['Sign-in service', 'One service'], ['Move both apps', 'Both use it'], ['Remove the old path', 'It is gone']]) {
    s.ctx.records.addPhase(planId, { title, goal, outline_md: `Outline of ${title}`, done_when: '' }, 'owner');
  }
  s.ctx.store.db.run("UPDATE plans SET finished_at = '2026-01-01T00:00:00Z' WHERE id = ?", planId);
  force(phase(1).id, 'ready');
  const o = s.ctx.orchestrator.start({ goal: 'Do it', title: 'Phase', project_keys: ['AA', 'BB'], max_children: 2, answer_children: true, cost_limit_usd: null, options: DEFAULT_RUN_OPTIONS }, s.ctx.store.session(p.id)!.started_by);
  s.ctx.records.run(phase(1).id, o.session_id);
  s.ctx.records.gave(phase(1).id);
};
afterEach(async () => {
  await p.w.close();
  await s.app.close();
});

const handover = { built: 'The service', differs: 'No tables', next: 'Use the token', left: '' };
const keep = (n: number, why = 'Still right') => ({ phase: phase(n).id, keep: true, why });
const change = (n: number, extra: Record<string, unknown> = { outline: 'Remove the code only' }) => ({ phase: phase(n).id, keep: false, why: 'There are no tables', ...extra });
const hand = (looks: unknown = [keep(2), keep(3)], h: unknown = handover, gaps = '') => {
  // what it was given is up to date in these tests; test/phase-owner-text.test.ts has when it is not
  s.ctx.records.gave(phase(1).id);
  s.ctx.records.handOver(phase(1).id, h, looks, gaps)();
};
/** what a refused handover says; nothing of it is kept */
const refused = (looks: unknown, h: unknown = handover, gaps = '') => {
  const before = plan();
  let said = '';
  try {
    hand(looks, h, gaps);
  } catch (e) {
    said = (e as Error).message;
  }
  expect(said).not.toBe('');
  expect(plan()).toEqual(before);
  expect(s.ctx.store.db.all('SELECT * FROM phase_looks')).toEqual([]);
  return said;
};

describe('a handover', () => {
  beforeEach(() => setup());

  it('is kept on the phase, with what was said of each later one', () => {
    hand([keep(2), change(3)]);
    expect(phase(1).handover).toEqual(handover);
    expect(phase(1).looked).toMatchObject([{ phase_id: phase(2).id, why: 'Still right', state: 'kept' }, { phase_id: phase(3).id, why: 'There are no tables', state: 'open' }]);
    expect(plan().changes).toEqual([{
      id: expect.any(Number), phase_id: phase(3).id, from_phase_id: phase(1).id, why: 'There are no tables',
      title: null, goal: null, outline_md: 'Remove the code only', done_when: null, close_notes: [], moved: [],
    }]);
    // the phase itself is as it was
    expect(phase(3)).toMatchObject({ outline_md: 'Outline of Remove the old path', status: 'outline' });
    expect(phase(2)).toMatchObject({ handover: null, looked: [] });
  });

  it('is refused without one of the phases that are left, and says all of that phase', () => {
    s.ctx.records.note(phase(3).id, 'Keep the redirect', 'owner');
    s.ctx.records.noteDone(s.ctx.records.note(phase(3).id, 'Solved', 'agent').id, true, 'agent');
    const said = refused([keep(2)]);
    expect(said).toContain(`Phase 3 "Remove the old path" (id ${phase(3).id}) is not in your look ahead.`);
    for (const t of ['It is gone', 'Outline of Remove the old path', 'Keep the redirect']) expect(said).toContain(t);
    expect(said).not.toContain('Solved');
    expect(said).not.toContain('Move both apps');
    expect(refused(null)).toMatch(/Phase 2 [^]*Phase 3 /);
  });

  it('needs no word on a phase that is done or dropped, and takes none', () => {
    s.ctx.records.move(phase(3).id, 'dropped', { reason: 'No need' });
    expect(refused([keep(2), keep(3)])).toBe('Phase 3 is dropped: leave it out of your look ahead.');
    hand([keep(2)]);
    expect(phase(1).looked).toHaveLength(1);
  });

  it.each<[string, () => [unknown, unknown?, string?], RegExp]>([
    ['a phase that is not in the plan', () => [[keep(2), keep(3), { phase: 999, keep: true, why: 'x' }]], /^No phase with id 999 in this plan\./],
    ['a phase twice', () => [[keep(2), keep(3), keep(3)]], /^Phase 3 is in your look ahead twice\.$/],
    ['its own phase', () => [[keep(1), keep(2), keep(3)]], /^Phase 1 is running: leave it out/],
    ['a change of nothing', () => [[keep(2), change(3, {})]], /^Phase 3: you say that it changes, but give nothing that does\./],
    ['a change to the text it has', () => [[keep(2), change(3, { goal: 'It is gone' })]], /^Phase 3: you say that it changes, but give nothing that does\./],
    ['a phase that is kept with another text', () => [[keep(2), { ...keep(3), goal: 'Other' }]], /^Phase 3: you keep it as it is, and also change it\./],
    ['a phase that is kept with a note closed', () => [[keep(2), { ...keep(3), close_notes: [1] }]], /^Phase 3: you keep it as it is, and also change it\./],
    ['a note that is not there', () => [[keep(2), change(3, { close_notes: [77] })]], /^Phase 3 has no open note 77\./],
    ['no reason', () => [[keep(2), keep(3, ' ')]], /why/],
    ['nothing built', () => [[keep(2), keep(3)], { ...handover, built: ' ' }], /built/],
    ['too much text', () => [[keep(2), keep(3)], { ...handover, next: 'x'.repeat(4001) }], /handover\.next/],
    ['no handover', () => [[keep(2), keep(3)], null], /^handover\.built: Say what was built\.$/],
    ['work that is left and not said', () => [[keep(2), keep(3)], handover, 'step 2 skipped'], /^Step 2 skipped\. Say in handover\.left what is left of this phase\.$/],
  ])('is refused with %s', (_, args, said) => {
    const [looks, h, gaps] = args();
    expect(refused(looks, args().length > 1 ? h : handover, gaps)).toMatch(said);
  });

  it('says all that is wrong in one answer', () => {
    const said = refused([change(3, {})], { ...handover, built: '' }, 'step 2 skipped');
    for (const t of ['built', 'Say in handover.left', 'Phase 2 "Move both apps"', 'Phase 3: you say that it changes']) expect(said).toContain(t);
  });

  it('names each phase that is wrong once, also when its own entry cannot be read', () => {
    const said = refused([keep(2), { phase: phase(3).id, keep: true }]);
    expect(said).toMatch(/why/);
    expect(said).not.toContain('is not in your look ahead');
  });

  it('given again replaces the first one, and what that wanted to change', () => {
    hand([change(2, { goal: 'First' }), change(3)]);
    hand([keep(2, 'Better so'), change(3, { goal: 'Second' })], { built: 'All of it' });
    expect(phase(1).handover).toEqual({ built: 'All of it', differs: '', next: '', left: '' });
    expect(phase(1).looked.map((x) => [x.why, x.state])).toEqual([['Better so', 'kept'], ['There are no tables', 'open']]);
    expect(plan().changes).toMatchObject([{ phase_id: phase(3).id, goal: 'Second', outline_md: null }]);
  });

  it('of a later phase takes the place of an earlier one\'s change, once it says another', () => {
    hand([keep(2), change(3)]);
    s.ctx.records.move(phase(1).id, 'done');
    force(phase(2).id, 'running');
    s.ctx.records.gave(phase(2).id);
    s.ctx.records.handOver(phase(2).id, handover, [keep(3)], '')();
    expect(plan().changes).toMatchObject([{ outline_md: 'Remove the code only', from_phase_id: phase(1).id }]);
    s.ctx.records.handOver(phase(2).id, handover, [change(3, { goal: 'Newer' })], '')();
    expect(plan().changes).toMatchObject([{ goal: 'Newer', outline_md: null, from_phase_id: phase(2).id }]);
  });

  it('is shown to the next agent with what still waits for the owner', () => {
    hand([keep(2), change(3)]);
    expect(s.ctx.records.text(plan())).toMatch(/Phase 3 [^]*A change of this phase waits for the owner \(outline\): There are no tables/);
  });
});

describe('a change that waits for the owner', () => {
  const answer = (accept: boolean, body: Record<string, unknown> = {}, id = plan().changes[0].id, headers?: Record<string, string>) => s.call<Plan>('POST', `/phase-changes/${id}`, { accept, version: plan().version, ...body }, headers);

  it('changes the phase and closes its notes when the owner says yes, and tells the chat', async () => {
    await setup();
    const note = s.ctx.records.note(phase(3).id, 'What of the tables?', 'agent');
    hand([keep(2), change(3, { title: 'Remove the old code', outline: 'Remove the code only', close_notes: [note.id] })]);
    const r = await answer(true);
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.changes).toEqual([]);
    expect(phase(3)).toMatchObject({ title: 'Remove the old code', outline_md: 'Remove the code only', goal: 'It is gone', notes: [{ done: true }] });
    expect(phase(1).looked.at(-1)!.state).toBe('accepted');
    expect(chat().at(-1)).toBe('Changed phase 3: Remove the old code');
    expect((await answer(true, {}, 1)).status).toBe(409);
  });

  it('leaves the phase as it is when they say no', async () => {
    await setup();
    hand([keep(2), change(3)]);
    const before = phase(3);
    expect((await answer(false)).data.changes).toEqual([]);
    expect(phase(3)).toEqual(before);
    expect(phase(1).looked.at(-1)!.state).toBe('declined');
    expect(chat().at(-1)).toBe('You kept phase 3 as it was');
  });

  it('is answered on the plan as it is now, and only then', async () => {
    await setup();
    hand([keep(2), change(3)]);
    const before = plan();
    expect(await answer(true, { version: before.version - 1 })).toMatchObject({ status: 409, data: { error: STALE } });
    expect((await answer(true, { version: undefined })).status).toBe(400);
    expect(plan()).toEqual(before);
    expect((await answer(true, {}, 999)).status).toBe(404);
  });

  it('says which parts moved since, and writes what was on the screen', async () => {
    await setup();
    hand([keep(2), change(3, { goal: 'No code left', outline: 'Remove the code only' })]);
    s.ctx.records.setPhase(phase(3).id, { outline_md: 'Mine' }, 'owner');
    expect(plan().changes[0].moved).toEqual(['outline_md']);
    // another part than those it changes does not count
    s.ctx.records.setPhase(phase(3).id, { done_when: 'Mine too' }, 'owner');
    expect(plan().changes[0].moved).toEqual(['outline_md']);
    await answer(true);
    expect(phase(3)).toMatchObject({ goal: 'No code left', outline_md: 'Remove the code only', done_when: 'Mine too' });
  });

  it.each<[string, () => Promise<unknown> | unknown]>([
    ['dropped', () => s.ctx.records.move(phase(3).id, 'dropped', { reason: 'x' })],
    ['merged into another one', async () => {
      s.ctx.records.proposeRemoval(planId, phase(3).id, phase(2).id, 'One thing');
      return s.ctx.records.answerRemoval(plan().removal!.id, true);
    }],
  ])('is over when the phase is %s: a yes to it is refused', async (_, end) => {
    await setup();
    hand([keep(2), change(3)]);
    const { id } = plan().changes[0];
    await end();
    expect(plan().changes).toEqual([]);
    expect((await answer(true, {}, id)).status).toBe(409);
  });

  it('is over when the phase is marked done', async () => {
    await setup();
    hand([change(2), keep(3)]);
    s.ctx.records.move(phase(1).id, 'done');
    s.ctx.records.move(phase(2).id, 'done');
    expect(plan().changes).toEqual([]);
  });

  it('counts as the owner\'s own edit once accepted: a phase that starts by itself still does', async () => {
    await setup();
    s.ctx.records.approve(phase(3).id);
    hand([keep(2), change(3)]);
    await answer(true);
    expect(s.ctx.records.notApproved(phase(3).id)).toEqual([]);
  });

  it('is answered only by who started the planning session', async () => {
    await setup(as('alice'), startMultiUser);
    hand([keep(2), change(3)]);
    const before = plan();
    expect((await answer(true, {}, before.changes[0].id, as('bob'))).status).toBe(403);
    expect(plan()).toEqual(before);
    expect((await answer(true, {}, before.changes[0].id, as('alice'))).status).toBe(200);
  });
});

it('a phase that runs while this is deployed goes on, with no handover', async () => {
  const { file, raw } = dbBeforeMigration('074');
  raw.exec("INSERT INTO sessions (id, kind, title, status) VALUES (5, 'plan', 'Shared sign-in', 'idle'), (6, 'orchestrator', 'Phase', 'idle')");
  raw.exec("INSERT INTO plans (id, session_id, title, finished_at) VALUES (1, 5, 'Shared sign-in', '2026-01-01')");
  raw.exec("INSERT INTO plan_phases (id, plan_id, position, title, status, orchestration_id) VALUES (3, 1, 1, 'One', 'running', 6), (4, 1, 2, 'Two', 'outline', NULL)");
  raw.close();
  const db = new Db(file);
  expect(db.all('SELECT status, orchestration_id, handover, start_input FROM plan_phases')).toEqual([
    { status: 'running', orchestration_id: 6, handover: null, start_input: null }, { status: 'outline', orchestration_id: null, handover: null, start_input: null },
  ]);
  expect(db.all('SELECT * FROM phase_looks')).toEqual([]);
  db.raw.close();
  await setup();
  expect(phase(1)).toMatchObject({ handover: null, looked: [] });
});
