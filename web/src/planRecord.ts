// What a plan says about itself in a list (DISP-317).
import type { PhaseStatus, Plan, PlanPhase } from '../../src/shared/types.ts';

export const PHASE_LABEL: Record<PhaseStatus, string> = { outline: 'Outline', ready: 'Ready', running: 'Running', done: 'Done', dropped: 'Dropped' };

/** The phase that counts now: the one that runs, or the one the owner can start. */
export const activePhase = (p: Pick<Plan, 'phases'>): PlanPhase | undefined =>
  p.phases.find((x) => x.status === 'running') ?? p.phases.find((x) => x.status === 'ready');

/** "2 of 3 · ready to start". */
export function planLine(p: Pick<Plan, 'state' | 'phases'>): string {
  const n = p.phases.length;
  const done = p.phases.filter((x) => x.status === 'done').length;
  if (p.state === 'draft') return `Draft · ${n} phase${n === 1 ? '' : 's'}`;
  if (p.state === 'closed') return `Closed · ${!done ? 'dropped' : done === n ? `all ${n} done` : `${done} of ${n} done, ${n - done} dropped`}`;
  const now = activePhase(p);
  return now ? `${now.position} of ${n} · ${now.status === 'running' ? 'running' : 'ready to start'}` : `${done} of ${n} done · nothing is ready`;
}
