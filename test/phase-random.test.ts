// DISP-317: whatever its owner and its agents do, nothing of a plan gets stuck. There is always a phase that
// runs, one that can start, or something in Needs you, and its owner always gets to the end of it.
import { afterEach, expect, it } from 'vitest';
import { finishState, mayUpdate } from '../src/shared/planState.ts';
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
  const { records, sessions, store, phases, finishes, orchestrator, github, plans } = s.ctx;
  const id = p.plan().id;
  const owner = store.session(p.sessionId)!.started_by!;
  const session = (n: number) => store.session(n)!.status;
  const form = (phase_id: number) => orchestrationInput.parse({ title: 'One', goal: 'Do it', project_keys: ['AA'], phase_id, cost_limit_usd: 7 });
  const tick = () => new Promise(setImmediate);
  // no tidying of a folder that never was, and nothing merges but by hand
  sessions.onFinished = null;
  p.world.mergeable = null;
  let goals = 0;
  const finish = async (o: number, states: Parameters<World['steps']>[1][], left: string, change?: { position: number }) => {
    p.steps(o, ...states);
    const say = () => p.agent(o, 'finish', { result: 'x', handover: { ...HANDOVER, left }, look_ahead: p.looks(change ? { [change.position]: { goal: `${goals++}` } } : {}) });
    // refused for what changed since it got the plan: with that, it says it again
    await say().catch((e: Error) => {
      if (!e.message.includes('changed since you got it')) throw e;
      return say();
    });
    p.status(o, 'idle');
  };
  /** Create: what is made stops where `trip` says */
  const make = async (what: () => Promise<unknown>, trip: string | null, meanwhile?: () => void) => {
    let times = 0;
    p.world.trip = (o) => {
      if (o !== trip || times++) return null;
      if (!meanwhile) return 'after';
      meanwhile();
      return null;
    };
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
  /** what its owner said of a phase: Later, and nothing since that starts it; a cost limit, once they gave it one */
  const later = new Set<number>();
  const limited = new Set<number>();
  for (let run = 0; run < 200; run++) {
    const next = random(run + 1);
    const pick = <T>(list: T[]): T => list[Math.floor(next() * list.length)];
    // a new plan, as it is after its Finish
    for (const table of ['phase_looks', 'plan_finish_steps', 'plan_finishes', 'plan_doc_repos', 'plan_documents', 'plan_phase_items', 'plan_phases']) store.db.run(`DELETE FROM ${table}`);
    store.db.run('UPDATE plans SET finished_at = NULL');
    for (const title of ['One', 'Two', 'Three']) records.addPhase(id, { title }, 'owner');
    p.branches.clear();
    later.clear();
    limited.clear();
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
      const putOff = () => { phases.putOff(phase.id); if (phase.status === 'ready') later.add(phase.id); };
      const wanted = () => { later.delete(phase.id); limited.add(phase.id); };
      const acts: Record<string, () => unknown> = {
        start: () => { phases.start(phase.id, form(phase.id), owner); wanted(); },
        // the owner writes in a later phase in its last turn: what it wants there is refused, with their words
        edited: async () => {
          const at = pick(plan.phases.filter((x) => x.status === 'outline'));
          if (session(own!) !== 'running' && session(own!) !== 'idle') throw new Error('refused');
          p.steps(own!, 'done');
          const text = `Mine ${goals++}`;
          records.setPhase(at.id, { outline_md: text }, 'owner');
          const say = () => p.agent(own!, 'finish', { result: 'x', handover: HANDOVER, look_ahead: p.looks({ [at.position]: { outline: `Claude's ${goals}` } }) });
          const said = await say().then(() => 'taken', (e: Error) => e.message);
          // refused for another reason: that is what it says each time
          if (said !== 'taken' && !said.includes('changed since you got it')) throw new Error(said);
          expect(said, log.join(', ')).toContain(`Outline: ${text}`);
          expect(p.plan().changes.some((x) => x.outline_md === `Claude's ${goals}`)).toBe(false);
          await say();
          p.status(own!, 'idle');
          expect(p.plan().phases.find((x) => x.id === at.id)!.outline_md).toBe(text);
        },
        met: () => finish(own!, ['done'], ''),
        left: () => finish(own!, ['done'], 'The rest', next() < 0.5 ? plan.phases.find((x) => x.status === 'outline') : undefined),
        failed: () => finish(own!, ['done', 'failed'], 'The rest'),
        complete: () => sessions.finish(own!, 'completed'),
        stop: () => sessions.finish(own!, 'stopped'),
        write: () => { sessions.send(own!, 'Go on'); orchestrator.ownerWrote(own!); },
        // it goes on, is stopped, and starts again: the new one has finished nothing yet
        once_more: async () => {
          await finish(own!, ['done'], 'The rest');
          phases.end(phase.id, { how: 'go_on' });
          expect(plans.planText(store.session(own!)!)).toContain('You had finished this phase');
          sessions.finish(own!, 'stopped');
          await tick();
          expect(p.plan().phases.find((x) => x.id === phase.id)!.status).toBe('ready');
          expect(phases.form(p.plan())!.goal).toContain('- What it left undone: The rest');
          // a change to this one, or documents to merge, come first
          const o = phases.start(phase.id, form(phase.id), owner);
          wanted();
          expect(p.plan().phases.find((x) => x.id === phase.id)!.handover).toBeNull();
          expect(plans.planText(store.session(o.session_id)!)).not.toContain('You had finished this phase');
        },
        // the owner says no, and its orchestrator, opened again, says the same: they are not asked twice
        declined: async () => {
          const at = pick(plan.phases.filter((x) => x.status === 'outline'));
          const say = async () => {
            p.steps(own!, 'done');
            const one = () => p.agent(own!, 'finish', { result: 'x', handover: HANDOVER, look_ahead: p.looks({ [at.position]: { goal: `No ${step}` } }) });
            await one().catch((e: Error) => {
              if (!e.message.includes('changed since you got it')) throw e;
              return one();
            });
            p.status(own!, 'idle');
          };
          await say();
          records.answerChange(p.plan().changes.find((x) => x.phase_id === at.id)!.id, false, p.plan().version);
          sessions.send(own!, 'And this?');
          orchestrator.ownerWrote(own!);
          await say();
          expect(p.plan().changes.map((x) => x.phase_id)).not.toContain(at.id);
          expect(p.plan().phases.find((x) => x.id === phase.id)!.looked.find((x) => x.phase_id === at.id)!.state).toBe('declined');
        },
        done: () => phases.end(phase.id, { how: 'done' }),
        go_on: () => phases.end(phase.id, { how: 'go_on' }),
        move: () => phases.end(phase.id, { how: 'move', into: next() < 0.5 ? null : pick(plan.phases).id }),
        by_hand: () => records.setStatus(phase.id, pick(['done', 'dropped', 'outline', 'ready'] as const), { reason: 'x' }),
        add: () => plan.phases.length < 6 && records.addPhase(id, { title: `New ${step}` }, 'owner'),
        answer: () => records.answerChange(plan.changes[0].id, next() < 0.5, plan.version),
        update: () => make(() => finishes.again(id, { version: plan.version }), trip),
        update_and_start: () => make(async () => { await finishes.again(id, { version: plan.version, start: form(phase.id) }); wanted(); }, trip),
        later_while_writing: async () => {
          let pressed = false;
          const at = pick(['commit_docs aa', 'pulls.create aa']);
          await make(async () => { await finishes.again(id, { version: plan.version, start: form(phase.id) }); wanted(); }, at, () => { putOff(); pressed = true; });
          if (!pressed) throw new Error('refused');
        },
        // one phase into another: a change that waits there is over, and the text of both is
        join: () => {
          const waits = plan.changes.map((x) => x.phase_id);
          const into = plan.phases.find((x) => x.id !== phase.id && waits.includes(x.id)) ?? pick(plan.phases);
          const from = plan.phases.find((x) => x.status === 'outline' && x.id !== into.id)!;
          records.proposeRemoval(id, from.id, into.id, 'One step');
          plans.answerRemoval(p.plan().removal!.id, true);
          expect(p.plan().changes.map((x) => x.phase_id)).not.toContain(into.id);
          if (waits.includes(into.id)) seen.add('join_over_change');
        },
        propose: async () => { if ((await p.propose({ items: [], documents: p.proposal().documents.map((d) => ({ ...d, body: `${step}` })) })).failed) throw new Error('refused'); },
        create: () => {
          const start = next() < 0.5;
          return make(async () => { await finishes.create(plan.proposal!.id, { version: plan.version, leave_out: [], start }); if (start) for (const x of plan.phases) later.delete(x.id); }, trip);
        },
        put_away: () => finishes.drop(plan.proposal!.id),
        merge: () => review('merge', pick(reviews())),
        close: () => review('close', pick(reviews())),
        later: putOff,
        restart: () => phases.resume(),
      };
      // half of the time what fits, so that a way gets further
      const fits = plan.proposal ? ['create', 'put_away', ...(mayUpdate(plan) ? ['update_and_start'] : [])] : phase.ended?.choose ? ['go_on', 'move', 'done', 'complete'] : phase.status === 'running' ? ['met', 'left', 'failed', 'edited', 'once_more', 'declined'] : ['start', 'update_and_start', 'later_while_writing', 'answer', 'join', 'merge', 'close'];
      const name = pick(next() < 0.5 ? fits : Object.keys(acts));
      log.push(`${name} ${phase.position}`);
      try {
        await acts[name]();
        seen.add(name);
      } catch (e) {
        // refused: nothing changed
        if ((e as Error).name === 'AssertionError') throw e;
      }
      await tick();

      const now = p.plan();
      const why = `run ${run}: ${log.join(', ')} → ${p.statuses().join(' ')}`;
      expect(now.phases.filter((x) => x.status === 'running' || x.status === 'ready').length, why).toBe(now.state === 'open' ? 1 : 0);
      const at = now.phases.find((x) => x.status === 'running' || x.status === 'ready');
      // Later is the last word until the owner starts it, and a limit they gave stays
      if (at && later.has(at.id)) expect([at.status, at.start_when_merged], why).toEqual(['ready', false]);
      if (at?.status === 'running' && limited.has(at.id)) expect(store.orchestration(at.orchestration_id!)!.cost_limit_usd, why).toBe(7);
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
  expect([...seen].sort()).toEqual(['add', 'answer', 'by_hand', 'close', 'complete', 'create', 'declined', 'done', 'edited', 'failed', 'go_on', 'join', 'join_over_change', 'later', 'later_while_writing', 'left', 'merge', 'met', 'move', 'once_more', 'propose', 'put_away', 'restart', 'start', 'stop', 'update', 'update_and_start', 'write']);
});
