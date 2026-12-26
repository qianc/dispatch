// DISP-317: whatever its owner and its agents do, nothing of a plan gets stuck. There is always a phase that
// runs, one that can start, or something in Needs you, and its owner always gets to the end of it.
import { afterEach, expect, it } from 'vitest';
import { finishState } from '../src/shared/planState.ts';
import { FINAL_STATUSES, orchestrationInput } from '../src/shared/types.ts';
import { startServer } from './helpers.ts';
import { HANDOVER, phased } from './phase-helpers.ts';
import type { Server } from './plan-helpers.ts';

type World = Awaited<ReturnType<typeof phased>>;
let s: Server;
let p: World;
afterEach(async () => {
  await p.w.close();
  await s.app.close();
});

/** numbers that are the same in every run */
const random = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

it('is never stuck: 200 random ways through a plan', { timeout: 180_000 }, async () => {
  s = await startServer();
  p = await phased(s);
  const { records, sessions, store, phases, finishes, orchestrator, github } = s.ctx;
  const id = p.plan().id;
  const owner = store.session(p.sessionId)!.started_by!;
  const session = (n: number) => store.session(n)!.status;
  const form = (phase_id: number) => orchestrationInput.parse({ title: 'One', goal: 'Do it', project_keys: ['AA'], phase_id });
  const tick = () => new Promise(setImmediate);
  // no tidying of a folder that never was, and nothing merges but by hand
  sessions.onFinished = null;
  p.world.mergeable = null;
  let goals = 0;
  const finish = async (o: number, states: Parameters<World['steps']>[1][], left: string, change?: { position: number }) => {
    p.steps(o, ...states);
    await p.agent(o, 'finish', { result: 'x', handover: { ...HANDOVER, left }, look_ahead: p.looks(change ? { [change.position]: { goal: `${goals++}` } } : {}) });
    p.status(o, 'idle');
  };
  /** Create: what is made stops where `trip` says */
  const make = async (what: () => Promise<unknown>, trip: string | null) => {
    let times = 0;
    p.world.trip = (o) => (o === trip && !times++ ? 'after' : null);
    try {
      await what();
      await finishes.settled(id);
    } finally {
      p.world.trip = () => null;
    }
  };
  const reviews = () => p.plan().documents.flatMap((d) => d.prs.filter((x) => x.state === 'open').map((x) => ({ session: d.session_id, repo: x.repo.split('/')[1] })));
  const review = async (what: 'merge' | 'close', x: ReturnType<typeof reviews>[number]) => {
    p.unseen(what, x.repo);
    await github.syncSession(store.session(x.session)!);
  };

  const seen = new Set<string>();
  for (let run = 0; run < 200; run++) {
    const next = random(run + 1);
    const pick = <T>(list: T[]): T => list[Math.floor(next() * list.length)];
    // a new plan, as it is after its Finish
    for (const table of ['phase_looks', 'plan_finish_steps', 'plan_finishes', 'plan_doc_repos', 'plan_documents', 'plan_phase_items', 'plan_phases']) store.db.run(`DELETE FROM ${table}`);
    store.db.run('UPDATE plans SET finished_at = NULL');
    for (const title of ['One', 'Two', 'Three']) records.addPhase(id, { title }, 'owner');
    p.branches.clear();
    await p.propose();
    await make(() => finishes.create(p.plan().proposal!.id, { version: p.plan().version, leave_out: [], start: false }), null);
    for (const x of reviews()) await review('merge', x);
    const log: string[] = [];
    for (let step = 0; step < 14; step++) {
      const plan = p.plan();
      // mostly the one that is at work: there is more to do with it
      const phase = (next() < 0.7 && plan.phases.find((x) => x.status === 'running' || x.status === 'ready')) || pick(plan.phases);
      const own = phase.orchestration_id;
      const trip = next() < 0.3 ? pick(['commit_docs aa', 'pulls.create aa']) : null;
      const acts: Record<string, () => unknown> = {
        start: () => phases.start(phase.id, form(phase.id), owner),
        met: () => finish(own!, ['done'], ''),
        left: () => finish(own!, ['done'], 'The rest', next() < 0.5 ? plan.phases.find((x) => x.status === 'outline') : undefined),
        failed: () => finish(own!, ['done', 'failed'], 'The rest'),
        complete: () => sessions.finish(own!, 'completed'),
        stop: () => sessions.finish(own!, 'stopped'),
        write: () => { sessions.send(own!, 'Go on'); orchestrator.ownerWrote(own!); },
        done: () => phases.end(phase.id, { how: 'done' }),
        go_on: () => phases.end(phase.id, { how: 'go_on' }),
        move: () => phases.end(phase.id, { how: 'move', into: next() < 0.5 ? null : pick(plan.phases).id }),
        by_hand: () => records.setStatus(phase.id, pick(['done', 'dropped', 'outline', 'ready'] as const), { reason: 'x' }),
        add: () => plan.phases.length < 6 && records.addPhase(id, { title: `New ${step}` }, 'owner'),
        answer: () => records.answerChange(plan.changes[0].id, next() < 0.5, plan.version),
        update: () => make(() => finishes.again(id, { version: plan.version }), trip),
        update_and_start: () => make(() => finishes.again(id, { version: plan.version, start: form(phase.id) }), trip),
        propose: async () => { if ((await p.propose({ items: [], documents: p.proposal().documents.map((d) => ({ ...d, body: `${step}` })) })).failed) throw new Error('refused'); },
        create: () => make(() => finishes.create(plan.proposal!.id, { version: plan.version, leave_out: [], start: next() < 0.5 }), trip),
        put_away: () => finishes.drop(plan.proposal!.id),
        merge: () => review('merge', pick(reviews())),
        close: () => review('close', pick(reviews())),
        later: () => phases.putOff(phase.id),
        restart: () => phases.resume(),
      };
      // half of the time what fits, so that a way gets further
      const fits = plan.proposal ? ['create', 'put_away'] : phase.ended?.choose ? ['go_on', 'move', 'done', 'complete'] : phase.status === 'running' ? ['met', 'left', 'failed'] : ['start', 'update_and_start', 'answer', 'merge', 'close'];
      const name = pick(next() < 0.5 ? fits : Object.keys(acts));
      log.push(`${name} ${phase.position}`);
      try {
        await acts[name]();
        seen.add(name);
      } catch { /* refused: nothing changed */ }
      await tick();

      const now = p.plan();
      const why = `run ${run}: ${log.join(', ')} → ${p.statuses().join(' ')}`;
      expect(now.phases.filter((x) => x.status === 'running' || x.status === 'ready').length, why).toBe(now.state === 'open' ? 1 : 0);
      const at = now.phases.find((x) => x.status === 'running' || x.status === 'ready');
      if (at?.status === 'running') {
        const closed = FINAL_STATUSES.includes(session(at.orchestration_id!));
        expect(closed ? phases.inbox(() => true).map((x) => [x.kind, x.phase_id]) : 'its session', why).toEqual(closed ? [['choose', at.id]] : 'its session');
        expect(closed && at.ended?.met, why).toBeFalsy();
      }
      // one that waits for its documents has some to wait for, or the plan says that writing them stopped
      if (at?.start_when_merged) expect(reviews().length > 0 || finishState(now).startsWith('stopped'), why).toBe(true);
    }

    const why = `run ${run}: ${log.join(', ')}`;
    // from here its owner can start the phase that is ready, once they answered what waits for them
    if (p.plan().phases.some((x) => x.status === 'ready')) {
      while (p.plan().changes.length) records.answerChange(p.plan().changes[0].id, true, p.plan().version);
      if (p.plan().proposal) finishes.drop(p.plan().proposal!.id);
      for (const x of reviews()) await review('merge', x);
      await tick();
      const ready = p.plan().phases.find((x) => x.status === 'ready');
      if (ready) expect(() => phases.start(ready.id, form(ready.id), owner), why).not.toThrow();
    }
    // and get to the end of the plan, with the buttons that are there
    for (let i = 0; i < 20 && p.plan().state === 'open'; i++) {
      const at = p.plan().phases.find((x) => x.status === 'running' || x.status === 'ready')!;
      if (at.status === 'ready') records.setStatus(at.id, 'done', {});
      else if (at.ended) phases.end(at.id, { how: 'done' });
      else sessions.finish(at.orchestration_id!, 'stopped');
      await tick();
    }
    expect(p.plan().state, why).toBe('closed');
    // the last update of its documents too
    if (p.plan().proposal) finishes.drop(p.plan().proposal!.id);
    if (s.ctx.records.view(id, { user: owner, legacy: false }).documents_behind.length) await make(() => finishes.again(id, { version: p.plan().version }), null);
    for (const x of reviews()) await review('merge', x);
    expect(records.view(id, { user: owner, legacy: false }).documents_behind, why).toEqual([]);
  }
  expect([...seen].sort()).toEqual(['add', 'answer', 'by_hand', 'close', 'complete', 'create', 'done', 'failed', 'go_on', 'later', 'left', 'merge', 'met', 'move', 'propose', 'put_away', 'restart', 'start', 'stop', 'update', 'update_and_start', 'write']);
});
