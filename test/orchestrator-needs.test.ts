import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { orchestratorPrompt } from '../src/worker/prompts.ts';
import { setup, type Setup } from './orchestrator-helpers.ts';

// DISP-270: a batch's workspace is removed when its session ends, so a file reaches a later step
// only through the merge of the step that made it.
describe('orchestrator: files between steps', () => {
  let t: Setup;
  beforeEach(async () => { t = await setup(); });
  afterEach(() => t.s.app.close());

  const plan = async (steps: Record<string, unknown>[], plan_md = '') => {
    const a = await t.item('AA', 'Make data');
    const b = await t.item('AA', 'Use data');
    const id = t.start().session_id;
    const keys = [a.key, b.key];
    const set = () => t.rpc(id, 'set_plan', { plan_md, steps: steps.map((st, i) => ({ project_key: 'AA', item_keys: [keys[i]], ...st })) });
    return { id, set };
  };

  it('refuses a plan where the file comes from a step that does not come first, is optional, or is not a repo path', async () => {
    const cases: [Record<string, unknown>[], RegExp][] = [
      [[{ title: 'Make' }, { title: 'Use', needs: [{ path: 'data/out.csv', step: 1 }] }], /Step 2 needs "data\/out.csv" from step 1, but does not come after it/],
      [[{ title: 'Make', optional: true }, { title: 'Use', after: [1], needs: [{ path: 'data/out.csv', step: 1 }] }], /from step 1, which is optional/],
      [[{ title: 'Make' }, { title: 'Use', after: [1], needs: [{ path: '/tmp/out.csv', step: 1 }] }], /give the file by its path in the repo/],
      [[{ title: 'Make' }, { title: 'Use', after: [1], needs: [{ path: '../x/out.csv', step: 1 }] }], /give the file by its path in the repo/],
      [[{ title: 'Make' }, { title: 'Use', after: [1], prompt: 'Read /tmp/session-3/out.csv.' }], /Step 2: its prompt names a workspace path \(\/tmp\/\)/],
      [[{ title: 'Make' }, { title: 'Use', after: [1], prompt: 'Read ~/.local/share/dispatch/ws/servers/home/sessions/3/aa/out.csv.' }], /workspace path \(\/dispatch\/ws\/\)/],
    ];
    for (const [steps, err] of cases) {
      const p = await plan(steps);
      await expect(p.set()).rejects.toThrow(err);
      expect(t.s.ctx.orchestrator.view(p.id).steps).toEqual([]);
    }
    const md = await plan([{ title: 'Make' }], 'Keep it in /var/tmp/x.');
    await expect(md.set()).rejects.toThrow(/The plan names a workspace path/);
  });

  it('keeps deploy paths, routes and repo folders named tmp', async () => {
    const p = await plan([{ title: 'Make', prompt: 'Deploy to /share/Container/app; GET /api/sessions/3; write src/tmp/x and build/tmp/y.' }]);
    await p.set();
    expect(t.s.ctx.orchestrator.view(p.id).steps).toHaveLength(1);
  });

  it('a step that needs a file starts only after the step that makes it merged, and its batch is told where it is', async () => {
    const p = await plan([{ title: 'Make', prompt: 'Write data/out.csv and commit it.' }, { title: 'Use', prompt: 'Read the data.', after: [1], needs: [{ path: 'data/out.csv', step: 1 }] }]);
    await p.set();
    t.s.ctx.orchestrator.approve(p.id);
    const [make, use] = t.s.ctx.orchestrator.view(p.id).steps;
    expect(use.needs).toEqual([{ path: 'data/out.csv', step_id: make.id }]);
    expect(t.s.ctx.orchestrator.statusText(t.s.ctx.orchestrator.view(p.id))).toContain('needs data/out.csv from step 1');
    const child = await t.startStep(p.id, make.id);
    await expect(t.rpc(p.id, 'start_step', { step_id: use.id })).rejects.toThrow('waits for step 1');
    t.pr(child, 'merged');
    expect(t.store.step(make.id)!.state).toBe('done');
    const next = await t.startStep(p.id, use.id);
    expect(t.store.session(next)!.initial_prompt).toBe(`Read the data.\n\nFiles from earlier steps, merged into main (work from the newest main; never from another session's workspace):\n- \`data/out.csv\` (step 1, me/aa#${100 + child})`);
  });

  it('refuses to start when the step that makes the file settled with nothing merged', async () => {
    const p = await plan([{ title: 'Make' }, { title: 'Use', after: [1], needs: [{ path: 'data/out.csv', step: 1 }] }]);
    await p.set();
    t.s.ctx.orchestrator.approve(p.id);
    const [make, use] = t.s.ctx.orchestrator.view(p.id).steps;
    t.store.updateStep(make.id, { state: 'skipped' });
    await expect(t.rpc(p.id, 'start_step', { step_id: use.id })).rejects.toThrow('Step 2 needs "data/out.csv" from step 1 ("Make"), which was skipped: the file is not in main. Do not start it: tell the owner, and change the plan.');
    expect(t.store.step(use.id)!.state).toBe('pending');
  });

  it('the prompt says workspaces do not last and files cross steps only through merges', () => {
    const text = orchestratorPrompt({ orchestration: { goal: 'g', projects: [], max_children: 1, answer_children: false, status_md: '' }, repos: [] } as never);
    expect(text).toContain("Each batch's workspace is removed when its session ends. A file crosses steps only through the repo");
    expect(text).toContain('Never name a workspace path');
    expect(text).toContain('check that each file is in your checkout of the newest main');
  });
});
