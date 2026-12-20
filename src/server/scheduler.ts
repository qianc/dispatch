// Scheduled planner runs (DISP-13): each schedule runs a planner on its project at set times (the
// server's local time). A minute timer starts each slot once; a slot missed while the server was
// down runs when it is back, if that is less than CATCH_UP_MS later.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROMPT_RUN_KIND, scheduleInput, schedulePatch, type Project, type Repo, type RunKind, type Schedule, type Session } from '../shared/types.ts';
import type { z } from 'zod';
import type { Bus } from './bus.ts';
import type { Orchestrator } from './orchestrator.ts';
import { assertWritable } from './projectLock.ts';
import { HttpError } from './routes/ctx.ts';
import type { Sessions } from './sessions.ts';
import type { Store } from './store.ts';

/** Run kinds (DISP-296): one brief per file, `<id>.md`, its first `# ` line the title. A new kind is a new file. */
export const RUN_KINDS_DIR = join(import.meta.dirname, 'runKinds');

/** The built-in kind (DISP-307): the schedule's own prompt, run by an unattended orchestration. */
export const PROMPT_KIND: RunKind = {
  id: PROMPT_RUN_KIND,
  title: 'Prompt',
  brief: 'Runs your prompt as an orchestration across the projects you pick (this one and its neighbours). It files items for the work it finds, plans and starts the batches without waiting for your approval, and finishes as you choose. If the goal is unclear, it stops and asks you.',
};

export function runKinds(dir = RUN_KINDS_DIR): RunKind[] {
  return [PROMPT_KIND, ...readdirSync(dir).filter((f) => f.endsWith('.md')).sort().map((f) => {
    const text = readFileSync(join(dir, f), 'utf8');
    const title = /^# (.+)$/m.exec(text)?.[1].trim() ?? f.slice(0, -3);
    return { id: f.slice(0, -3), title, brief: text.replace(/^# .+\n/m, '').trim() };
  })];
}

export function runKind(id: string, dir = RUN_KINDS_DIR): RunKind {
  const all = runKinds(dir);
  const k = all.find((x) => x.id === id);
  if (!k) throw new HttpError(400, `No run kind "${id}". Kinds: ${all.map((x) => x.id).join(', ')}.`);
  return k;
}

/** A run's GitHub repos (its own, or its project's), by project: each project gets its own run session. */
export function runRepos(store: Store, s: Pick<Schedule, 'project_id' | 'repo_ids'>): Map<number, Repo[]> {
  const repos = s.repo_ids ? s.repo_ids.map((id) => store.repo(id)).filter((r): r is Repo => !!r) : store.repos(s.project_id);
  const out = new Map<number, Repo[]>();
  for (const r of repos.filter((x) => !x.local_path)) out.set(r.project_id, [...(out.get(r.project_id) ?? []), r]);
  return out;
}

type RunFields = Pick<Schedule, 'run_kind' | 'repo_ids' | 'prompt_md' | 'project_ids' | 'finish'>;

/**
 * A run kind and repos that exist; repos of any project, but only GitHub ones. A prompt run (DISP-307)
 * has a prompt and projects instead of repos: its own project and its neighbours (cross-project access).
 */
function checkRun(store: Store, projectId: number, run: RunFields) {
  if (run.run_kind) runKind(run.run_kind);
  if (run.run_kind === PROMPT_RUN_KIND) {
    if (!run.prompt_md?.trim()) throw new HttpError(400, 'A prompt run needs its prompt: the goal, in your words.');
    if (!run.project_ids?.length) throw new HttpError(400, 'A prompt run needs at least one project.');
    if (run.repo_ids) throw new HttpError(400, 'A prompt run names projects, not repos.');
    const allowed = new Set([projectId, ...store.neighbours(projectId).map((n) => n.id)]);
    const home = store.project(projectId)!;
    for (const id of run.project_ids) {
      const p = store.project(id)!;
      if (!allowed.has(id)) throw new HttpError(400, `${p.key} is not a neighbour of ${home.key}: a prompt run works in ${home.key} and its neighbour projects (project settings).`);
      assertWritable(store, p);
    }
  } else if (run.prompt_md || run.project_ids || run.finish) {
    throw new HttpError(400, `A prompt, projects and a finish option are for run kind "${PROMPT_RUN_KIND}" only.`);
  }
  for (const id of run.repo_ids ?? []) {
    const r = store.repo(id);
    if (!r) throw new HttpError(400, `No repo ${id}.`);
    if (r.local_path) throw new HttpError(400, `${r.github_name} is a local repo: a run reads GitHub repos only.`);
  }
}

/** Project keys to ids (a prompt run's projects); an unknown key is a 400. */
function projectIds(store: Store, keys: string[] | null | undefined): number[] | null | undefined {
  if (!keys) return keys;
  return [...new Set(keys.map((k) => {
    const p = store.projectByKey(k.trim());
    if (!p) throw new HttpError(400, `No project ${k}.`);
    return p.id;
  }))];
}

/** A missed slot still runs up to this long after its time; later, it waits for the next slot. */
export const CATCH_UP_MS = 6 * 3600_000;

type Timing = Pick<Schedule, 'at_time' | 'days'>;

/** The slot on the day of `day` (local time). */
function slotOn(s: Timing, day: Date): Date {
  const [h, m] = s.at_time.split(':').map(Number);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
}

/** The most recent slot at or before `now`, or null (no weekday chosen). */
export function latestSlot(s: Timing, now: Date): Date | null {
  for (let back = 0; back <= 7; back++) {
    const slot = slotOn(s, new Date(now.getFullYear(), now.getMonth(), now.getDate() - back));
    if (slot <= now && s.days.includes(slot.getDay())) return slot;
  }
  return null;
}

/** The first slot after `now`. */
export function nextSlot(s: Timing, now: Date): Date | null {
  for (let ahead = 0; ahead <= 7; ahead++) {
    const slot = slotOn(s, new Date(now.getFullYear(), now.getMonth(), now.getDate() + ahead));
    if (slot > now && s.days.includes(slot.getDay())) return slot;
  }
  return null;
}

/** The slot to run now, or null: enabled, not run yet, and not missed by more than CATCH_UP_MS. */
export function due(s: Timing & Pick<Schedule, 'enabled' | 'last_slot'>, now: Date): Date | null {
  if (!s.enabled) return null;
  const slot = latestSlot(s, now);
  if (!slot || now.getTime() - slot.getTime() >= CATCH_UP_MS) return null;
  if (s.last_slot && Date.parse(s.last_slot) >= slot.getTime()) return null;
  return slot;
}

/** A new or changed schedule starts with its next slot, not one that already passed. */
export function passedSlot(s: Timing, now = new Date()): string | null {
  return latestSlot(s, now)?.toISOString() ?? null;
}

/** A schedule with its next run, and its last run's session (status and result line). at_time is in
 *  the server's zone, named by time_zone (DISP-160). */
export function scheduleView(store: Store, s: Schedule) {
  const last = s.last_session_id ? store.session(s.last_session_id) : undefined;
  return {
    ...s,
    /** the project it belongs to: another one's, for a run that covers this project's repos */
    project_key: store.project(s.project_id)?.key ?? '',
    /** a prompt run's projects (DISP-307) */
    project_keys: (s.project_ids ?? []).flatMap((id) => store.project(id)?.key ?? []),
    time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    next_run: s.enabled ? nextSlot(s, new Date())?.toISOString() ?? null : null,
    last_session: last ? { id: last.id, status: last.status, title: last.title, last_text: last.last_text, created_at: last.created_at } : null,
    // a run kind starts a session per project: all of the last run's, so the ones in other projects are found too
    last_runs: s.run_kind && s.run_kind !== PROMPT_RUN_KIND && last ? store.scheduleRunsFrom(s.id, last.id).map((x) => ({ id: x.id, project_key: x.project_key, status: x.status, last_text: x.last_text })) : [],
  };
}

/** A new schedule, run as `owner` (DISP-63): it waits for its next slot, even when today's has passed within the catch-up time. */
export function addSchedule(store: Store, p: Project, input: z.infer<typeof scheduleInput>, owner: string) {
  const { project_keys, ...rest } = input;
  const run = { ...rest, project_ids: projectIds(store, project_keys) ?? null, ...promptDefaults(rest) };
  checkRun(store, p.id, run);
  return store.createSchedule(p.id, { ...run, last_slot: passedSlot(input), owner });
}

/** A prompt run finishes with a review unless it says otherwise. */
const promptDefaults = (r: { run_kind?: string | null; finish?: Schedule['finish'] }) => (r.run_kind === PROMPT_RUN_KIND ? { finish: r.finish ?? 'review' } : {});

/** Change a schedule as `by`: its owner may change it; the install owner (`byOwner`) may switch someone else's off, nothing more. */
export function changeSchedule(store: Store, s: Schedule, patch: z.infer<typeof schedulePatch>, by: string | null, byOwner: boolean) {
  const offOnly = Object.entries(patch).every(([k, v]) => v === undefined || (k === 'enabled' && v === false));
  if (s.owner !== by && !(byOwner && offOnly)) throw notYours(s);
  const { project_keys, ...rest } = patch;
  const changes = { ...rest, project_ids: projectIds(store, project_keys) };
  // another kind: the fields of the old kind go, so a planner left over from a prompt run has no prompt
  if (changes.run_kind !== undefined && changes.run_kind !== s.run_kind) {
    if (changes.run_kind !== PROMPT_RUN_KIND) Object.assign(changes, { prompt_md: changes.prompt_md ?? null, project_ids: changes.project_ids ?? null, finish: changes.finish ?? null });
    else Object.assign(changes, { repo_ids: changes.repo_ids ?? null });
  }
  const defined = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
  const next = { ...s, ...defined } as Schedule;
  if (next.run_kind === PROMPT_RUN_KIND && !next.finish) defined.finish = next.finish = 'review';
  // only a change of what it runs is checked: switching off or retiming always saves
  if (['run_kind', 'repo_ids', 'prompt_md', 'project_ids', 'finish'].some((k) => k in defined)) checkRun(store, s.project_id, next);
  // a new time or days, or switching it back on: a slot that already passed does not run
  const retimed = (patch.at_time && patch.at_time !== s.at_time) || (patch.days && patch.days.join() !== s.days.join()) || (patch.enabled && !s.enabled);
  return store.updateSchedule(s.id, { ...defined, ...(retimed ? { last_slot: passedSlot(next) } : {}) });
}

/** Remove a schedule as `by`: its owner or the install owner (`byOwner`). */
export function removeSchedule(store: Store, s: Schedule, by: string | null, byOwner: boolean) {
  if (s.owner !== by && !byOwner) throw notYours(s);
  store.deleteSchedule(s.id);
}

export const notYours = (s: Schedule) => new HttpError(403, `This schedule is ${s.owner ?? 'nobody'}'s: only they can change or run it.`);

export class Scheduler {
  private store: Store;
  private sessions: Sessions;
  private bus: Bus;
  private orchestrator: Orchestrator | null;
  private timer: NodeJS.Timeout | null = null;

  constructor(store: Store, sessions: Sessions, bus: Bus, orchestrator: Orchestrator | null = null) {
    this.store = store;
    this.sessions = sessions;
    this.bus = bus;
    this.orchestrator = orchestrator;
  }

  start() {
    this.timer = setInterval(() => this.tick(), 60_000);
    this.timer.unref();
    this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Run every schedule whose slot is due. */
  tick(now = new Date()) {
    for (const s of this.store.schedules()) {
      const slot = due(s, now);
      // a disabled project's schedules are switched off; this is in case one was missed (DISP-59)
      if (slot && this.store.project(s.project_id)?.disabled) continue;
      if (!slot) continue;
      // marked first: a slot never runs twice, even if starting it throws
      this.store.updateSchedule(s.id, { last_slot: slot.toISOString() });
      try {
        this.run(s.id);
      } catch (e) {
        console.warn(`schedule ${s.id} (${s.name}) could not start:`, (e as Error).message);
      }
    }
  }

  /** Start a run now (a due slot, or "Run now"). A failure is kept on the schedule and thrown. */
  run(scheduleId: number): Session {
    const s = this.store.schedule(scheduleId);
    if (!s) throw new Error('Unknown schedule');
    const project = this.store.project(s.project_id)!;
    try {
      // startScheduled refuses an owner taken off AUTH_USERS (DISP-173, DISP-195)
      const [session, partly] = s.run_kind === PROMPT_RUN_KIND ? [this.startPrompt(s), null] : s.run_kind ? this.startRuns(s) : [this.sessions.startScheduled(project, s), null];
      this.store.updateSchedule(s.id, { last_session_id: session.id, last_error: partly });
      return session;
    } catch (e) {
      this.store.updateSchedule(s.id, { last_error: (e as Error).message });
      throw e;
    } finally {
      this.bus.emit({ t: 'project', key: project.key });
    }
  }

  /** A prompt run (DISP-307): one unattended orchestration of the schedule's prompt. */
  private startPrompt(s: Schedule): Session {
    if (!this.orchestrator) throw new Error('Orchestrations are not available on this server.');
    return this.store.session(this.orchestrator.startScheduled(s).session_id)!;
  }

  /** A run kind (DISP-296): one run session per project of its repos. The first is returned, with why others could not start; one that cannot start does not stop the others. */
  private startRuns(s: Schedule): [Session, string | null] {
    const kind = runKind(s.run_kind!);
    const started: Session[] = [];
    const errors: string[] = [];
    let refused: Error | null = null;
    for (const [projectId, repos] of runRepos(this.store, s)) {
      const p = this.store.project(projectId);
      if (!p || p.disabled) continue;
      try {
        started.push(this.sessions.startRun(p, s, kind, repos));
      } catch (e) {
        refused ??= e as Error;
        errors.push(`${p.key}: ${(e as Error).message}`);
      }
      if (p.id !== s.project_id) this.bus.emit({ t: 'project', key: p.key });
    }
    // none started: the first refusal, with its status (a run still open is a 409), naming every project
    if (!started.length) throw refused ? Object.assign(refused, { message: errors.join(' ') }) : new Error('This run has no GitHub repo to read.');
    return [started[0], errors.length ? errors.join(' ') : null];
  }
}
