import type { Plan } from './types.ts';

/** Where Finish is (DISP-317): nothing to show, a proposal to look at, being made, stopped halfway, or older than the plan. */
export type FinishState = 'none' | 'ready' | 'running' | 'stopped' | 'old' | 'stopped_old';
export function finishState(p: Pick<Plan, 'version' | 'proposal'>): FinishState {
  const f = p.proposal;
  if (!f) return 'none';
  if (f.running) return 'running';
  // what Dispatch proposed itself it also made at once
  const begun = f.again || f.steps.some((x) => x.state === 'made' || x.state === 'failed');
  if (f.plan_version !== p.version) return begun ? 'stopped_old' : 'old';
  return begun ? 'stopped' : 'ready';
}
