// What a plan says about itself in a list (DISP-317).
import type { PhaseStatus, Plan, PlanFinish, PlanPhase } from '../../src/shared/types.ts';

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

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** What a proposal still makes or made, without what was left out. */
export const finishCounts = (f: PlanFinish) => {
  const steps = f.steps.filter((x) => x.state !== 'left_out');
  return { all: steps.length, made: steps.filter((x) => x.state === 'made').length, documents: steps.filter((x) => x.kind === 'documents').length, items: steps.filter((x) => x.kind === 'item').length };
};
export const finishText = (f: PlanFinish) => {
  const n = finishCounts(f);
  return `${count(n.documents, 'document')}, ${count(n.items, 'item')}`;
};

/** Where Finish is: nothing to show, a proposal to look at, being made, stopped halfway, or older than the plan. */
export type FinishState = 'none' | 'ready' | 'running' | 'stopped' | 'old' | 'stopped_old';
export function finishState(p: Pick<Plan, 'version' | 'proposal'>): FinishState {
  const f = p.proposal;
  if (!f) return 'none';
  if (f.running) return 'running';
  const begun = f.steps.some((x) => x.state === 'made' || x.state === 'failed');
  if (f.plan_version !== p.version) return begun ? 'stopped_old' : 'old';
  return begun ? 'stopped' : 'ready';
}

/** The summary of Finish: the documents, then every phase, each as a label, what it is, and what is made for it. */
export function finishLines(p: Plan, f: PlanFinish): [string, string, string][] {
  const docs = f.documents.filter((d) => f.steps.some((x) => x.ref === `doc:${d.repo_id}`));
  const main = docs.find((d) => d.main);
  const parts = docs.filter((d) => !d.main);
  const text = [
    main && `main plan → ${main.repo}`,
    parts.length === 1 ? `part → ${parts[0].repo}` : parts.length > 1 && `parts → ${parts.length} ${main ? 'other ' : ''}repos`,
  ].filter(Boolean).join(' · ');
  const projects = new Set(f.items.map((x) => x.project_key)).size;
  const items = f.items.length ? `${count(f.items.length, p.state === 'draft' ? 'item' : 'new item')}${projects > 1 ? `, ${projects} projects` : ''}` : 'no new items';
  return [
    ['Documents', text || 'nothing new', ''],
    ...p.phases.map((x): [string, string, string] => [`Phase ${x.position}`, x.title, x.id === f.phase_id ? items : PHASE_LABEL[x.status].toLowerCase()]),
  ];
}
