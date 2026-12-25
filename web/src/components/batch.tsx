import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { DEFAULT_RUN_OPTIONS, runOptions, type RunOptions, type SessionOptions } from '../../../src/shared/types.ts';
import { api, type Accounts, type Item, type Me, type Project, type Repo, type Session } from '../api.ts';
import { Button, ErrorText, Field, Segmented, cx, inputCls } from './ui.tsx';
import { projectClaude, useAccounts } from '../accounts.ts';
import { useWorkers } from '../workers.ts';
import { defaultHint, modelName, useModelDefaults } from '../models.ts';

const LABELS = {
  model: { default: 'Default', opus: 'Opus', sonnet: 'Sonnet', fable: 'Fable' },
  // the orchestrator itself: never Haiku
  orchestratorModel: { default: 'Default', fable: 'Fable', opus: 'Opus', sonnet: 'Sonnet' },
  effort: { default: 'Default', low: 'Low', medium: 'Med', high: 'High', xhigh: 'XHigh', max: 'Max' },
  subagents: { auto: 'Claude decides', prefer: 'Prefer subagents', none: 'No subagents' },
  start: { now: 'Now, in parallel', after: 'After running ones' },
  auto_merge: { off: 'Leave for review', github: 'Auto-merge (GitHub)', local: 'Auto-merge (local)' },
} as const;

export const opts = <K extends keyof typeof LABELS>(k: K) =>
  Object.entries(LABELS[k]).map(([value, label]) => ({ value: value as keyof (typeof LABELS)[K] & string, label }));

/** Last used run options per project, so the sheet opens with your usual choices. */
export function useRunOptions(projectKey: string) {
  const key = `dispatch:run:${projectKey}`;
  const [o, setO] = useState<RunOptions>(() => {
    try {
      return runOptions.parse(JSON.parse(localStorage.getItem(key) ?? '{}'));
    } catch {
      return DEFAULT_RUN_OPTIONS;
    }
  });
  const update = (patch: Partial<RunOptions>) => {
    const next = { ...o, ...patch };
    setO(next);
    localStorage.setItem(key, JSON.stringify(next));
  };
  return [o, update] as const;
}

/**
 * The optional plugins a batch can turn on (DISP-222): those of the worker it runs on, or, with no
 * worker chosen yet (an orchestrator's or schedule's batches), those of any worker.
 */
export function useOptionalPlugins(workerId: number | null | undefined): string[] {
  const { data } = useWorkers();
  const workers = data?.workers ?? [];
  const of = (w: (typeof workers)[number] | undefined) => w?.facts?.optional_plugins ?? [];
  return workerId != null ? of(workers.find((w) => w.id === workerId)) : [...new Set(workers.flatMap(of))];
}

/**
 * The options a form sends for a batch on this worker: without plugins the worker does not have, and
 * without a remembered Claude account the project no longer allows (DISP-245: the field hides it).
 */
export function useSentOptions(options: RunOptions, workerId: number | null, project: Pick<Project, 'claude_account' | 'claude_allowed'> | undefined): RunOptions {
  const plugins = useOptionalPlugins(workerId);
  const { data: accounts } = useAccounts();
  return { ...options, worker_id: workerId, plugins: options.plugins.filter((p) => plugins.includes(p)), claude_account: sentAccount(options.claude_account, accounts, project) };
}

/** The remembered account if the project allows it, else null (the project's default). */
export function sentAccount(name: string | null | undefined, accounts: Accounts | undefined, project: Pick<Project, 'claude_account' | 'claude_allowed'> | undefined): string | null {
  if (!name || !project) return null;
  if (accounts) return projectClaude(accounts, project).allowed.some((a) => a.name === name) ? name : null;
  return !project.claude_allowed?.length || project.claude_allowed.includes(name) ? name : null;
}

export function RunOptionsFields({ value, set, project, workerId }: {
  value: RunOptions;
  set: (p: Partial<RunOptions>) => void;
  project?: Pick<Project, 'claude_account' | 'claude_allowed'>;
  /** the worker the form sends, if it has a worker field */
  workerId?: number | null;
}) {
  const { data: accounts } = useAccounts();
  const plugins = useOptionalPlugins(workerId ?? value.worker_id);
  const { allowed, def } = project ? projectClaude(accounts, project) : { allowed: [], def: undefined };
  const chosen = value.claude_account && allowed.some((a) => a.name === value.claude_account) ? value.claude_account : '';
  const { data: defaults } = useModelDefaults();
  return (
    <>
      {allowed.length > 1 && (
        <Field label="Claude account" group hint="Which subscription pays for this batch. Locked once the session starts.">
          <Segmented
            value={chosen}
            onChange={(v) => set({ claude_account: v || null })}
            options={[{ value: '', label: `Default · ${def?.label ?? ''}` }, ...allowed.filter((a) => a.name !== def?.name).map((a) => ({ value: a.name, label: a.label }))]}
          />
        </Field>
      )}
      <Field label="Model" group hint={value.model === 'default' || value.effort === 'default' ? defaultHint(defaults) : undefined}><Segmented value={value.model} onChange={(model) => set({ model })} options={opts('model')} /></Field>
      <Field label="Effort" group><Segmented value={value.effort} onChange={(effort) => set({ effort })} options={opts('effort')} /></Field>
      <Field label="Subagents for the implementation" group><Segmented value={value.subagents} onChange={(subagents) => set({ subagents })} options={opts('subagents')} /></Field>
      <Field label="Start" group hint={value.start === 'after' ? 'Waits until this project’s other agents have finished their turn.' : 'Starts alongside anything already running (as long as a session slot is free).'}>
        <Segmented value={value.start} onChange={(start) => set({ start })} options={opts('start')} />
      </Field>
      <Field label="When done" group hint={value.auto_merge !== 'off' ? 'Merges the PR when the agent is done, it is mergeable and every check passed. Otherwise you get a push saying why not.' : undefined}>
        <Segmented value={value.auto_merge} onChange={(auto_merge) => set({ auto_merge })} options={opts('auto_merge')} />
      </Field>
      <label className="flex items-start gap-2 mb-3 text-[14px]">
        <input type="checkbox" checked={value.turn_check} onChange={(e) => set({ turn_check: e.target.checked })} className="mt-0.5 size-4 accent-[var(--color-accent-strong)]" />
        <span>Run the repo’s check before done<span className="block text-[12px] text-muted">When a turn ends, the repo’s check command runs in the session. If it fails, the agent gets the output to fix it, for up to 3 fix turns.</span></span>
      </label>
      {plugins.map((name) => (
        <label key={name} className="flex items-start gap-2 mb-3 text-[14px]">
          <input type="checkbox" checked={value.plugins.includes(name)} aria-label={`Plugin ${name}`}
            onChange={(e) => set({ plugins: e.target.checked ? [...value.plugins.filter((p) => p !== name), name] : value.plugins.filter((p) => p !== name) })}
            className="mt-0.5 size-4 accent-[var(--color-accent-strong)]" />
          <span>Use {name}<span className="block text-[12px] text-muted">Turns on the worker’s optional plugin {name}, with its skills and mode, in this batch only.</span></span>
        </label>
      ))}
      {value.auto_merge !== 'off' && (
        <label className="flex items-start gap-2 mb-3 text-[14px]">
          <input type="checkbox" checked={value.base_check} onChange={(e) => set({ base_check: e.target.checked })} className="mt-0.5 size-4 accent-[var(--color-accent-strong)]" />
          <span>Update with main before merging<span className="block text-[12px] text-muted">If main moved on, the agent merges it into the branch and re-runs the affected tests first.</span></span>
        </label>
      )}
    </>
  );
}

/**
 * The workers that can run a project with local repos: those with an ok copy of each (DISP-45);
 * null when the project has no local repo (any worker can).
 */
export function localWorkers(repos: Repo[] | undefined): number[] | null {
  const local = (repos ?? []).filter((r) => r.kind === 'local');
  if (!local.length) return null;
  const okOn = (r: Repo) => (r.placements ?? (r.worker_id ? [{ worker_id: r.worker_id, status: 'ok' }] : [])).filter((p) => p.status === 'ok').map((p) => p.worker_id);
  return okOn(local[0]).filter((id) => local.every((r) => okOn(r).includes(id)));
}

/**
 * The workers the signed-in person can start work on: their own (the install owner's when nobody
 * signs in). /api/workers lists everyone's for the install owner, and the server refuses a worker
 * that is not the caller's (DISP-236).
 */
export function ownWorkers<W extends { owner: string | null }>(workers: W[], me: Pick<Me, 'user' | 'install_owner'> | undefined): W[] {
  const who = me?.user ?? me?.install_owner;
  return who ? workers.filter((w) => w.owner === who) : workers;
}

/** The worker list for a form: only the caller's own workers. */
export function useOwnWorkers() {
  const { data } = useWorkers();
  const { data: me } = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/me') });
  const workers = ownWorkers(data?.workers ?? [], me);
  /** `loaded`: null until the server gave the list */
  return { workers, loaded: data ? workers : null, defaultId: data?.default_worker_id };
}

/**
 * Which worker runs the batch. `proposed`: the planner's pick (a name) and why. Shown only when
 * the caller has more than one worker; a project with local repos runs on a worker that has them.
 */
export function WorkerField({ value, onChange, project, proposed }: {
  value: number | null;
  onChange: (id: number) => void;
  project: Pick<Project, 'worker_id'> & { repos?: Repo[] };
  proposed?: { name?: string; reason?: string };
}) {
  const { workers, defaultId } = useOwnWorkers();
  if (workers.length < 2) return null;
  const able = localWorkers(project.repos);
  const choices = able ? workers.filter((w) => able.includes(w.id)) : workers;
  // what the server picks when nothing is sent: shown, so the field says where the batch runs
  const fallback = pickWorker(able, [workers.find((w) => w.name === proposed?.name)?.id, project.worker_id, defaultId], workers);
  const chosen = choices.find((w) => w.id === (value ?? fallback));
  const hint = able
    ? choices.length ? (choices.length === 1 ? 'Only this worker has a working copy of this project’s local repos, so its sessions run there.' : 'Workers with a working copy of this project’s local repos.')
      : 'No worker of yours has a working copy of this project’s local repos. Check their copies in the project settings.'
    : proposed?.reason ? `Planner: ${proposed.reason}` : undefined;
  return (
    <Field label="Worker" group hint={hint}>
      <select className={inputCls} value={chosen?.id ?? ''} disabled={!!able && choices.length <= 1} onChange={(e) => onChange(Number(e.target.value))} aria-label="Worker">
        {choices.map((w) => <option key={w.id} value={w.id}>{w.name}{w.id === defaultId ? ' (used by default)' : ''}{w.connected ? '' : ' (offline)'}</option>)}
      </select>
      {chosen && !chosen.connected && <p className="text-[12px] text-wait mt-1">{chosen.name} is offline: the session waits until it connects.</p>}
    </Field>
  );
}

/**
 * The worker a form sends. With local repos: the one picked, else the first that can run them.
 * Without: the one picked or the planner's (if it is the caller's), else null, so the server's
 * workerFor chooses among the caller's own workers and skips a project default that is not theirs
 * (DISP-236).
 */
export function chosenWorker(
  project: Pick<Project, 'worker_id'> & { repos?: Repo[] },
  workers: { id: number; name: string; connected: boolean }[],
  defaultId: number | null | undefined,
  picked: number | null,
  proposedName?: string,
): number | null {
  const able = localWorkers(project.repos);
  const proposed = workers.find((w) => w.name === proposedName)?.id;
  if (able) return pickWorker(able, [picked, proposed, project.worker_id, defaultId], workers);
  return picked ?? proposed ?? null;
}

/** The worker a form will send (see chosenWorker), and a setter for the one picked. */
export function useChosenWorker(project: Pick<Project, 'worker_id'> & { repos?: Repo[] }, proposedName?: string) {
  const { workers, defaultId } = useOwnWorkers();
  const [picked, setPicked] = useState<number | null>(null);
  return [chosenWorker(project, workers, defaultId, picked, proposedName), setPicked] as const;
}

/**
 * The first preferred worker in `workers` (the caller's own) that can run the project, else a
 * connected one that can, else any that can; null when none can.
 */
export function pickWorker(able: number[] | null, preferred: (number | null | undefined)[], workers: { id: number; connected: boolean }[]): number | null {
  const can = (id: number | null | undefined): id is number => id != null && workers.some((w) => w.id === id) && (!able || able.includes(id));
  return preferred.find(can) ?? workers.find((w) => w.connected && can(w.id))?.id ?? workers.find((w) => can(w.id))?.id ?? null;
}

/**
 * Short summary of non-default options, for session headers and proposal cards. `runModel`: the
 * model Claude says the session runs on (DISP-117), named in place of the option.
 */
export function runOptionsSummary(o: SessionOptions, runModel?: string | null): string[] {
  const out: string[] = [];
  if (runModel) out.push(modelName(runModel));
  // modelName, not the picker's labels: an old session's Haiku is no choice now, but still named
  else if (o.model !== 'default') out.push(modelName(o.model));
  if (o.effort !== 'default') out.push(`effort ${o.effort}`);
  if (o.subagents !== 'auto') out.push(LABELS.subagents[o.subagents].toLowerCase());
  if (o.start === 'after') out.push('after running ones');
  if (o.auto_merge !== 'off') out.push(o.auto_merge === 'github' ? 'auto-merge' : 'auto-merge locally');
  if (o.turn_check === false) out.push('no check before done');
  for (const p of o.plugins ?? []) out.push(`+${p}`);
  return out;
}

/** Start one session on these items: title, instructions, plan-first, and run options. */
export function BatchForm({ project, items, onStarted }: { project: Project & { repos: Repo[] }; items: Item[]; onStarted: (s: Session) => void }) {
  const [prompt, setPrompt] = useState('');
  const [title, setTitle] = useState('');
  const [forcePlan, setForcePlan] = useState(project.default_force_plan);
  const [options, setOptions] = useRunOptions(project.key);
  const [workerId, setWorkerId] = useChosenWorker(project);
  const sent = useSentOptions(options, workerId, project);
  const start = useMutation({
    mutationFn: () => api.post<Session>(`/projects/${project.key}/batches`, { item_ids: items.map((i) => i.id), prompt, title: title || undefined, force_plan: forcePlan, options: sent }),
    onSuccess: onStarted,
  });
  return (
    <form onSubmit={(e) => { e.preventDefault(); start.mutate(); }}>
      <p className="text-[13px] text-muted mb-3">One Claude session works through these items on one branch and opens one PR per changed repo.</p>
      <ul className="mb-3 space-y-1">
        {items.map((i) => <li key={i.id} className="text-[14px]"><span className="text-faint mr-2">{i.key}</span>{i.title}</li>)}
      </ul>
      <Field label="Title (optional)"><input className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} placeholder={items.map((i) => i.key).join(', ')} /></Field>
      <Field label="Extra instructions"><textarea className={cx(inputCls, 'min-h-20')} value={prompt} onChange={(e) => setPrompt(e.target.value)} /></Field>
      <label className="flex items-center gap-2 mb-4 text-[14px]">
        <input type="checkbox" checked={forcePlan} onChange={(e) => setForcePlan(e.target.checked)} className="size-4 accent-[var(--color-accent-strong)]" />
        Plan first (Claude writes a plan and waits for approval)
      </label>
      <WorkerField value={workerId} onChange={setWorkerId} project={project} />
      <RunOptionsFields value={options} set={setOptions} project={project} workerId={workerId} />
      {!project.repos.length && <p className="text-wait text-sm mb-2">Add a repo in Settings first.</p>}
      <ErrorText error={start.error} />
      <Button variant="primary" className="w-full" disabled={start.isPending || !project.repos.length}>Start session</Button>
    </form>
  );
}
