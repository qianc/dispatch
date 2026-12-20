// Scheduled planner runs (DISP-13): a project's schedules, on its Sessions tab.
import { useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DEFAULT_RUN_OPTIONS, PROMPT_RUN_KIND, type RunKind, type RunOptions, type ScheduleFinish } from '../../../src/shared/types.ts';
import { api, type Me, type ProjectSummary, type ScheduleView, type Session } from '../api.ts';
import { scheduleRights } from '../access.ts';
import { RunOptionsFields, runOptionsSummary } from './batch.tsx';
import { Button, Card, ErrorText, Field, Md, Section, SessionStatusChip, Sheet, cx, inputCls } from './ui.tsx';

/** How a prompt run's batches finish (DISP-307), as the form names it */
const FINISH_LABELS: Record<ScheduleFinish, string> = { review: 'Leave for review', merge: 'Merge', deploy: 'Merge and deploy' };

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** Monday first, as the owner reads a week */
const WEEK = [1, 2, 3, 4, 5, 6, 0];

export function daysLabel(days: number[]) {
  if (days.length === 7) return 'every day';
  if (days.join() === '1,2,3,4,5') return 'weekdays';
  if (days.join() === '0,6') return 'weekends';
  return WEEK.filter((d) => days.includes(d)).map((d) => DAYS[d]).join(', ');
}

/** calendar date and clock time of a moment in a time zone (the browser's when none) */
function parts(d: Date, timeZone?: string) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { day: Date.UTC(+p.year, +p.month - 1, +p.day), time: `${p.hour}:${p.minute}` };
}

/** "today 02:00", "tomorrow 02:00", "Mon 2/3 02:00", in timeZone. DISP-160: compares calendar
 *  dates, as a day is 23 or 25 hours long on a DST change day. */
export function when(iso: string, timeZone?: string, now = new Date()) {
  const t = parts(new Date(iso), timeZone);
  const today = parts(now, timeZone).day;
  const day = new Date(t.day);
  if (t.day === today) return `today ${t.time}`;
  if (t.day === new Date(today).setUTCDate(new Date(today).getUTCDate() + 1)) return `tomorrow ${t.time}`;
  return `${DAYS[day.getUTCDay()]} ${day.getUTCDate()}/${day.getUTCMonth() + 1} ${t.time}`;
}

/** the next run in the server's zone, and in the browser's when that is another one */
function nextRun(iso: string, serverZone: string) {
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `Next: ${when(iso, serverZone)}${local !== serverZone ? ` (${when(iso)} your time)` : ''}`;
}

export function Schedules({ project }: { project: ProjectSummary }) {
  const { data = [] } = useQuery({ queryKey: ['schedules', project.key], queryFn: () => api.get<ScheduleView[]>(`/projects/${project.key}/schedules`) });
  const [editing, setEditing] = useState<ScheduleView | 'new' | null>(null);
  return (
    <Section title="Schedules" action={<button className="text-[12px] text-accent" onClick={() => setEditing('new')}>+ Add schedule</button>}>
      {data.length ? (
        <Card>
          {data.map((s) => (
            <button key={s.id} type="button" onClick={() => setEditing(s)} className="block w-full text-left px-3 py-2.5 border-b border-line last:border-b-0 active:bg-raised" aria-label={`Schedule ${s.name}`}>
              <div className="flex items-center gap-2">
                <span className={cx('flex-1 min-w-0 truncate font-medium', !s.enabled && 'text-muted')}>{s.name}</span>
                <span className="text-[13px] text-muted shrink-0">{s.at_time} {s.time_zone} · {daysLabel(s.days)}</span>
              </div>
              <div className="text-[13px] text-muted mt-0.5 truncate">
                {s.project_id !== project.id && <>from {s.project_key} · </>}
                {s.run_kind === PROMPT_RUN_KIND ? <>prompt on {s.project_keys.join(', ')} · {FINISH_LABELS[s.finish ?? 'review'].toLowerCase()} · </> : s.run_kind && <>{s.run_kind} · </>}
                {s.owner && <>{s.owner} · </>}
                {s.enabled ? (s.next_run ? nextRun(s.next_run, s.time_zone) : '') : s.paused_by_disable ? 'Paused: project disabled' : 'Off'}
                {s.last_error ? <span className="text-bad"> · Last run failed: {s.last_error}</span>
                  : s.last_runs.length > 1 ? <> · Last run: {s.last_runs.map((r) => r.project_key).join(', ')}</>
                  : s.last_session ? <> · Last: {s.last_session.last_text ?? s.last_session.status}</> : null}
              </div>
            </button>
          ))}
        </Card>
      ) : (
        <p className="px-4 text-[13px] text-muted">A planner can run here at set times, e.g. every night, and start the work it picks within a scope you write. Each run shows below with its result.</p>
      )}
      <Sheet open={!!editing} onClose={() => setEditing(null)} title={editing === 'new' ? 'New schedule' : editing ? editing.name : 'Schedule'}>
        {editing && <ScheduleForm key={editing === 'new' ? 'new' : editing.id} project={project} schedule={editing === 'new' ? null : editing} onDone={() => setEditing(null)} />}
      </Sheet>
    </Section>
  );
}

/** "Most batches per run" as saved: a whole number from 1 to 10; empty or nonsense is 1. */
export const batchesPerRun = (typed: string) => Math.max(1, Math.min(10, Math.round(Number(typed)) || 1));

export function ScheduleForm({ project, schedule, onDone }: { project: ProjectSummary; schedule: ScheduleView | null; onDone: () => void }) {
  const qc = useQueryClient();
  const { data: me } = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/me') });
  // from /api/me, so a project's first schedule names it too (DISP-190)
  const timeZone = schedule?.time_zone ?? me?.time_zone;
  // someone else's schedule: read it; the install owner may switch it off and delete it
  const rights = schedule ? scheduleRights(schedule, me?.user ?? null, !!me?.is_owner) : { edit: true, run: false, toggle: true, remove: false };
  const [f, setF] = useState({
    name: schedule?.name ?? 'Nightly',
    at_time: schedule?.at_time ?? '02:00',
    days: schedule?.days ?? [0, 1, 2, 3, 4, 5, 6],
    scope_md: schedule?.scope_md ?? '',
    max_batches: String(schedule?.max_batches ?? 1), // as typed: clamped on save (DISP-248)
    enabled: schedule?.enabled ?? true,
  });
  const [options, setOptions] = useState<RunOptions>(schedule?.options ?? DEFAULT_RUN_OPTIONS);
  // a run kind (DISP-296) instead of the batch planner, on repos of any project
  const { data: kinds = [] } = useQuery({ queryKey: ['run-kinds'], queryFn: () => api.get<RunKind[]>('/run-kinds') });
  const { data: projects = [] } = useQuery({ queryKey: ['projects'], queryFn: () => api.get<ProjectSummary[]>('/projects') });
  const [runKind, setRunKind] = useState(schedule?.run_kind ?? null);
  // a schedule of another project, shown here as its run covers this project's repos: its own project's repos are "own"
  const home = projects.find((p) => p.id === schedule?.project_id) ?? project;
  const ownRepos = home.repos.filter((r) => !r.local_path).map((r) => r.id);
  const [repoIds, setRepoIds] = useState<number[]>(schedule?.repo_ids ?? ownRepos);
  const toggleRepo = (id: number) => setRepoIds(repoIds.includes(id) ? repoIds.filter((x) => x !== id) : [...repoIds, id]);
  // a prompt run (DISP-307): its goal, its projects (this one and its neighbours) and how its batches finish
  const isPrompt = runKind === PROMPT_RUN_KIND;
  const [prompt, setPrompt] = useState(schedule?.prompt_md ?? '');
  const reachable = [home, ...projects.filter((p) => home.neighbours.includes(p.key))];
  const [projectKeys, setProjectKeys] = useState<string[]>(schedule?.project_keys.length ? schedule.project_keys : [home.key]);
  const toggleProject = (key: string) => setProjectKeys(projectKeys.includes(key) ? projectKeys.filter((x) => x !== key) : [...projectKeys, key]);
  const [finish, setFinishRaw] = useState<ScheduleFinish>(schedule?.finish ?? 'review');
  // the finish option and "When done" say the same: review is no auto-merge, a merge is on GitHub unless set to local
  const setFinish = (to: ScheduleFinish) => {
    setFinishRaw(to);
    setOptions({ ...options, auto_merge: to === 'review' ? 'off' : options.auto_merge === 'off' ? 'github' : options.auto_merge });
  };
  const setRunOptions = (p: Partial<RunOptions>) => {
    setOptions({ ...options, ...p });
    if (isPrompt && p.auto_merge === 'off') setFinishRaw('review');
    else if (isPrompt && p.auto_merge && finish === 'review') setFinishRaw('merge');
  };
  const refresh = () => qc.invalidateQueries({ queryKey: ['schedules', project.key] });
  const save = useMutation({
    mutationFn: () => {
      // this project's own repos are kept as "this project's", so a repo added later is in too
      const own = repoIds.length === ownRepos.length && ownRepos.every((id) => repoIds.includes(id));
      const body = isPrompt
        ? { ...f, max_batches: batchesPerRun(f.max_batches), options, run_kind: runKind, repo_ids: null, prompt_md: prompt, project_keys: projectKeys, finish }
        : { ...f, max_batches: batchesPerRun(f.max_batches), options, run_kind: runKind, repo_ids: runKind && !own ? repoIds : null, ...(schedule?.run_kind === PROMPT_RUN_KIND ? { prompt_md: null, project_keys: null, finish: null } : {}) };
      return schedule ? api.patch(`/schedules/${schedule.id}`, body) : api.post(`/projects/${project.key}/schedules`, body);
    },
    onSuccess: () => { refresh(); onDone(); },
  });
  const run = useMutation({ mutationFn: () => api.post<Session>(`/schedules/${schedule!.id}/run`), onSuccess: refresh });
  const switchOff = useMutation({ mutationFn: () => api.patch(`/schedules/${schedule!.id}`, { enabled: false }), onSuccess: () => { refresh(); onDone(); } });
  const remove = useMutation({ mutationFn: () => api.del(`/schedules/${schedule!.id}`), onSuccess: () => { refresh(); onDone(); } });
  const toggleDay = (d: number) => setF({ ...f, days: f.days.includes(d) ? f.days.filter((x) => x !== d) : [...f.days, d].sort() });
  const summary = runOptionsSummary(options);
  return (
    <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      {schedule && !rights.edit && <p className="text-[13px] mb-3 rounded-lg border border-wait/40 bg-wait/5 px-3 py-2">{schedule.owner ?? 'Nobody'}'s schedule. It runs as them. Only they can change it.</p>}
      <fieldset disabled={!rights.edit} className="min-w-0">
      <p className="text-[13px] text-muted mb-3">{isPrompt
        ? 'At this time an orchestrator takes your prompt as its goal, in the projects you tick. It files items for the work it finds, plans and starts the batches without waiting for your approval, and finishes them as you choose. If the goal is unclear, it stops and tells you. A run that changes nothing closes by itself with its report.'
        : runKind
        ? 'At this time an agent carries out this kind of run on the repos below, one run per project. What it handles itself shows with a robot icon; what needs you becomes a normal item or a report to pick from. Switched off, it still runs with Run now.'
        : 'At this time a planner looks at the backlog within the scope and starts the batches it picks, with the options below. It asks nothing; starting nothing is fine. It never starts items on hold.'}</p>
      <Field label="Kind">
        <select className={inputCls} value={runKind ?? ''} onChange={(e) => setRunKind(e.target.value || null)} aria-label="Kind">
          <option value="">Start batches from the backlog</option>
          {kinds.map((k) => <option key={k.id} value={k.id}>{k.title}</option>)}
        </select>
      </Field>
      {isPrompt && (
        <>
          <Field label="Prompt" hint="The whole goal, in your words (markdown): what to look at, what to change, where.">
            <textarea className={cx(inputCls, 'min-h-32')} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="e.g. Review the code of BRICK and EXP and update the documentation in the support site repo." aria-label="Prompt" />
          </Field>
          <Field label="Projects" group hint={`${home.key} and its neighbour projects (project settings) can be ticked.`}>
            <div className="max-h-48 overflow-y-auto rounded-lg border border-line">
              {reachable.map((p) => (
                <label key={p.key} className="flex items-center gap-2 px-3 py-1.5 text-[14px] border-b border-line last:border-b-0">
                  <input type="checkbox" checked={projectKeys.includes(p.key)} onChange={() => toggleProject(p.key)} className="size-4 accent-[var(--color-accent-strong)]" aria-label={`Project ${p.key}`} />
                  <span className="text-[12px] text-muted w-12 shrink-0">{p.key}</span>
                  <span className="min-w-0 truncate">{p.name}</span>
                </label>
              ))}
            </div>
          </Field>
          <Field label="When its batches are done" hint={finish === 'review' ? 'Each batch opens its pull request and waits for your review.' : `Merged by itself when the checks pass (${options.auto_merge === 'local' ? 'a local merge' : 'on GitHub'}; change it under Run options)${finish === 'deploy' ? ", then the repo's deploy command runs" : ', with no deploy'}.`}>
            <select className={inputCls} value={finish} onChange={(e) => setFinish(e.target.value as ScheduleFinish)} aria-label="Finish">
              {(Object.keys(FINISH_LABELS) as ScheduleFinish[]).map((k) => <option key={k} value={k}>{FINISH_LABELS[k]}</option>)}
            </select>
          </Field>
        </>
      )}
      {runKind && !isPrompt && kinds.find((k) => k.id === runKind) && (
        <details className="mb-3 rounded-lg border border-line px-3 py-2">
          <summary className="text-[14px] cursor-pointer">What this run does (its brief)</summary>
          <div className="mt-2 text-[13px]"><Md>{kinds.find((k) => k.id === runKind)!.brief}</Md></div>
          <p className="mt-2 text-[13px] text-muted">Your scope below is added to this brief, and wins where they differ: use it to narrow or widen what the run does.</p>
        </details>
      )}
      {runKind && !isPrompt && (
        <Field label="Repos" group>
          <div className="max-h-48 overflow-y-auto rounded-lg border border-line">
            {projects.flatMap((p) => p.repos.filter((r) => !r.local_path).map((r) => (
              <label key={r.id} className="flex items-center gap-2 px-3 py-1.5 text-[14px] border-b border-line last:border-b-0">
                <input type="checkbox" checked={repoIds.includes(r.id)} onChange={() => toggleRepo(r.id)} className="size-4 accent-[var(--color-accent-strong)]" />
                <span className="text-[12px] text-muted w-12 shrink-0">{p.key}</span>
                <span className="min-w-0 truncate">{r.github_owner}/{r.github_name}</span>
              </label>
            )))}
          </div>
        </Field>
      )}
      <Field label="Name"><input className={inputCls} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} aria-label="Schedule name" /></Field>
      <Field label="Time" hint={timeZone ? `The server's time zone: ${timeZone}.` : "The server's local time."}>
        {/* DISP-41: mobile browsers give native time inputs a min intrinsic width that w-full alone does not cap */}
        <input type="time" className={cx(inputCls, 'block min-w-0 max-w-full appearance-none')} value={f.at_time} onChange={(e) => setF({ ...f, at_time: e.target.value })} aria-label="Time" required />
      </Field>
      <Field label="Days" group>
        <div className="flex flex-wrap gap-1.5">
          {WEEK.map((d) => (
            <button key={d} type="button" aria-pressed={f.days.includes(d)} onClick={() => toggleDay(d)}
              className={cx('rounded-md border text-[13px] h-8 px-2.5', f.days.includes(d) ? 'border-accent bg-accent/15 text-fg' : 'border-line text-muted')}>
              {DAYS[d]}
            </button>
          ))}
        </div>
      </Field>
      {!isPrompt && <Field label="Scope" hint={runKind ? 'Added to the brief above, and it wins where they differ, e.g. "Only security alerts", or "Also start a batch for a failing check on main".' : 'What the planner may pick, in your words: modules, tags, kinds of work, or a task such as triaging new bugs.'}>
        <textarea className={cx(inputCls, 'min-h-24')} value={f.scope_md} onChange={(e) => setF({ ...f, scope_md: e.target.value })} placeholder="e.g. Bugs in the ui module, small effort only. Triage new bugs first." aria-label="Scope" />
      </Field>}
      {!isPrompt && <Field label="Most batches per run">
        <input type="number" min={1} max={10} className={inputCls} value={f.max_batches} onChange={(e) => setF({ ...f, max_batches: e.target.value })} aria-label="Most batches per run" />
      </Field>}
      <details className="mb-3">
        <summary className="text-[14px] py-2 cursor-pointer">Run options for its batches{summary.length ? <span className="text-muted"> · {summary.join(', ')}</span> : ''}</summary>
        <div className="pt-2"><RunOptionsFields value={options} set={setRunOptions} project={home} /></div>
      </details>
      <label className="flex items-center justify-between text-[14px] py-2 border-t border-line mb-3">
        On
        <input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} className="size-5 accent-[var(--color-accent-strong)]" aria-label="Schedule on" />
      </label>
      </fieldset>
      <ErrorText error={save.error ?? run.error ?? remove.error ?? switchOff.error} />
      {rights.edit && <Button variant="primary" className="w-full" disabled={!f.name.trim() || !f.days.length || (isPrompt ? !prompt.trim() || !projectKeys.length : !!runKind && !repoIds.length) || save.isPending}>{schedule ? 'Save' : 'Add schedule'}</Button>}
      {!rights.edit && rights.toggle && <Button type="button" className="w-full" disabled={switchOff.isPending} onClick={() => switchOff.mutate()}>Switch off</Button>}
      {schedule && (
        <>
          {schedule.last_runs.length > 1 ? (
            <div className="mt-3 rounded-lg border border-line text-[14px]">
              <div className="px-3 pt-2 text-[12px] text-muted">Last run, one session per project</div>
              {schedule.last_runs.map((r) => (
                <Link key={r.id} to={`/s/${r.id}`} className="flex items-center gap-2 px-3 py-2 border-b border-line last:border-b-0">
                  <span className="text-[12px] text-muted w-12 shrink-0">{r.project_key}</span>
                  <span className="flex-1 min-w-0 truncate">{r.last_text ?? `Session #${r.id}`}</span>
                  <SessionStatusChip status={r.status} />
                </Link>
              ))}
            </div>
          ) : schedule.last_session && (
            <Link to={`/s/${schedule.last_session.id}`} className="flex items-center gap-2 mt-3 px-3 py-2 rounded-lg border border-line text-[14px]">
              <span className="flex-1 min-w-0 truncate">Last run: {schedule.last_session.last_text ?? schedule.last_session.title}</span>
              <SessionStatusChip status={schedule.last_session.status} />
            </Link>
          )}
          {run.data && <p className="text-[13px] text-muted mt-2">Started <Link className="text-accent" to={`/s/${run.data.id}`}>session #{run.data.id}</Link>.</p>}
          {(rights.run || rights.remove) && (
            <div className="flex gap-2 mt-3">
              {rights.run && <Button type="button" className="flex-1" disabled={run.isPending} onClick={() => run.mutate()}>Run now</Button>}
              {rights.remove && <Button type="button" variant="danger" className="flex-1" onClick={() => { if (confirm(`Delete the schedule "${schedule.name}"?`)) remove.mutate(); }}>Delete</Button>}
            </div>
          )}
        </>
      )}
    </form>
  );
}
