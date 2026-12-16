// Scheduled planner runs (DISP-13): each schedule runs a planner on its project at set times (the
// server's local time). A minute timer starts each slot once; a slot missed while the server was
// down runs when it is back, if that is less than CATCH_UP_MS later.
import { scheduleInput, schedulePatch, type Project, type Schedule, type Session } from '../shared/types.ts';
import type { z } from 'zod';
import type { Bus } from './bus.ts';
import { HttpError } from './routes/ctx.ts';
import type { Sessions } from './sessions.ts';
import type { Store } from './store.ts';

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
    time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    next_run: s.enabled ? nextSlot(s, new Date())?.toISOString() ?? null : null,
    last_session: last ? { id: last.id, status: last.status, title: last.title, last_text: last.last_text, created_at: last.created_at } : null,
  };
}

/** A new schedule, run as `owner` (DISP-63): it waits for its next slot, even when today's has passed within the catch-up time. */
export function addSchedule(store: Store, p: Project, input: z.infer<typeof scheduleInput>, owner: string) {
  return store.createSchedule(p.id, { ...input, last_slot: passedSlot(input), owner });
}

/** Change a schedule as `by`: its owner may change it; the install owner (`byOwner`) may switch someone else's off, nothing more. */
export function changeSchedule(store: Store, s: Schedule, patch: z.infer<typeof schedulePatch>, by: string | null, byOwner: boolean) {
  const offOnly = Object.entries(patch).every(([k, v]) => v === undefined || (k === 'enabled' && v === false));
  if (s.owner !== by && !(byOwner && offOnly)) throw notYours(s);
  const next = { ...s, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as Schedule;
  // a new time or days, or switching it back on: a slot that already passed does not run
  const retimed = (patch.at_time && patch.at_time !== s.at_time) || (patch.days && patch.days.join() !== s.days.join()) || (patch.enabled && !s.enabled);
  return store.updateSchedule(s.id, { ...patch, ...(retimed ? { last_slot: passedSlot(next) } : {}) });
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
  private timer: NodeJS.Timeout | null = null;

  constructor(store: Store, sessions: Sessions, bus: Bus) {
    this.store = store;
    this.sessions = sessions;
    this.bus = bus;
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
      const session = this.sessions.startScheduled(project, s);
      this.store.updateSchedule(s.id, { last_session_id: session.id, last_error: null });
      return session;
    } catch (e) {
      this.store.updateSchedule(s.id, { last_error: (e as Error).message });
      throw e;
    } finally {
      this.bus.emit({ t: 'project', key: project.key });
    }
  }
}
