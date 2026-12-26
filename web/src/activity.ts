import { LIMIT_WAIT_LABEL, asksOrchestrator, limitWaitText, waitsOnOwner } from '../../src/shared/attention.ts';
import type { Orchestration } from '../../src/shared/types.ts';
import type { Attention, Inbox, Session } from './api.ts';

interface NeedsEntry { id: number; /** the page it is on, when that is not a session's */ to?: string; key: string | null; title: string; tone: 'wait' | 'bad' | 'ok'; /** a failed session: why (DISP-81) */ reason?: string }
interface RunningEntry { session: Session }
/** `reason`: what it waits for, in a word or two; `text`: the longer why (DISP-312) */
interface WaitingEntry { session: Session; reason: string; text: string }

/**
 * The live sessions in groups, as the menu shows them: what needs you (open questions, idle
 * sessions that wait on you, failed sessions not yet ignored or retried, DISP-81), what runs a
 * turn now, what waits on something other than you (DISP-312: an orchestrator's steps, checks
 * before auto-merge, a merge, the usage limit, a question with its orchestrator, DISP-31, DISP-164),
 * and what is queued. `orchestrations`: to tell a paused orchestrator from one that waits for its steps.
 */
export function liveGroups(all: Session[], inbox?: Inbox, orchestrations: Pick<Orchestration, 'session_id' | 'phase' | 'waiting'>[] = []): { needs: NeedsEntry[]; running: RunningEntry[]; waiting: WaitingEntry[]; queued: Session[] } {
  const sessions = new Map((inbox?.sessions ?? []).map((s) => [s.id, s]));
  const idle = inbox?.idle ?? [];
  const needs: NeedsEntry[] = [
    ...(inbox?.inputs ?? []).map((i) => ({ id: i.session_id, key: sessions.get(i.session_id)?.project_key ?? null, title: sessions.get(i.session_id)?.title ?? 'Question', tone: 'wait' as const })),
    ...idle.filter((s) => waitsOnOwner(s.attention)).map((s) => ({ id: s.id, key: s.project_key, title: s.title, tone: s.attention.kind === 'merge_blocked' || s.attention.kind === 'login' || s.attention.kind === 'step_failed' ? 'bad' as const : s.attention.kind === 'merged' || (s.attention.kind === 'finished' && s.attention.met) ? 'ok' as const : 'wait' as const })),
    ...(inbox?.failed ?? []).map((s) => ({ id: s.id, key: s.project_key, title: s.title, tone: 'bad' as const, reason: s.reason })),
    // the next phase of a plan (DISP-317)
    ...(inbox?.phases ?? []).map((p) => ({ id: p.phase_id, to: `/plans/${p.plan_id}`, key: null, title: `${p.plan_title}: phase ${p.position}`, tone: 'wait' as const })),
  ];
  // the inbox and the live list load one after the other: a session that is in both for a moment is listed once (DISP-331)
  const inNeeds = new Set(needs.filter((n) => !n.to).map((n) => n.id));
  const live = all.filter((s) => !inNeeds.has(s.id));
  const orch = new Map(orchestrations.map((o) => [o.session_id, o]));
  const inInbox = new Set(idle.map((s) => s.id));
  const waiting: WaitingEntry[] = [
    ...live.flatMap((s) => {
      if (s.status === 'running' && s.limit_wait) return [{ session: s, reason: 'usage limit', text: limitWaitText(s.limit_wait) }];
      if (asksOrchestrator(s)) return [{ session: s, reason: 'orchestrator', text: s.waiting_reason! }];
      // an idle orchestrator the inbox leaves out needs nothing from you: it waits for its steps (or is paused)
      if (s.status !== 'idle' || s.kind !== 'orchestrator' || inInbox.has(s.id)) return [];
      const o = orch.get(s.id);
      return [{ session: s, reason: o?.phase === 'paused' ? 'paused' : 'sub-agents', text: o?.waiting ?? 'Waiting for its steps' }];
    }),
    ...idle.filter((s) => !waitsOnOwner(s.attention)).map((s) => ({ session: s as Session, reason: s.attention.kind === 'merging' ? 'merge' : 'checks', text: s.attention.text })),
  ];
  return { needs, running: live.filter((s) => s.status === 'running' && !s.limit_wait).map((session) => ({ session })), waiting, queued: live.filter((s) => s.status === 'queued') };
}

/** How many things wait on you (the Inbox tab's badge). */
export function waitingCount(inbox?: Inbox): number {
  return (inbox?.inputs.length ?? 0) + (inbox?.idle.filter((s) => waitsOnOwner(s.attention)).length ?? 0) + (inbox?.failed?.length ?? 0) + (inbox?.phases?.length ?? 0);
}

/**
 * A session's status in a list: an idle session that Dispatch checks or merges shows that, not
 * "Your turn" (DISP-31); a batch whose question is with its orchestrator shows that, not "Needs you"
 * (DISP-164). Null: its plain session status.
 */
export function busyStatus(s: Pick<Session, 'status'> & Partial<Pick<Session, 'limit_wait' | 'waiting_reason'>>, attention?: Attention): { label: string; text: string } | null {
  // it stopped on the usage limit and goes on after the reset: not at work, and not your turn (DISP-108)
  if (s.status === 'running' && s.limit_wait) return { label: LIMIT_WAIT_LABEL, text: limitWaitText(s.limit_wait) };
  // its question is with its orchestrator: not your turn yet (DISP-164)
  if (asksOrchestrator({ status: s.status, waiting_reason: s.waiting_reason ?? null })) return { label: 'With orchestrator', text: s.waiting_reason! };
  if (s.status !== 'idle' || !attention || waitsOnOwner(attention)) return null;
  return { label: attention.kind === 'merging' ? 'Merging' : 'Checking', text: attention.text };
}

/** What Activity's search asks for (DISP-54). Dates are the owner's local days, `to` included. */
export interface SessionFilter { q: string; project: string; kind: string; from: string; to: string }
export const NO_FILTER: SessionFilter = { q: '', project: '', kind: '', from: '', to: '' };

/** Whether a search or filter is set: then results replace "Recently finished". */
export function filtering(f: SessionFilter): boolean {
  return !!(f.q.trim() || f.project || f.kind || f.from || f.to);
}

/** The query string for GET /api/sessions/search: local days become times, `to` the start of the next day. */
export function searchQuery(f: SessionFilter, offset = 0, limit = 30): string {
  const day = (d: string, plus = 0) => {
    const [y, m, dd] = d.split('-').map(Number);
    return new Date(y, m - 1, dd + plus).toISOString();
  };
  const p = new URLSearchParams();
  if (f.q.trim()) p.set('q', f.q.trim());
  if (f.project) p.set('project', f.project);
  if (f.kind) p.set('kind', f.kind);
  if (f.from) p.set('from', day(f.from));
  if (f.to) p.set('to', day(f.to, 1));
  p.set('limit', String(limit));
  if (offset) p.set('offset', String(offset));
  return p.toString();
}

/**
 * The search's pages as one list. Pages are fetched by offset, so a chat that moved up between
 * two pages comes again on the next one: it is shown once, where it was first (DISP-248).
 */
export function searchHits<T extends { id: number }>(pages: { sessions: T[] }[]): T[] {
  const seen = new Set<number>();
  return pages.flatMap((p) => p.sessions).filter((s) => !seen.has(s.id) && !!seen.add(s.id));
}

/** The statuses of a session that is not finished: the Live list, and open discussions (DISP-58). */
export const OPEN_STATUSES = 'queued,running,waiting_input,idle';

/** An open discussion untouched this long leaves Activity's list; it stays open on its item. */
const DISCUSSION_DAYS = 10;

/** The open discussions Activity shows: those with a message in the last DISCUSSION_DAYS days. */
export function recentDiscussions<T extends Pick<Session, 'updated_at'>>(open: T[], now = Date.now()): T[] {
  return open.filter((s) => now - Date.parse(s.updated_at) < DISCUSSION_DAYS * 86_400_000);
}

/** The discussions that are yours to close (DISP-245): another person's is theirs; with no sign-in, all. */
export function ownDiscussions<T extends Pick<Session, 'started_by'>>(open: T[], user: string | null | undefined): T[] {
  return user ? open.filter((s) => s.started_by === user) : open;
}

/**
 * Where a session's row opens. An open discussion opens on its item, beside it on desktop
 * (DISP-58), and the open assistant chat on its own screen: those screens show the open thread.
 * A finished chat, and every other session, opens on the session page.
 */
export function sessionLink(s: Pick<Session, 'id' | 'kind' | 'status' | 'item_ids'>, wide: boolean): string {
  const open = OPEN_STATUSES.split(',').includes(s.status);
  const item = s.item_ids[0];
  if (open && s.kind === 'discuss' && item) return wide ? `/items/${item}?discuss=1` : `/items/${item}/discuss`;
  if (open && s.kind === 'assistant') return '/assistant';
  return `/s/${s.id}`;
}

/** How far left a row must be dragged to close it, in px. Less springs back. */
export const SWIPE_CLOSE_PX = 96;

/**
 * Where a drag leaves the row: a mostly sideways drag to the left follows the finger (never
 * right of its place); a mostly up-and-down one is a scroll and leaves the row alone.
 */
export function swipeOffset(dx: number, dy: number, dragging: boolean): { dragging: boolean; offset: number } {
  if (!dragging && (Math.abs(dx) < 8 || Math.abs(dx) < Math.abs(dy))) return { dragging: false, offset: 0 };
  return { dragging: true, offset: Math.min(0, dx) };
}
