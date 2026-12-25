// The plan of a planning session and its phases (DISP-317): the record that Dispatch keeps. The
// rules are here, not in a prompt: what may change, by whom, and which status follows which.
import { itemKey, type PhaseInput, type PhaseNote, type PhasePatch, type PhaseStatus, type Plan, type PlanDocuments, type PlanPatch, type PlanPhase } from '../shared/types.ts';
import type { Principal } from './access.ts';
import type { Bus } from './bus.ts';
import { now, type Row } from './db.ts';
import { canDrive } from './sessionGuard.ts';
import { SessionError } from './sessions.ts';
import type { Store } from './store.ts';
import type { Users } from './users.ts';

export type Caller = Pick<Principal, 'user' | 'legacy'>;
export type By = 'agent' | 'owner';

/** The design's table: which status may follow which. */
const NEXT: Record<PhaseStatus, PhaseStatus[]> = {
  outline: ['ready', 'dropped'],
  ready: ['running', 'done', 'dropped'],
  running: ['done', 'ready'],
  done: [],
  dropped: ['outline'],
};
const IS: Record<PhaseStatus, string> = { outline: 'an outline', ready: 'ready', running: 'running', done: 'done', dropped: 'dropped' };
const over = (p: Pick<PlanPhase, 'status'>) => p.status === 'done' || p.status === 'dropped';
const started = (p: Pick<PlanPhase, 'status'>) => p.status === 'running' || p.status === 'done';

export const STALE_PLAN = 'The plan changed since you opened it. Read it again.';

export class PlanRecords {
  private store: Store;
  private bus: Bus;
  private users: Pick<Users, 'installOwner'>;

  constructor(deps: { store: Store; bus: Bus; users: Pick<Users, 'installOwner'> }) {
    this.store = deps.store;
    this.bus = deps.bus;
    this.users = deps.users;
  }

  private get db() {
    return this.store.db;
  }

  // ---------- reading ----------

  /** A new plan, in the transaction that makes its session. */
  create(sessionId: number, title: string) {
    this.db.run('INSERT INTO plans (session_id, title) VALUES (?, ?)', sessionId, title);
  }

  /** The plan as nobody in particular sees it (`can_edit` is for `view`). */
  get(planId: number): Plan {
    const r = this.db.get<Row>('SELECT * FROM plans WHERE id = ?', planId);
    if (!r) throw new SessionError('Plan not found', 404);
    const phases = this.phases(planId);
    const removal = this.db.get<Plan['removal'] & object>("SELECT id, phase_id, into_phase_id, reason FROM phase_removals WHERE plan_id = ? AND state = 'open'", planId);
    return {
      id: planId, session_id: Number(r.session_id), title: String(r.title), summary_md: String(r.summary_md),
      project_keys: this.store.planProjects(Number(r.session_id)).map((p) => p.key), main_repo_id: r.main_repo_id === null ? null : Number(r.main_repo_id),
      state: phases.length && phases.every(over) ? 'closed' : r.finished_at ? 'open' : 'draft',
      version: Number(r.version), phases, documents: this.documents(planId), removal: removal ? { ...removal } : null, can_edit: false,
    };
  }

  view(planId: number, caller: Caller): Plan {
    const plan = this.get(planId);
    const s = this.store.session(plan.session_id)!;
    return { ...plan, can_edit: canDrive(caller, s, this.users.installOwner) };
  }

  ofSession(sessionId: number): Plan | undefined {
    const r = this.db.get<{ id: number }>('SELECT id FROM plans WHERE session_id = ?', sessionId);
    return r && this.get(r.id);
  }

  /** The plans worth a line, newest first: one without phases is only a talk so far. */
  list(caller: Caller): Plan[] {
    return this.db.all<{ id: number }>('SELECT id FROM plans p WHERE EXISTS (SELECT 1 FROM plan_phases WHERE plan_id = p.id) ORDER BY id DESC').map((r) => this.view(r.id, caller));
  }

  private phases(planId: number): PlanPhase[] {
    const notes = this.db.all<Row>('SELECT n.* FROM plan_phase_notes n JOIN plan_phases p ON p.id = n.phase_id WHERE p.plan_id = ? ORDER BY n.id', planId);
    const items = this.db.all<Row>(
      'SELECT x.phase_id, i.id, i.number, i.title, i.status, pr.key FROM plan_phase_items x JOIN plan_phases p ON p.id = x.phase_id JOIN items i ON i.id = x.item_id JOIN projects pr ON pr.id = i.project_id WHERE p.plan_id = ? ORDER BY i.id', planId);
    return this.db.all<Row>('SELECT * FROM plan_phases WHERE plan_id = ? ORDER BY position', planId).map((r) => {
      const mine = items.filter((i) => i.phase_id === r.id);
      return {
        id: Number(r.id), plan_id: planId, position: Number(r.position), title: String(r.title), goal: String(r.goal), outline_md: String(r.outline_md), done_when: String(r.done_when),
        status: r.status as PhaseStatus, dropped_reason: r.dropped_reason as string | null,
        notes: notes.filter((n) => n.phase_id === r.id).map((n): PhaseNote => ({ id: Number(n.id), text: String(n.text), author: n.author as By, done: !!n.done, created_at: String(n.created_at) })),
        item_ids: mine.map((i) => Number(i.id)),
        items: mine.map((i) => ({ key: itemKey(String(i.key), Number(i.number)), title: String(i.title), status: i.status as PlanPhase['items'][number]['status'] })),
        orchestration_id: r.orchestration_id === null ? null : Number(r.orchestration_id), start_when_merged: !!r.start_when_merged,
      };
    });
  }

  phase(phaseId: number): PlanPhase {
    const r = this.db.get<{ plan_id: number }>('SELECT plan_id FROM plan_phases WHERE id = ?', phaseId);
    if (!r) throw new SessionError('Phase not found', 404);
    return this.phases(r.plan_id).find((p) => p.id === phaseId)!;
  }

  private documents(planId: number): PlanDocuments[] {
    return this.db.all<{ session_id: number; key: string }>('SELECT d.session_id, p.key FROM plan_documents d JOIN projects p ON p.id = d.project_id WHERE d.plan_id = ? ORDER BY d.session_id', planId).map((d) => ({
      project_key: d.key, session_id: d.session_id,
      prs: this.store.prs({ session_id: d.session_id }).map((pr) => ({ id: pr.id, repo: pr.repo_full_name, state: pr.state, blocked: pr.blocked })),
    }));
  }

  // ---------- changing ----------

  /** Refuses a change by somebody who saw another version of the plan. */
  check(planId: number, version: number) {
    if (this.get(planId).version !== version) throw new SessionError(STALE_PLAN, 409);
  }

  /** Make a change, with a new version of the plan; open screens read it again. */
  private change<T>(planId: number, fn: () => T): T {
    const out = this.db.tx(() => {
      const r = fn();
      this.db.run('UPDATE plans SET version = version + 1 WHERE id = ?', planId);
      return r;
    });
    this.changed(planId);
    return out;
  }

  changed(planId: number) {
    this.bus.emit({ t: 'plan', plan_id: planId });
  }

  edit(planId: number, patch: PlanPatch, _by: By): Plan {
    const plan = this.get(planId);
    if (patch.main_repo_id != null) {
      const repo = this.store.repo(patch.main_repo_id);
      if (!repo || !plan.project_keys.includes(this.store.project(repo.project_id)!.key)) throw new SessionError('That repo is not in this plan.');
    }
    this.set('plans', planId, plan, patch, planId);
    return this.get(planId);
  }

  /** Write the fields of `patch` that differ from `old`; when none does, nothing changes. */
  private set(table: 'plans' | 'plan_phases', id: number, old: object, patch: object, planId: number) {
    const changes = Object.entries(patch).filter(([k, v]) => v !== undefined && v !== (old as Record<string, unknown>)[k]);
    if (!changes.length) return;
    this.change(planId, () => this.db.run(`UPDATE ${table} SET ${changes.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`, ...changes.map(([, v]) => v as string), id));
  }

  /** A phase that may still change; the owner alone writes on one that started or was dropped. */
  private open(phaseId: number, by: By, what: 'text' | 'notes'): PlanPhase {
    const p = this.phase(phaseId);
    if (p.status === 'outline' || p.status === 'ready' || (by === 'owner' && what === 'notes')) return p;
    throw new SessionError(`Phase ${p.position} is ${IS[p.status]}: ${by === 'agent' ? 'you cannot change it. Tell the owner, or note it on a later phase.' : 'its text stays as it is. Add a note to it.'}`);
  }

  setPhase(phaseId: number, { title, goal, outline_md, done_when }: PhasePatch, by: By): PlanPhase {
    const p = this.open(phaseId, by, 'text');
    this.set('plan_phases', phaseId, p, { title, goal, outline_md, done_when }, p.plan_id);
    return this.phase(phaseId);
  }

  /** A new outline, last or at `position` (from 1). */
  addPhase(planId: number, input: PhaseInput, _by: By, position?: number): PlanPhase {
    const phases = this.get(planId).phases;
    const at = Math.min(Math.max(1, position ?? phases.length + 1), phases.length + 1);
    this.inOrder([...phases.slice(0, at - 1), null, ...phases.slice(at - 1)]);
    return this.phase(this.change(planId, () => {
      this.db.run('UPDATE plan_phases SET position = position + 1 WHERE plan_id = ? AND position >= ?', planId, at);
      return this.db.run('INSERT INTO plan_phases (plan_id, position, title, goal, outline_md, done_when) VALUES (?, ?, ?, ?, ?, ?)',
        planId, at, input.title, input.goal ?? '', input.outline_md ?? '', input.done_when ?? '').lastId;
    }));
  }

  /** A phase that has not started comes after those that have: before them it would never be the next one. */
  private inOrder(phases: (PlanPhase | null)[]) {
    const last = phases.findLastIndex((p) => p && started(p));
    if (phases.slice(0, Math.max(0, last)).some((p) => !p || p.status === 'outline' || p.status === 'ready')) throw new SessionError(`Phase ${phases[last]!.position} has started: what is not started comes after it.`);
  }

  /** Put the phases in this order: every one of the plan, once. */
  reorder(planId: number, phaseIds: number[], _by: By): Plan {
    const { phases } = this.get(planId);
    if (phaseIds.length !== phases.length || phases.some((p) => !phaseIds.includes(p.id))) throw new SessionError('Give every phase of the plan once.');
    const wanted = phaseIds.map((id) => phases.find((p) => p.id === id)!);
    const fixed = (list: PlanPhase[]) => list.filter((p) => started(p)).map((p) => p.id).join();
    if (fixed(wanted) !== fixed(phases)) throw new SessionError('Phases that have started keep their order.');
    if (phases.every((p, i) => p.id === phaseIds[i])) return this.get(planId);
    this.inOrder(wanted);
    this.change(planId, () => phaseIds.forEach((id, i) => this.db.run('UPDATE plan_phases SET position = ? WHERE id = ?', i + 1, id)));
    return this.get(planId);
  }

  note(phaseId: number, text: string, by: By): PhaseNote {
    const p = this.open(phaseId, by, 'notes');
    const id = this.change(p.plan_id, () => this.db.run('INSERT INTO plan_phase_notes (phase_id, text, author) VALUES (?, ?, ?)', phaseId, text, by).lastId);
    return this.phase(phaseId).notes.find((n) => n.id === id)!;
  }

  /** The plan and phase a note is on. */
  notePlace(noteId: number): { plan_id: number; phase_id: number } | undefined {
    return this.db.get('SELECT p.plan_id, p.id AS phase_id FROM plan_phase_notes n JOIN plan_phases p ON p.id = n.phase_id WHERE n.id = ?', noteId);
  }

  noteDone(noteId: number, done: boolean, by: By) {
    const at = this.notePlace(noteId);
    if (!at) throw new SessionError('Note not found', 404);
    const p = this.open(at.phase_id, by, 'notes');
    if (p.notes.find((n) => n.id === noteId)!.done === done) return;
    this.change(at.plan_id, () => this.db.run('UPDATE plan_phase_notes SET done = ? WHERE id = ?', done ? 1 : 0, noteId));
  }

  // ---------- statuses ----------

  /** The one place where a phase gets a status. */
  move(phaseId: number, to: PhaseStatus, opts: { reason?: string } = {}): PlanPhase {
    const p = this.phase(phaseId);
    if (!NEXT[p.status].includes(to)) throw new SessionError(`Phase ${p.position} is ${IS[p.status]}: it cannot become ${IS[to]}.`, 409);
    const reason = opts.reason?.trim();
    if (to === 'dropped' && !reason) throw new SessionError('Say why the phase is dropped.');
    this.change(p.plan_id, () => {
      const running = to === 'running' && this.phases(p.plan_id).find((x) => x.status === 'running');
      if (running) throw new SessionError(`Phase ${running.position} is still running.`, 409);
      this.db.run('UPDATE plan_phases SET status = ?, dropped_reason = ?, start_when_merged = 0 WHERE id = ?', to, to === 'dropped' ? reason! : null, phaseId);
      if (to === 'done' || (to === 'dropped' && p.status === 'ready')) this.advance(p.plan_id, p.position);
    });
    return this.phase(phaseId);
  }

  /** What comes next: the first outline after `position`, else the first one, which came back later. */
  private advance(planId: number, position: number) {
    const phases = this.phases(planId);
    if (phases.some((p) => p.status === 'ready' || p.status === 'running')) return;
    const next = phases.find((p) => p.status === 'outline' && p.position > position) ?? phases.find((p) => p.status === 'outline');
    if (next) this.move(next.id, 'ready');
  }

  /** A status the owner sets by hand. Running is not one: a phase runs because an orchestration works on it. */
  setStatus(phaseId: number, to: PhaseStatus, opts: { reason?: string }): PlanPhase {
    const p = this.phase(phaseId);
    const plan = this.get(p.plan_id);
    if (to === 'running') throw new SessionError('Start the phase: it runs when its orchestration does.');
    if (to === 'ready') {
      if (p.status === 'running') throw new SessionError('Stop its orchestration: the phase is then ready again.');
      if (plan.state === 'draft') throw new SessionError('Finish the plan first: its first phase is then ready.');
      const other = plan.phases.find((x) => x.status === 'ready' || x.status === 'running');
      if (other) throw new SessionError(`Phase ${other.position} is ${IS[other.status]}: one phase at a time.`, 409);
    }
    return this.move(phaseId, to, opts);
  }

  /** The plan was finished: it is open, and its first phase that is left is ready. */
  finished(planId: number) {
    this.change(planId, () => {
      this.db.run('UPDATE plans SET finished_at = coalesce(finished_at, ?) WHERE id = ?', now(), planId);
      this.advance(planId, 0);
    });
  }

  // ---------- in words ----------

  /** The plan for the agent: every phase, what it is for, its status and its open notes. */
  text(plan: Plan): string {
    const main = plan.main_repo_id ? this.store.repo(plan.main_repo_id) : undefined;
    return [
      `Title: ${plan.title}`,
      main && `Main repo: ${main.github_name}`,
      plan.summary_md && `Summary: ${plan.summary_md}`,
      ...plan.phases.map((p) => [
        `Phase ${p.position} (id ${p.id}): ${p.title} [${p.status}${p.dropped_reason ? `: ${p.dropped_reason}` : ''}]`,
        p.goal && `  Goal: ${p.goal}`,
        p.outline_md && `  Outline: ${p.outline_md}`,
        p.done_when && `  Done when: ${p.done_when}`,
        ...p.items.map((i) => `  Item ${i.key}: ${i.title} [${i.status}]`),
        ...p.notes.filter((n) => !n.done).map((n) => `  Note ${n.id}${n.author === 'owner' ? ' (from the owner)' : ''}: ${n.text}`),
      ].filter(Boolean).join('\n')),
      !plan.phases.length && 'No phases yet.',
    ].filter(Boolean).join('\n');
  }
}
