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

/** What an item of a proposal is, besides its title; `efforts`: its project's words for effort. */
export const itemFacts = ({ item, page }: PlanFinish['items'][number], efforts: string[] = []): string =>
  [item.type === 'bug' && 'Bug', item.effort !== null && efforts[item.effort] && `Effort ${efforts[item.effort]}`, [...item.modules, ...item.labels].join(', '), page && `Page: ${page}`].filter(Boolean).join(' · ');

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

/** What "Update the documents" does to a proposal of Claude's that it replaces; null: there is none. */
export const replaces = (p: Pick<Plan, 'proposal'>) => (p.proposal && !p.proposal.again ? "The update puts Claude's proposal away: what that had not made yet is not made." : null);

/** What "Create and start" does about the cost: there is no form in between. */
export const startLimit = (p: Pick<Plan, 'start'>) => (p.start?.cost_limit_usd
  ? `It starts with the cost limit you set before: $${p.start.cost_limit_usd.toFixed(2)}.`
  : 'It starts without a cost limit. To set one, press Create, and start the phase from the plan.');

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
