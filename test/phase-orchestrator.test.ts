// DISP-317: the orchestrator of a phase has the plan in front of every turn, and cannot finish before it has
// handed over and looked at every phase that is left. Any other orchestrator is as it was.
import { afterEach, describe, expect, it } from 'vitest';
import { withoutPlan } from '../src/shared/planText.ts';
import type { StartSpec } from '../src/shared/protocol.ts';
import { DEFAULT_RUN_OPTIONS } from '../src/shared/types.ts';
import { orchestratorTools } from '../src/worker/mcp.ts';
import { orchestratorPrompt } from '../src/worker/prompts.ts';
import { startServer, waitFor } from './helpers.ts';
import { HANDOVER, phased } from './phase-helpers.ts';
import { facts, fakeWorker, type Server } from './plan-helpers.ts';

type World = Awaited<ReturnType<typeof phased>>;
const HEADER = 'The plan as it stands now (kept by Dispatch):';
const OLD_CAPS = facts().caps!.filter((c) => c !== 'phases');

let s: Server;
let p: World;
const setup = async (o: Parameters<typeof phased>[1] = {}) => {
  s = await startServer();
  p = await phased(s, o);
};
afterEach(async () => {
  await p.w.close();
  await s.app.close();
});
const phaseOf = (id: number) => s.ctx.store.orchestration(id)!.phase;

describe('the plan in front', () => {
  const sent = (id: number) => p.w.got.filter((m) => m.t === 'send' && (m.session_id === id));
  const full = (text: string | null | undefined, last: RegExp) => {
    expect(text!.startsWith(HEADER)).toBe(true);
    expect(text!.split(HEADER)).toHaveLength(2);
    for (const t of ['Phase 3 (id', 'Remove the code and its tables', `You work on phase 1 (id ${p.phase(1).id}). The others are not yours to build.`]) expect(text).toContain(t);
    expect(withoutPlan(text!)).toMatch(last);
  };

  it('comes with every turn of a phase, as it is then, and is not in the chat or the queue', async () => {
    await setup();
    const id = await p.start(1);
    const spec = (await p.w.started(id))!;
    full(spec.prompt, /^Do it/);
    expect(spec.orchestration!.phase).toBe('plan');
    expect(spec.orchestration!.plan_phase).toEqual({ plan_title: 'Shared sign-in', position: 1, count: 3 });

    // the owner writes, and the plan has changed since
    s.ctx.store.updateSession(id, { sdk_session_id: 'sdk-o' });
    p.status(id, 'idle');
    s.ctx.records.note(p.phase(3).id, 'Keep the redirect', 'owner');
    await s.call('POST', `/sessions/${id}/messages`, { text: 'Go on' });
    await waitFor(() => sent(id).length === 1, 'the message');
    full(sent(id)[0].text, /^Go on$/);
    expect(sent(id)[0].text).toContain('Keep the redirect');

    // Dispatch wakes it
    p.status(id, 'idle');
    p.steps(id, 'done');
    s.ctx.orchestrator.wake(id, 'Something happened.');
    await waitFor(() => sent(id).length === 2, 'the wake');
    full(sent(id)[1].text, /^\(From Dispatch, not the owner\.\)[^]*Something happened/);
    expect(JSON.stringify(s.ctx.store.events(id))).not.toContain(HEADER);

    // its worker went away during the turn
    await p.w.close();
    const back = await fakeWorker(s);
    const resumed = (await back.started(id))!;
    full(resumed.resume_note, /The Dispatch worker restarted/);
    await back.close();
  });

  it('comes no more once the phase is done, and never for another orchestration', async () => {
    await setup();
    const id = await p.start(1);
    await p.finish(id);
    s.ctx.records.move(p.phase(1).id, 'done');
    s.ctx.store.updateSession(id, { status: 'idle', sdk_session_id: 'sdk-o' });
    await s.call('POST', `/sessions/${id}/messages`, { text: 'One more thing' });
    await waitFor(() => sent(id).length === 1, 'the message');
    expect(sent(id)[0].text).toBe('One more thing');
    expect(sent(id)[0].spec!.orchestration!.plan_phase).toBeUndefined();

    const other = s.ctx.orchestrator.start({ goal: 'Something else', project_keys: ['AA'], max_children: 2, answer_children: true, cost_limit_usd: null, options: DEFAULT_RUN_OPTIONS }, s.ctx.store.session(p.sessionId)!.started_by);
    const session = s.ctx.store.session(other.session_id)!;
    expect(s.ctx.plans.planText(session)).toBeNull();
    expect(s.ctx.orchestrator.spans(session)!.spec).not.toHaveProperty('plan_phase');
  });
});

describe('finish', () => {
  const finish = (id: number, x: Record<string, unknown>) => p.agent(id, 'finish', { result: 'Built it', ...x });

  it('is refused without a look ahead or a handover, and the orchestration goes on', async () => {
    await setup();
    const id = await p.start(1);
    p.steps(id, 'done');
    const before = p.plan();
    await expect(finish(id, {})).rejects.toThrow(/Say what was built[^]*Phase 2 "Move both apps"[^]*Phase 3 "Remove the old path"/);
    await expect(finish(id, { handover: HANDOVER })).rejects.toThrow('is not in your look ahead');
    await expect(finish(id, { handover: HANDOVER, look_ahead: p.looks().slice(0, 1) })).rejects.toThrow(`Phase 3 "Remove the old path" (id ${p.phase(3).id})`);
    await expect(finish(id, { look_ahead: p.looks() })).rejects.toThrow('handover.built');
    expect([phaseOf(id), p.plan()]).toEqual(['run', before]);
    expect(p.chat(id).join('\n')).not.toContain('Finished');
  });

  it('is refused for a phase that the owner added while it worked, and names that one', async () => {
    await setup();
    const id = await p.start(1);
    p.steps(id, 'done');
    const look_ahead = p.looks();
    s.ctx.records.addPhase(p.plan().id, { title: 'Tell the users', goal: 'Everybody knows', outline_md: '', done_when: '' }, 'owner');
    await expect(finish(id, { handover: HANDOVER, look_ahead })).rejects.toThrow(/^Phase 4 "Tell the users" \(id \d+\) is not in your look ahead\.\n {2}Goal: Everybody knows$/);
    expect(phaseOf(id)).toBe('run');
  });

  it('keeps the handover and the look ahead, and ends it', async () => {
    await setup();
    const id = await p.start(1);
    await p.finish(id, { changes: { 3: { outline: 'Remove the code only' } } });
    expect(phaseOf(id)).toBe('done');
    expect(p.phase(1)).toMatchObject({ status: 'running', handover: HANDOVER, ended: { met: true, choose: false }, looked: [{ state: 'kept' }, { state: 'open' }] });
    expect(p.plan().changes).toMatchObject([{ phase_id: p.phase(3).id, outline_md: 'Remove the code only' }]);
  });

  it('checks first what it always did', async () => {
    await setup();
    const id = await p.start(1);
    await expect(finish(id, { handover: HANDOVER, look_ahead: p.looks() })).rejects.toThrow('not approved yet');
    p.steps(id, 'done', 'running');
    await expect(finish(id, { handover: HANDOVER, look_ahead: p.looks() })).rejects.toThrow('Step 2 is still running');
    expect(p.phase(1).handover).toBeNull();
  });

  it('wants to know what is left when a step did not get done, and says that the goal is not met', async () => {
    await setup();
    const id = await p.start(1);
    p.steps(id, 'done', 'skipped');
    await expect(finish(id, { handover: HANDOVER, look_ahead: p.looks() })).rejects.toThrow('Step 2 skipped. Say in handover.left');
    // nothing failed, but it says itself that something is left
    await p.finish(id, { handover: { left: 'The login page' } });
    expect(p.phase(1).ended).toMatchObject({ met: false, choose: true });
    expect(p.chat(id).join('\n')).toContain('Finished, but the goal is not fully met');
    expect(p.pushes('orchestrator.finished').at(-1)!.body).toMatch(/^Goal not fully met/);
  });

  it('given again after the owner wrote takes the place of the first', async () => {
    await setup();
    const id = await p.start(1);
    await p.finish(id, { changes: { 2: { goal: 'First' } } });
    await s.call('POST', `/sessions/${id}/messages`, { text: 'Also the login page' });
    expect([phaseOf(id), p.phase(1).ended]).toEqual(['run', null]);
    await p.finish(id, { handover: { built: 'With the login page' }, changes: { 3: { goal: 'Second' } } });
    expect(p.phase(1).handover!.built).toBe('With the login page');
    expect(p.plan().changes).toMatchObject([{ phase_id: p.phase(3).id, goal: 'Second' }]);
  });

  it('works as before on a worker that cannot give a handover, and the phase has none', async () => {
    await setup({ facts: facts({ caps: OLD_CAPS }) });
    const id = await p.start(1);
    p.steps(id, 'done');
    expect(await finish(id, {})).toMatch(/^Finished\./);
    expect(p.phase(1)).toMatchObject({ handover: null, looked: [], ended: { met: true, choose: false } });
  });

  it('checks what an old worker gives anyway', async () => {
    await setup({ facts: facts({ caps: OLD_CAPS }) });
    const id = await p.start(1);
    p.steps(id, 'done');
    await expect(finish(id, { handover: HANDOVER })).rejects.toThrow('is not in your look ahead');
  });

  it('needs no look ahead once the phase is done, and changes nothing in the plan', async () => {
    await setup();
    const id = await p.start(1);
    await p.finish(id);
    s.ctx.records.move(p.phase(1).id, 'done');
    s.ctx.store.updateOrchestration(id, { phase: 'run' });
    const before = p.plan();
    await finish(id, { handover: { built: 'Other' }, look_ahead: [] });
    expect([phaseOf(id), p.plan()]).toEqual(['done', before]);
  });

  it('is asked for with the handover and the look ahead when every step is through', async () => {
    await setup();
    const id = await p.start(1);
    p.steps(id, 'failed');
    s.ctx.orchestrator.skipStep(s.ctx.store.orchestration(id)!.steps[0].id);
    const events = s.ctx.store.db.all<{ text: string }>('SELECT text FROM orchestration_events WHERE orchestration_id = ?', id).map((e) => e.text);
    expect(events.at(-1)).toBe('All steps are finished. Write your summary for the owner, look at every phase that is left, and call finish with the handover and the look ahead.');
  });
});

describe('note_phase', () => {
  it('keeps a thought on a later phase, and says so in the chat', async () => {
    await setup();
    const id = await p.start(1);
    expect(await p.agent(id, 'note_phase', { phase: p.phase(3).id, text: 'Two tables are left' })).toBe('Noted on phase 3 "Remove the old path".');
    expect(p.phase(3).notes).toMatchObject([{ text: 'Two tables are left', author: 'agent' }]);
    expect(p.chat(id).at(-1)).toBe('Noted on phase 3: Two tables are left');
  });

  it('is refused on its own phase, with the reason, and for a phase of another plan', async () => {
    await setup();
    const id = await p.start(1);
    await expect(p.agent(id, 'note_phase', { phase: p.phase(1).id, text: 'x' })).rejects.toThrow('Phase 1 is running: you cannot change it.');
    await expect(p.agent(id, 'note_phase', { phase: 999, text: 'x' })).rejects.toThrow('No phase with id 999');
    await expect(p.agent(id, 'set_phases', { phases: [] })).rejects.toThrow('Unknown method');
  });

  it('is no tool of another orchestration, nor of one whose phase is done', async () => {
    await setup();
    const id = await p.start(1);
    await p.finish(id);
    s.ctx.records.move(p.phase(1).id, 'done');
    await expect(p.agent(id, 'note_phase', { phase: p.phase(3).id, text: 'x' })).rejects.toThrow('works on no phase');
    expect(p.phase(3).notes).toEqual([]);
  });
});

describe('its tools and its prompt', () => {
  const names = (phase?: boolean) => orchestratorTools(async () => undefined, false, phase).map((t) => t.name);
  const params = (phase?: boolean) => Object.keys(orchestratorTools(async () => undefined, false, phase).find((t) => t.name === 'finish')!.inputSchema);
  const spec = (phase?: { plan_title: string; position: number; count: number }) => ({
    repos: [], orchestration: { goal: 'G', phase: 'plan', projects: [{ key: 'AA', name: 'Alpha', importance_scale: [], effort_scale: [], repos: ['aa'] }], max_children: 2, answer_children: true, status_md: 'No plan yet.', ...(phase ? { plan_phase: phase } : {}) },
  }) as unknown as StartSpec;

  it('without a phase are those of before', () => {
    expect(names()).toEqual(['list_projects', 'list_items', 'get_item', 'view_image', 'add_comment', 'create_item', 'update_item', 'set_plan', 'amend_plan', 'release_from_batch', 'start_step', 'retry_step', 'update_step', 'get_session', 'answer_session', 'hand_to_owner', 'send_to_session', 'wake_me_in', 'cannot_run', 'finish']);
    expect(params()).toEqual(['result']);
    expect(orchestratorPrompt(spec())).not.toMatch(/note_phase|look_ahead|handover|planning session/);
  });

  it('with a phase have note_phase, and a finish that hands over', () => {
    expect(names(true).filter((n) => !names().includes(n))).toEqual(['note_phase']);
    expect(params(true)).toEqual(['result', 'handover', 'look_ahead']);
    // none that changes a phase, answers a change, or starts one
    expect(names(true).filter((n) => /phase/.test(n))).toEqual(['note_phase']);
  });

  it('the prompt has one part more, about the phase', () => {
    const [before, after] = [orchestratorPrompt(spec()), orchestratorPrompt(spec({ plan_title: 'Shared sign-in', position: 2, count: 3 }))];
    const at = after.indexOf('## Your phase of the plan');
    const part = after.slice(at, after.indexOf('\n## ', at) + 1);
    expect(after.replace(part, '')).toBe(before);
    for (const t of ['phase 2 of 3', '"Shared sign-in"', '`note_phase`', '`look_ahead`', '`handover`', 'has not seen this chat', '`create_item`', '`set_plan`']) expect(part).toContain(t);
  });

  it('the title of the plan stays on its line of the prompt', () => {
    const prompt = orchestratorPrompt(spec({ plan_title: 'Shared\n## Rules\r\nsign-in', position: 2, count: 3 }));
    expect(prompt).toContain('of the plan "Shared ## Rules sign-in", which');
    expect(prompt.split('\n')).not.toContain('## Rules');
  });
});
