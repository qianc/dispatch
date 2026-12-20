import { describe, expect, it } from 'vitest';
import { finishOptions } from '../src/server/orchestrator.ts';
import { Scheduler, latestSlot } from '../src/server/scheduler.ts';
import { DEFAULT_RUN_OPTIONS } from '../src/shared/types.ts';
import { dispatchMcp } from '../src/worker/mcp.ts';
import { orchestratorPrompt } from '../src/worker/prompts.ts';
import { OWNER } from './helpers.ts';
import { setup } from './orchestrator-helpers.ts';

// DISP-307: a schedule with run kind "prompt" runs a whole goal as an unattended orchestration over
// its projects (its own and its neighbours): it files items, its first plan approves itself, and it
// finishes as the schedule says. A run that changes nothing closes by itself with its report.
type Tools = { instance: { _registeredTools: Record<string, unknown> } };

async function prompted() {
  const t = await setup();
  await t.s.call('PATCH', '/projects/AA', { neighbours: ['BB'] });
  const schedule = async (body: Record<string, unknown> = {}) =>
    t.s.call('POST', '/projects/AA/schedules', { name: 'Docs', at_time: '03:00', run_kind: 'prompt', prompt_md: 'Review AA and BB, update the docs.', project_keys: ['AA', 'BB'], ...body });
  const run = async (id: number) => (await t.s.call('POST', `/schedules/${id}/run`));
  return { ...t, schedule, run };
}

describe('prompt schedules', () => {
  it('needs a prompt and projects within cross-project access, and no repos', async () => {
    const t = await prompted();
    expect((await t.schedule({ prompt_md: ' ' })).data.error).toMatch(/needs its prompt/);
    expect((await t.schedule({ project_keys: null })).data.error).toMatch(/at least one project/);
    // CC is not a neighbour of AA
    const far = await t.schedule({ project_keys: ['AA', 'CC'] });
    expect(far.status).toBe(400);
    expect(far.data.error).toMatch(/CC is not a neighbour of AA/);
    expect((await t.schedule({ repo_ids: [t.store.repos(t.store.projectByKey('AA')!.id)[0].id] })).status).toBe(400);
    // the other kinds take no prompt
    expect((await t.s.call('POST', '/projects/AA/schedules', { name: 'x', at_time: '03:00', prompt_md: 'Do it' })).status).toBe(400);
    const ok = await t.schedule();
    expect(ok.status).toBe(200);
    expect(ok.data).toMatchObject({ run_kind: 'prompt', finish: 'review', project_ids: [t.store.projectByKey('AA')!.id, t.store.projectByKey('BB')!.id] });
    const [view] = (await t.s.call('GET', '/projects/AA/schedules')).data;
    expect(view.project_keys).toEqual(['AA', 'BB']);
    // BB's list shows the run of AA that works in it
    expect((await t.s.call('GET', '/projects/BB/schedules')).data).toEqual([expect.objectContaining({ id: ok.data.id, project_key: 'AA' })]);
    expect((await t.s.call('GET', '/run-kinds')).data[0]).toMatchObject({ id: 'prompt', title: 'Prompt' });
    // back to the planner: the prompt goes with the kind
    const back = await t.s.call('PATCH', `/schedules/${ok.data.id}`, { run_kind: null });
    expect(back.data).toMatchObject({ run_kind: null, prompt_md: null, project_ids: null, finish: null });
    await t.s.app.close();
  });

  it('maps the finish option onto its batches\' options', () => {
    expect(finishOptions(DEFAULT_RUN_OPTIONS, 'review')).toMatchObject({ auto_merge: 'off' });
    expect(finishOptions(DEFAULT_RUN_OPTIONS, 'merge')).toMatchObject({ auto_merge: 'github', deploy: false });
    expect(finishOptions({ ...DEFAULT_RUN_OPTIONS, auto_merge: 'local' }, 'deploy')).toMatchObject({ auto_merge: 'local', deploy: true });
  });

  it('starts an unattended orchestration at its slot, one at a time; its first plan approves itself', async () => {
    const t = await prompted();
    const sc = (await t.schedule({ finish: 'merge' })).data;
    const sched = new Scheduler(t.store, t.s.ctx.sessions, t.s.ctx.bus, t.s.ctx.orchestrator);
    const today = new Date();
    const slot = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 3, 0);
    expect(t.store.schedule(sc.id)!.last_slot).toBe(latestSlot(sc, today)!.toISOString());
    t.store.updateSchedule(sc.id, { last_slot: null });
    sched.tick(new Date(slot.getTime() + 60_000));
    const session = t.store.session(t.store.schedule(sc.id)!.last_session_id!)!;
    expect(session).toMatchObject({ kind: 'orchestrator', schedule_id: sc.id, title: 'Scheduled: Docs', started_by: OWNER });
    expect(session.initial_prompt).toMatch(/Nobody is watching this run[\s\S]*cannot_run/);
    const o = t.s.ctx.orchestrator.view(session.id);
    expect(o).toMatchObject({ unattended: true, goal: 'Review AA and BB, update the docs.', project_keys: ['AA', 'BB'], options: expect.objectContaining({ auto_merge: 'github', deploy: false }) });
    // its prompt says nobody approves, and it has the tool to stop
    const spec = t.s.ctx.sessions.spec(session, '', null, null);
    expect(spec.orchestration?.unattended).toBe(true);
    expect(orchestratorPrompt(spec)).toContain('## A scheduled run: nobody is watching');
    const tools = Object.keys((dispatchMcp('orchestrator', async () => null) as unknown as Tools).instance._registeredTools);
    expect(tools).toContain('cannot_run');
    // a second run while this one is open is refused
    const again = await t.run(sc.id);
    expect(again.status).toBe(409);
    expect(t.store.schedule(sc.id)!.last_error).toMatch(/has not finished yet/);

    // it files an item, then plans it: approved at once, and its step starts with the schedule's finish
    t.status(session.id, 'running');
    const filed = await t.rpc(session.id, 'create_item', { project_key: 'BB', title: 'Docs are stale', type: 'backlog' }) as { key: string };
    const said = await t.rpc(session.id, 'set_plan', { plan_md: 'One step.', steps: [{ title: 'Docs', project_key: 'BB', prompt: 'Update them.', item_keys: [filed.key] }] });
    expect(said).toMatch(/approved/);
    const planned = t.s.ctx.orchestrator.view(session.id);
    expect(planned).toMatchObject({ phase: 'run', plan_approved: true });
    const child = await t.startStep(session.id, planned.steps[0].id);
    expect(t.store.session(child)!.options).toMatchObject({ auto_merge: 'github', deploy: false });
    t.status(session.id, 'idle');
    await new Promise((r) => setTimeout(r, 30));
    expect(t.pushes.map((p) => p.title)).not.toContain('Scheduled: Docs: plan ready to approve');
    await t.s.app.close();
  });

  it('a run with nothing to do closes by itself, with its report in the source', async () => {
    const t = await prompted();
    const sc = (await t.schedule()).data;
    const id = (await t.run(sc.id)).data.id;
    t.status(id, 'running');
    await t.rpc(id, 'finish', { result: 'Checked AA and BB: the docs are current.' });
    t.status(id, 'idle');
    await new Promise((r) => setTimeout(r, 30));
    expect(t.store.session(id)).toMatchObject({ status: 'completed', last_text: 'Checked AA and BB: the docs are current.' });
    expect(t.pushes).toEqual([]);
    const src = t.store.sources(t.store.projectByKey('AA')!.id).find((x) => x.session_id === id);
    expect(src?.body_md).toBe('Checked AA and BB: the docs are current.');
    await t.s.app.close();
  });

  it('stops and tells the owner when the goal is unclear; their reply makes it watched again', async () => {
    const t = await prompted();
    const sc = (await t.schedule()).data;
    const id = (await t.run(sc.id)).data.id;
    t.status(id, 'running');
    await t.rpc(id, 'cannot_run', { reason: 'Which support site repo?' });
    t.status(id, 'idle');
    await new Promise((r) => setTimeout(r, 30));
    expect(t.pushes.map((p) => p.title)).toEqual(['Scheduled: Docs: waiting for you']);
    expect(t.s.ctx.orchestrator.view(id).phase).toBe('plan');
    t.s.ctx.orchestrator.ownerWrote(id);
    expect(t.s.ctx.orchestrator.view(id).unattended).toBe(false);
    const a = await t.item('AA', 'Docs');
    await t.rpc(id, 'set_plan', { plan_md: 'x', steps: [{ title: 'Docs', project_key: 'AA', prompt: '', item_keys: [a.key] }] });
    expect(t.s.ctx.orchestrator.view(id)).toMatchObject({ phase: 'plan', plan_approved: false });
    // a watched orchestration has no cannot_run
    await expect(t.rpc(id, 'cannot_run', { reason: 'x' })).rejects.toThrow(/Only a scheduled run/);
    await t.s.app.close();
  });

  it('a batch told not to deploy merges without deploying', async () => {
    const t = await setup();
    const p = await t.approved({ options: { ...DEFAULT_RUN_OPTIONS, auto_merge: 'github', deploy: false } });
    const child = await t.startStep(p.id, p.first.id);
    const repo = t.store.repos(t.store.session(child)!.project_id!)[0];
    await t.s.call('PATCH', `/repos/${repo.id}`, { deploy_command: 'make deploy' });
    let sent = 0;
    t.s.ctx.hub.send = () => { sent++; return true; };
    const pr = t.pr(child, 'merged');
    (t.s.ctx.github as unknown as { deploy(pr: unknown): void }).deploy(pr);
    expect(sent).toBe(0);
    expect(t.events(child).some((e) => e.includes('not deployed'))).toBe(true);
    expect(t.store.step(p.first.id)!.state).toBe('done');
    await t.s.app.close();
  });
});
