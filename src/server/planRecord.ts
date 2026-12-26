// The plan of a planning session and its phases (DISP-317): the record that Dispatch keeps. The
// rules are here, not in a prompt: what may change, by whom, and which status follows which.
import { itemKey, phaseInput, phasePatch, type Handover, type PhaseChange, type PhaseInput, type PhaseLook, type PhaseNote, type PhasePatch, type PhaseStatus, type Plan, type PlanDocuments, type PlanFinish, type PlanFinishStep, type PlanPatch, type PlanPhase, type PullRequest, type StartInput } from '../shared/types.ts';
import { finishGaps } from '../shared/attention.ts';
import { createHash } from 'node:crypto';
import type { Principal } from './access.ts';
import type { Bus } from './bus.ts';
import { now, type Row } from './db.ts';
import { canDrive } from './sessionGuard.ts';
import { SessionError } from './sessions.ts';
import type { Store } from './store.ts';
import type { Users } from './users.ts';
import { z, type ZodType } from 'zod';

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

/** The text of a phase that its owner approves with "Create and start", and what each part is called. */
const APPROVED = { title: 'title', goal: 'goal', outline_md: 'outline', done_when: 'done when' } as const;
/** `notes`: the last note there was then. */
type Approved = Record<keyof typeof APPROVED, string> & { notes: number };

type Part = keyof typeof APPROVED;
const PARTS = Object.keys(APPROVED) as Part[];

const said = z.string().trim().max(4000);
const needed = (why: string) => z.string({ error: why }).trim().min(1, why).max(4000);
/** What a phase's orchestrator says of one phase that is left. */
export const lookInput = z.object({
  phase: z.number().int(), keep: z.boolean(), why: needed('Say why.'),
  title: phasePatch.shape.title, goal: phasePatch.shape.goal, outline: phasePatch.shape.outline_md, done_when: phasePatch.shape.done_when,
  close_notes: z.array(z.number().int()).max(200).optional(),
});
export const handoverInput = z.object({ built: needed('Say what was built.'), differs: said.default(''), next: said.default(''), left: said.default('') });

/** What a phase says to whoever builds on it, its text and its open notes, as a digest: to see that it says something else now. */
const digest = (p: PlanPhase) => createHash('sha256').update(JSON.stringify([...PARTS.map((k) => p[k]), ...p.notes.filter((n) => !n.done).map((n) => n.id)])).digest('hex');

const problems = (e: z.ZodError, at: string) => e.issues.map((i) => `${[at, ...i.path].join('.')}: ${i.message}`);

export const STALE_PLAN = 'The plan changed since you opened it. Read it again.';

/** What an agent gave, checked, with its problems in words. */
export function checked<T>(schema: ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  throw new SessionError(r.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; '));
}

export class PlanRecords {
  /** the plans whose documents and items are being made now (planFinish.ts) */
  readonly making = new Set<number>();
  /** what the start of the ready phase says (app.ts: planPhases.ts) */
  startOf: ((plan: Plan) => Plan['start']) | null = null;
  /** the repos whose documents are behind (app.ts: planFinish.ts) */
  behindOf: ((plan: Plan) => string[]) | null = null;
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
      version: Number(r.version), phases, documents: this.documents(planId), proposal: this.proposal(planId), removal: removal ? { ...removal } : null, changes: this.changes(planId, phases), can_edit: false, start: null, documents_behind: [],
    };
  }

  view(planId: number, caller: Caller): Plan {
    const plan = this.get(planId);
    const s = this.store.session(plan.session_id)!;
    const start = this.startOf?.(plan) ?? null;
    return { ...plan, can_edit: canDrive(caller, s, this.users.installOwner), start, documents_behind: start?.documents_behind ?? (plan.state === 'closed' || plan.proposal ? this.behindOf?.(plan) ?? [] : []) };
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
    const looks = this.db.all<Row>('SELECT * FROM phase_looks WHERE id IN (SELECT max(id) FROM phase_looks WHERE plan_id = ? GROUP BY from_phase_id, phase_id) ORDER BY id', planId);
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
        orchestration_id: r.orchestration_id === null ? null : Number(r.orchestration_id), start_when_merged: r.waits_for !== null,
        start_note: r.start_note as string | null, next_up: r.status === 'ready' && (r.next_up === 'new' || r.next_up === 'shown'), ended: null,
        handover: r.handover === null ? null : (JSON.parse(String(r.handover)) as Handover),
        looked: looks.filter((l) => l.from_phase_id === r.id).map((l): PhaseLook => ({ phase_id: Number(l.phase_id), why: String(l.why), state: l.state as PhaseLook['state'] })),
      };
    }).map((p) => ({ ...p, ended: this.ended(p) }));
  }

  /** The changes of phases that wait for the owner, in the order of the phases. */
  private changes(planId: number, phases: PlanPhase[]): PhaseChange[] {
    return this.db.all<Row>("SELECT * FROM phase_looks WHERE plan_id = ? AND state = 'open'", planId).map((r): PhaseChange => {
      const now = phases.find((p) => p.id === r.phase_id)!;
      const base = JSON.parse(String(r.base)) as Record<Part, string>;
      const part = (k: Part) => r[k] as string | null;
      return {
        id: Number(r.id), phase_id: now.id, from_phase_id: Number(r.from_phase_id), why: String(r.why),
        title: part('title'), goal: part('goal'), outline_md: part('outline_md'), done_when: part('done_when'),
        close_notes: JSON.parse(String(r.close_notes)) as number[], moved: PARTS.filter((k) => part(k) !== null && now[k] !== base[k]),
      };
    }).sort((a, b) => phases.findIndex((p) => p.id === a.phase_id) - phases.findIndex((p) => p.id === b.phase_id));
  }

  /** Whether the orchestration of a running phase came to its end; 'stopped' also when it is gone. */
  orchestrationOver(p: Pick<PlanPhase, 'orchestration_id'>): 'done' | 'stopped' | null {
    const o = p.orchestration_id === null ? undefined : this.store.orchestration(p.orchestration_id);
    return !o || o.phase === 'stopped' ? 'stopped' : o.phase === 'done' ? 'done' : null;
  }

  /** The work of a phase came to its end: the owner may mark it done. */
  private ended(p: PlanPhase): PlanPhase['ended'] {
    if (p.status === 'running' && this.orchestrationOver(p) === 'done') {
      const gaps = finishGaps(this.store.orchestration(p.orchestration_id!)!);
      const met = !gaps && !p.handover?.left;
      return { met, text: met ? 'Its orchestration reached the goal.' : `Its orchestration ended, but the goal is not fully met: ${gaps || 'something is left to do'}.`, choose: !met };
    }
    return p.status === 'ready' && p.items.length && p.items.every((i) => i.status === 'done' || i.status === 'canceled') ? { met: true, text: 'All its items are done.', choose: false } : null;
  }

  /** The plan with a phase that this orchestration works on, or did. */
  planOfOrchestration(sessionId: number): number | undefined {
    return this.db.get<{ plan_id: number }>('SELECT plan_id FROM plan_phases WHERE orchestration_id = ?', sessionId)?.plan_id;
  }

  /** The phase this orchestration works on now; null: none, or that one is over. */
  workedOnBy(sessionId: number): PlanPhase | null {
    const r = this.db.get<{ id: number }>("SELECT id FROM plan_phases WHERE orchestration_id = ? AND status = 'running'", sessionId);
    return r ? this.phase(r.id) : null;
  }

  /** For the orchestration's own page: the plan and phase it is for, and how many changes of later phases it proposed that wait. */
  phaseOfOrchestration(sessionId: number): { plan_id: number; title: string; position: number; changes: number } | null {
    const r = this.db.get<{ plan_id: number; title: string; position: number; changes: number }>("SELECT p.plan_id, pl.title, p.position, (SELECT count(*) FROM phase_looks l WHERE l.from_phase_id = p.id AND l.state = 'open') AS changes FROM plan_phases p JOIN plans pl ON pl.id = p.plan_id WHERE p.orchestration_id = ?", sessionId);
    return r ? { ...r } : null;
  }

  phase(phaseId: number): PlanPhase {
    const r = this.db.get<{ plan_id: number }>('SELECT plan_id FROM plan_phases WHERE id = ?', phaseId);
    if (!r) throw new SessionError('Phase not found', 404);
    return this.phases(r.plan_id).find((p) => p.id === phaseId)!;
  }

  private documents(planId: number): PlanDocuments[] {
    const ignored = this.db.all<{ repo_id: number; session_id: number; folder: string }>('SELECT repo_id, session_id, folder FROM plan_doc_repos WHERE plan_id = ? AND ignored', planId);
    const note = (pr: PullRequest) => {
      const x = ignored.find((i) => i.repo_id === pr.repo_id && i.session_id === pr.session_id);
      return x ? { note: `This repo ignores ${x.folder}; the documents are added anyway.` } : {};
    };
    return this.db.all<{ session_id: number; key: string }>('SELECT d.session_id, p.key FROM plan_documents d JOIN projects p ON p.id = d.project_id WHERE d.plan_id = ? ORDER BY d.session_id', planId).map((d) => ({
      project_key: d.key, session_id: d.session_id,
      prs: this.store.prs({ session_id: d.session_id }).map((pr) => ({ id: pr.id, repo: pr.repo_full_name, state: pr.state, blocked: pr.blocked, ...note(pr) })),
    }));
  }

  /** What the agent proposed to make, with how far that is. */
  private proposal(planId: number): PlanFinish | null {
    const r = this.db.get<Row>("SELECT * FROM plan_finishes WHERE plan_id = ? AND state = 'open'", planId);
    return r ? {
      id: Number(r.id), plan_version: Number(r.plan_version), phase_id: r.phase_id === null ? null : Number(r.phase_id), running: this.making.has(planId), again: !!r.again,
      documents: JSON.parse(String(r.documents)) as PlanFinish['documents'], items: JSON.parse(String(r.items)) as PlanFinish['items'],
      steps: this.db.all<Omit<PlanFinishStep, 'edits'> & { edits: string | null }>('SELECT ref, kind, label, state, error, url, edits FROM plan_finish_steps WHERE finish_id = ? ORDER BY id', Number(r.id)).map((x) => ({ ...x, edits: x.edits ? JSON.parse(x.edits) as PlanFinishStep['edits'] : null })),
    } : null;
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
    this.db.tx(() => {
      this.set('plans', planId, plan, patch, planId);
      // its session is called the same, unless its owner gave that a name of its own
      const s = this.store.session(plan.session_id)!;
      if (patch.title !== undefined && patch.title !== plan.title && s.title === plan.title) this.bus.emit({ t: 'session', session: this.store.updateSession(s.id, { title: patch.title }) });
    });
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
    this.db.tx(() => {
      this.set('plan_phases', phaseId, p, { title, goal, outline_md, done_when }, p.plan_id);
      if (by === 'owner') this.approveMore(phaseId, { title, goal, outline_md, done_when });
    });
    return this.phase(phaseId);
  }

  /** A new outline, last or at `position` (from 1). */
  addPhase(planId: number, input: PhaseInput, _by: By, position?: number): PlanPhase {
    const phases = this.get(planId).phases;
    const at = Math.min(Math.max(1, position ?? phases.length + 1), phases.length + 1);
    this.inOrder([...phases.slice(0, at - 1), null, ...phases.slice(at - 1)], phases);
    return this.phase(this.change(planId, () => {
      this.db.run('UPDATE plan_phases SET position = position + 1 WHERE plan_id = ? AND position >= ?', planId, at);
      const id = this.db.run('INSERT INTO plan_phases (plan_id, position, title, goal, outline_md, done_when) VALUES (?, ?, ?, ?, ?, ?)',
        planId, at, input.title, input.goal ?? '', input.outline_md ?? '', input.done_when ?? '').lastId;
      // in a plan with nothing left to do it is what is next
      this.advance(planId, 0);
      return id;
    }));
  }

  /** A phase that has not started comes after those that have. One that was brought back in front of them may stay there. */
  private inOrder(phases: (PlanPhase | null)[], before: PlanPhase[]) {
    const last = (list: (PlanPhase | null)[]) => list.findLastIndex((p) => p && started(p));
    const early = (list: (PlanPhase | null)[]) => list.slice(0, Math.max(0, last(list))).filter((p) => !p || p.status === 'outline' || p.status === 'ready');
    const were = early(before);
    if (early(phases).some((p) => !were.includes(p))) throw new SessionError(`Phase ${phases[last(phases)]!.position} has started: what is not started comes after it.`);
  }

  /** Put the phases in this order: every one of the plan, once. */
  reorder(planId: number, phaseIds: number[], _by: By): Plan {
    const { phases } = this.get(planId);
    if (phaseIds.length !== phases.length || phases.some((p) => !phaseIds.includes(p.id))) throw new SessionError('Give every phase of the plan once.');
    const wanted = phaseIds.map((id) => phases.find((p) => p.id === id)!);
    const fixed = (list: PlanPhase[]) => list.filter((p) => started(p)).map((p) => p.id).join();
    if (fixed(wanted) !== fixed(phases)) throw new SessionError('Phases that have started keep their order.');
    if (phases.every((p, i) => p.id === phaseIds[i])) return this.get(planId);
    this.inOrder(wanted, phases);
    this.change(planId, () => phaseIds.forEach((id, i) => this.db.run('UPDATE plan_phases SET position = ? WHERE id = ?', i + 1, id)));
    return this.get(planId);
  }

  /**
   * The agent's whole list of phases, in order: one without an id is new. A phase that is not in it
   * is not removed: the list is refused, and nothing of it is kept. Returns what changed, in words.
   */
  setPhases(planId: number, list: { id?: number; title?: string; goal?: string; outline_md?: string; done_when?: string }[], by: By): string[] {
    const before = this.get(planId).phases;
    for (const { id } of list) if (id !== undefined && !before.some((p) => p.id === id)) throw this.noPhase(id, before);
    if (new Set(list.flatMap((x) => x.id ?? [])).size !== list.filter((x) => x.id !== undefined).length) throw new SessionError('A phase is in your list twice.');
    const missing = before.filter((p) => !list.some((x) => x.id === p.id)).map((p) => `${p.position} "${p.title}"`);
    if (missing.length) {
      throw new SessionError(missing.length === 1
        ? `Phase ${missing[0]} is not in your list. You cannot remove a phase: put it back, or use propose_phase_removal.`
        : `Phases ${missing.join(', ')} are not in your list. You cannot remove a phase: put them back, or use propose_phase_removal.`);
    }
    return this.db.tx(() => {
      const added = new Set<number>();
      const reworded = new Set<number>();
      const ids = list.map(({ id, ...given }) => {
        if (id === undefined) {
          const made = this.addPhase(planId, checked(phaseInput, given), by).id;
          added.add(made);
          return made;
        }
        const patch = checked(phasePatch, given);
        const old = before.find((p) => p.id === id)!;
        // a phase that has started may stand in the list, as it is
        if ((Object.keys(patch) as (keyof typeof patch)[]).some((k) => patch[k] !== undefined && patch[k] !== old[k])) {
          this.setPhase(id, patch, by);
          reworded.add(id);
        }
        return id;
      });
      this.reorder(planId, ids, by);
      const now = this.get(planId).phases;
      const kept = now.filter((p) => !added.has(p.id));
      return [
        ...now.filter((p) => reworded.has(p.id)).map((p) => `Changed phase ${p.position}: ${p.title}`),
        ...now.filter((p) => added.has(p.id)).map((p) => `Added phase ${p.position}: ${p.title}`),
        ...(kept.some((p, i) => p.id !== before[i].id) ? ['Phases reordered.'] : []),
      ];
    });
  }

  private noPhase(id: unknown, phases: PlanPhase[]) {
    return new SessionError(`No phase with id ${String(id)} in this plan. ${phases.length ? `There are: ${phases.map((p) => `phase ${p.position} (id ${p.id})`).join(', ')}.` : 'It has no phases yet.'}`);
  }

  /** A phase of this plan by its id, as the agent names one. */
  phaseOf(planId: number, id: unknown): PlanPhase {
    const { phases } = this.get(planId);
    const p = phases.find((x) => x.id === Number(id));
    if (!p) throw this.noPhase(id, phases);
    return p;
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

  // ---------- a phase hands over ----------

  /**
   * What the orchestrator of a phase leaves: its handover, and a word on every phase that is left.
   * All of it is kept or nothing is, and a refusal names everything that is wrong at once. `gaps`: the
   * steps that did not get done (finishGaps). Given again, it takes the place of the first one.
   * A word on a phase counts only for what its orchestrator was given of it: else it is refused once,
   * with what the phase says now. The answer keeps it all, for the caller's transaction: what a refusal
   * told must stay told.
   */
  handOver(phaseId: number, handover: unknown, looks: unknown, gaps: string): () => void {
    const from = this.phase(phaseId);
    if (from.status !== 'running') throw new SessionError(`Phase ${from.position} is ${IS[from.status]}: only a phase that runs hands over.`, 409);
    const { phases } = this.get(from.plan_id);
    const given = handoverInput.safeParse(handover ?? {});
    const wrong = given.success ? [] : problems(given.error, 'handover');
    if (gaps && !String((handover as Partial<Handover> | null | undefined)?.left ?? '').trim()) wrong.push(`${gaps[0].toUpperCase()}${gaps.slice(1)}. Say in handover.left what is left of this phase.`);

    const list = (Array.isArray(looks) ? looks : []) as { phase?: unknown }[];
    const left = phases.filter((p) => p.status === 'outline' || p.status === 'ready');
    const read = this.given(phaseId);
    const told: PlanPhase[] = [];
    for (const p of left) {
      const why = !list.some((x) => x?.phase === p.id) ? 'is not in your look ahead.' : read[p.id] !== digest(p) ? 'changed since you got it. Look at it again, as it is now:' : null;
      if (!why) continue;
      wrong.push(`Phase ${p.position} "${p.title}" (id ${p.id}) ${why}\n${this.phaseText(p).slice(1).join('\n')}`.trim());
      told.push(p);
    }
    const kept: { p: PlanPhase; look: z.infer<typeof lookInput>; parts: (string | null)[]; notes: number[] }[] = [];
    for (const [i, x] of list.entries()) {
      const r = lookInput.safeParse(x);
      if (!r.success) {
        wrong.push(...problems(r.error, `look_ahead.${i}`));
        continue;
      }
      const look = r.data;
      const p = phases.find((y) => y.id === look.phase);
      const name = `Phase ${p?.position}`;
      const text = { title: look.title, goal: look.goal, outline_md: look.outline, done_when: look.done_when };
      const parts = PARTS.map((k) => (text[k] === undefined || text[k] === p?.[k] ? null : text[k]!));
      const notes = [...new Set(look.close_notes ?? [])];
      const strange = notes.filter((n) => !p?.notes.some((y) => y.id === n && !y.done));
      const changes = parts.some((v) => v !== null) || notes.length > 0;
      if (!p) wrong.push(this.noPhase(look.phase, phases).message);
      else if (!left.includes(p)) wrong.push(`${name} is ${IS[p.status]}: leave it out of your look ahead.`);
      else if (list.findIndex((y) => y?.phase === p.id) !== i) wrong.push(`${name} is in your look ahead twice.`);
      else if (look.keep && changes) wrong.push(`${name}: you keep it as it is, and also change it. Say keep: false, or leave the change out.`);
      else if (!look.keep && !changes) wrong.push(`${name}: you say that it changes, but give nothing that does. Give the new text, or say keep: true.`);
      else if (strange.length) wrong.push(`${name} has no open note ${strange.join(', ')}.`);
      else kept.push({ p, look, parts, notes });
    }
    if (wrong.length || !given.success) {
      this.gave(phaseId, told);
      throw new SessionError(wrong.join('\n\n'));
    }

    return () => this.change(from.plan_id, () => {
      this.db.run('UPDATE plan_phases SET handover = ? WHERE id = ?', JSON.stringify(given.data), phaseId);
      this.db.run("UPDATE phase_looks SET state = 'replaced' WHERE from_phase_id = ? AND state IN ('kept', 'open')", phaseId);
      for (const { p, look, parts, notes } of kept) {
        const base = JSON.stringify({ ...Object.fromEntries(PARTS.map((k) => [k, p[k]])), notes: p.notes.filter((n) => !n.done).map((n) => n.id) });
        const close = JSON.stringify(notes);
        // the owner said no to exactly this, and the phase says what it said then: that answer stands
        const answered = !look.keep && !!this.db.get("SELECT 1 FROM phase_looks WHERE phase_id = ? AND state = 'declined' AND base = ? AND close_notes = ? AND title IS ? AND goal IS ? AND outline_md IS ? AND done_when IS ?", p.id, base, close, ...parts);
        const state = look.keep ? 'kept' : answered ? 'declined' : 'open';
        // a change that an earlier phase wanted and nobody answered: this one knows more
        if (state === 'open') this.db.run("UPDATE phase_looks SET state = 'replaced' WHERE phase_id = ? AND state = 'open'", p.id);
        this.db.run('INSERT INTO phase_looks (plan_id, phase_id, from_phase_id, verdict, why, title, goal, outline_md, done_when, base, close_notes, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          from.plan_id, p.id, phaseId, look.keep ? 'keep' : 'change', look.why, ...parts, base, close, state);
      }
    });
  }

  /** What the orchestrator of this phase was given of each phase: a digest, by its id. */
  private given(phaseId: number): Record<string, string> {
    return JSON.parse(this.db.get<{ given: string | null }>('SELECT given FROM plan_phases WHERE id = ?', phaseId)?.given ?? '{}') as Record<string, string>;
  }

  /** The orchestrator of this phase was told what these say now; none named: the whole plan. */
  gave(phaseId: number, phases = this.get(this.phase(phaseId).plan_id).phases) {
    this.db.run('UPDATE plan_phases SET given = ? WHERE id = ?', JSON.stringify({ ...this.given(phaseId), ...Object.fromEntries(phases.map((p) => [p.id, digest(p)])) }), phaseId);
  }

  /** A note that the orchestrator of phase `by` writes: it knows what it wrote, and no more than that. */
  noteFrom(by: number, phaseId: number, text: string): PhaseNote {
    const knew = this.given(by)[phaseId] === digest(this.phase(phaseId));
    const note = this.note(phaseId, text, 'agent');
    if (knew) this.gave(by, [this.phase(phaseId)]);
    return note;
  }

  /** The owner's answer to a change of a phase. Yes writes what they saw, as an edit of their own. */
  answerChange(changeId: number, accept: boolean, version: number): PlanPhase {
    const r = this.db.get<{ plan_id: number; phase_id: number; state: string }>('SELECT plan_id, phase_id, state FROM phase_looks WHERE id = ?', changeId);
    if (!r) throw new SessionError('Proposal not found', 404);
    this.check(r.plan_id, version);
    const x = this.get(r.plan_id).changes.find((c) => c.id === changeId);
    if (!x) throw new SessionError('This was answered already, or is over.', 409);
    this.change(r.plan_id, () => {
      this.db.run('UPDATE phase_looks SET state = ? WHERE id = ?', accept ? 'accepted' : 'declined', changeId);
      if (!accept) return;
      this.setPhase(r.phase_id, Object.fromEntries(PARTS.flatMap((k) => (x[k] === null ? [] : [[k, x[k]]]))), 'owner');
      for (const id of x.close_notes) this.noteDone(id, true, 'owner');
    });
    return this.phase(r.phase_id);
  }

  // ---------- what is left of a phase ----------

  /** What its orchestration left undone, in its own words or else the steps; empty: nothing. */
  leftOf(p: PlanPhase): string {
    if (p.handover?.left) return p.handover.left;
    const o = p.orchestration_id === null ? undefined : this.store.orchestration(p.orchestration_id);
    const gaps = o ? finishGaps(o) : '';
    return gaps && `${gaps[0].toUpperCase()}${gaps.slice(1)}.`;
  }

  /** Items that its orchestrator plans with become the phase's, but for those of another phase. No new version: the plan says what it said. */
  takeItems(phaseId: number, itemIds: number[]) {
    if (!itemIds.length) return;
    for (const it of this.store.itemsByIds([...new Set(itemIds)])) this.db.run('INSERT INTO plan_phase_items (phase_id, item_id, title) VALUES (?, ?, ?) ON CONFLICT (item_id) DO NOTHING', phaseId, it.id, it.title);
    this.changed(this.phase(phaseId).plan_id);
  }

  /** The owner moves what is left of a phase, with its open items, to one that has not started; null: to a new one, the first after those that have. */
  moveRest(phaseId: number, into: number | null) {
    const p = this.phase(phaseId);
    const after = Math.max(...this.get(p.plan_id).phases.filter(started).map((x) => x.position));
    const title = `Left over from phase ${p.position}`;
    this.change(p.plan_id, () => {
      const to = into === null ? this.addPhase(p.plan_id, { title, outline_md: this.leftOf(p) }, 'owner', after + 1) : this.phaseOf(p.plan_id, into);
      if (to.status !== 'outline' && to.status !== 'ready') throw new SessionError(`Phase ${to.position} is ${IS[to.status]}: move it to a phase that has not started.`, 409);
      if (into !== null) this.note(to.id, `${title}:\n${this.leftOf(p)}`, 'owner');
      // whoever reads later what this phase left undone reads where that went
      if (p.handover?.left) this.db.run('UPDATE plan_phases SET handover = ? WHERE id = ?', JSON.stringify({ ...p.handover, left: `Moved to the phase "${to.title}":\n${p.handover.left}` } satisfies Handover), p.id);
      this.db.run("UPDATE plan_phase_items SET phase_id = ? WHERE phase_id = ? AND item_id IN (SELECT id FROM items WHERE status NOT IN ('done', 'canceled'))", to.id, p.id);
    });
  }

  // ---------- removing a phase: the agent asks, the owner decides ----------

  proposeRemoval(planId: number, phaseId: number, into: number | null, reason: string) {
    if (this.get(planId).removal) throw new SessionError('The owner has not answered your last proposal yet: wait for that.');
    if (phaseId === into) throw new SessionError('Merge the phase into another one.');
    if (!reason.trim()) throw new SessionError('Say why.');
    for (const id of [phaseId, ...(into === null ? [] : [into])]) this.open(id, 'agent', 'text');
    this.change(planId, () => this.db.run('INSERT INTO phase_removals (plan_id, phase_id, into_phase_id, reason) VALUES (?, ?, ?, ?)', planId, phaseId, into, reason.trim()));
  }

  /** The owner's answer. Yes drops the phase, after the other one got what it says, its notes and its items. `lapsed`: that one, when a change of it waited. */
  answerRemoval(removalId: number, accept: boolean): { p: PlanPhase; lapsed: PlanPhase | null } {
    const r = this.db.get<{ plan_id: number; phase_id: number; into_phase_id: number | null; reason: string; state: string }>('SELECT * FROM phase_removals WHERE id = ?', removalId);
    if (!r) throw new SessionError('Proposal not found', 404);
    if (r.state !== 'open') throw new SessionError('This was answered already.', 409);
    const waited = accept && this.get(r.plan_id).changes.some((c) => c.phase_id === r.into_phase_id);
    this.change(r.plan_id, () => {
      this.db.run('UPDATE phase_removals SET state = ? WHERE id = ?', accept ? 'accepted' : 'declined', removalId);
      if (!accept) return;
      const p = this.phase(r.phase_id);
      const into = r.into_phase_id === null ? null : this.phase(r.into_phase_id);
      for (const x of into ? [p, into] : [p]) if (x.status !== 'outline' && x.status !== 'ready') throw new SessionError(`Phase ${x.position} is ${IS[x.status]} now: this cannot be done any more.`, 409);
      if (into) {
        const from = [`From "${p.title}":`, p.goal, p.outline_md, p.done_when && `Done when: ${p.done_when}`].filter(Boolean).join('\n\n');
        const outline_md = [into.outline_md, from].filter(Boolean).join('\n\n');
        // approved with it, unless what it is added to was not
        if (this.approved(into.id)?.outline_md === into.outline_md) this.approveMore(into.id, { outline_md });
        this.db.run('UPDATE plan_phases SET outline_md = ? WHERE id = ?', outline_md, into.id);
        // it was written for the text of before: a yes would write over what comes with this
        this.lapse(into.id);
        const read = !this.notApproved(into.id).includes('notes');
        for (const n of p.notes.filter((x) => !x.done)) this.db.run('INSERT INTO plan_phase_notes (phase_id, text, author) VALUES (?, ?, ?)', into.id, n.text, n.author);
        if (read) this.approveMore(into.id, { notes: this.lastNote() });
        this.db.run('UPDATE plan_phase_items SET phase_id = ? WHERE phase_id = ?', into.id, p.id);
      }
      this.move(p.id, 'dropped', { reason: into ? `Merged into phase ${into.position}: ${r.reason}` : r.reason });
    });
    return { p: this.phase(r.phase_id), lapsed: waited ? this.phase(r.into_phase_id!) : null };
  }

  // ---------- statuses ----------

  /** The phase, if it may get this status. */
  mayMove(phaseId: number, to: PhaseStatus): PlanPhase {
    const p = this.phase(phaseId);
    if (!NEXT[p.status].includes(to)) throw new SessionError(`Phase ${p.position} is ${IS[p.status]}: it cannot ${to === 'running' ? 'start' : `become ${IS[to]}`}.`, 409);
    return p;
  }

  /** A change that waits for the owner is over without their answer. */
  private lapse(phaseId: number) {
    this.db.run("UPDATE phase_looks SET state = 'lapsed' WHERE phase_id = ? AND state = 'open'", phaseId);
  }

  /** The one place where a phase gets a status. */
  move(phaseId: number, to: PhaseStatus, opts: { reason?: string } = {}): PlanPhase {
    const p = this.mayMove(phaseId, to);
    const reason = opts.reason?.trim();
    if (to === 'dropped' && !reason) throw new SessionError('Say why the phase is dropped.');
    this.change(p.plan_id, () => {
      const running = to === 'running' && this.phases(p.plan_id).find((x) => x.status === 'running');
      if (running) throw new SessionError(`Phase ${running.position} is still running.`, 409);
      this.db.run('UPDATE plan_phases SET status = ?, dropped_reason = ?, waits_for = NULL, start_note = NULL WHERE id = ?', to, to === 'dropped' ? reason! : null, phaseId);
      // what the owner picked is used once
      if (to === 'running') this.db.run('UPDATE plan_phases SET start_input = NULL WHERE id = ?', phaseId);
      // what the agent proposed about it is answered by this
      if (to === 'dropped') this.db.run("UPDATE phase_removals SET state = 'accepted' WHERE phase_id = ? AND state = 'open'", phaseId);
      if (to !== 'ready' && to !== 'outline') this.db.run("UPDATE phase_removals SET state = 'declined' WHERE (phase_id = ? OR into_phase_id = ?) AND state = 'open'", phaseId, phaseId);
      if (to !== 'ready' && to !== 'outline') this.lapse(phaseId);
      if (to === 'done' || (to === 'dropped' && p.status === 'ready')) this.advance(p.plan_id, p.position);
      // one that comes back to a plan with nothing left to do is what is next
      if (to === 'outline') this.advance(p.plan_id, 0);
    });
    return this.phase(phaseId);
  }

  /** What comes next: the first outline after `position`, else the first one, which came back later. Not in a plan that was not finished. */
  private advance(planId: number, position: number) {
    const phases = this.phases(planId);
    if (!this.db.get('SELECT 1 FROM plans WHERE id = ? AND finished_at IS NOT NULL', planId)) return;
    if (phases.some((p) => p.status === 'ready' || p.status === 'running')) return;
    const next = phases.find((p) => p.status === 'outline' && p.position > position) ?? phases.find((p) => p.status === 'outline');
    if (!next) return;
    this.move(next.id, 'ready');
    // the plan is under way: its owner hears that the next one can start
    if (phases.some((p) => p.status === 'done')) this.db.run("UPDATE plan_phases SET next_up = 'new' WHERE id = ?", next.id);
  }

  /** Its orchestration was stopped, or is gone: it can start again, and says why. That is no news to who stopped it. */
  putBack(phaseId: number) {
    this.db.tx(() => {
      const p = this.move(phaseId, 'ready');
      this.db.run('UPDATE plan_phases SET start_note = ? WHERE id = ?', `Its orchestration was stopped before the phase was done, so phase ${p.position} is ready again. Start it again, or mark it done when nothing is left of it.`, phaseId);
    });
  }

  /** An orchestration works on the phase: in the transaction that makes it. What the one before it handed over is in its goal (phaseGoal), and is not its own. */
  run(phaseId: number, orchestrationId: number) {
    this.move(phaseId, 'running');
    // the owner has acted on it: when it is stopped and ready again, that is no news
    this.db.run("UPDATE plan_phases SET orchestration_id = ?, next_up = 'later', handover = NULL, given = NULL WHERE id = ?", orchestrationId, phaseId);
  }

  /** The owner pressed "Create and start": the phase may start by itself with the text it has now. */
  approve(phaseId: number) {
    const p = this.phase(phaseId);
    this.db.run('UPDATE plan_phases SET approved = ? WHERE id = ?', JSON.stringify({ title: p.title, goal: p.goal, outline_md: p.outline_md, done_when: p.done_when, notes: this.lastNote() } satisfies Approved), phaseId);
  }

  private lastNote(): number {
    return this.db.get<{ id: number | null }>('SELECT max(id) AS id FROM plan_phase_notes')!.id ?? 0;
  }

  private approved(phaseId: number): Approved | null {
    return JSON.parse(this.db.get<{ approved: string | null }>('SELECT approved FROM plan_phases WHERE id = ?', phaseId)?.approved ?? 'null') as Approved | null;
  }

  /** What the owner changes after that is approved as well: these parts, and no others. */
  private approveMore(phaseId: number, patch: Partial<Approved>) {
    const was = this.approved(phaseId);
    if (was) this.db.run('UPDATE plan_phases SET approved = ? WHERE id = ?', JSON.stringify({ ...was, ...JSON.parse(JSON.stringify(patch)) as Partial<Approved> }), phaseId);
  }

  /** The parts of a phase that are not what its owner approved, by name. */
  notApproved(phaseId: number): string[] {
    const was = this.approved(phaseId);
    const p = this.phase(phaseId);
    if (!was) return [];
    const parts = PARTS.filter((k) => was[k] !== p[k]).map((k) => APPROVED[k]);
    // its open notes go in the goal; what the owner wrote themselves they have read
    return p.notes.some((n) => !n.done && n.author === 'agent' && n.id > was.notes) ? [...parts, 'notes'] : parts;
  }

  /** The phase starts by itself once these reviews are merged. */
  wait(phaseId: number, prIds: number[], also?: () => void) {
    const p = this.mayMove(phaseId, 'running');
    this.db.tx(() => {
      this.db.run('UPDATE plan_phases SET waits_for = ?, start_note = NULL WHERE id = ?', JSON.stringify(prIds), phaseId);
      also?.();
    });
    this.changed(p.plan_id);
  }

  /** What is kept of it, to put it back as it was. */
  keptStart(phaseId: number): string | null {
    return this.db.get<{ start_input: string | null }>('SELECT start_input FROM plan_phases WHERE id = ?', phaseId)?.start_input ?? null;
  }

  restoreStart(phaseId: number, kept: string | null) {
    this.db.run('UPDATE plan_phases SET start_input = ? WHERE id = ?', kept, phaseId);
  }

  private picked(phaseId: number): { input: StartInput; typed_for: string } | null {
    return JSON.parse(this.keptStart(phaseId) ?? 'null') as { input: StartInput; typed_for: string } | null;
  }

  /** What the owner picked for its start; null: nothing. A goal they typed is for the phase as it was then: without it once that says something else. */
  startInput(phaseId: number): StartInput | null {
    const x = this.picked(phaseId);
    return x && { ...x.input, goal: x.typed_for === digest(this.phase(phaseId)) ? x.input.goal : null };
  }

  /** The goal they typed, whether it still fits or not. */
  typedGoal(phaseId: number): string | null {
    return this.picked(phaseId)?.input.goal ?? null;
  }

  keepStart(phaseId: number, input: StartInput | null) {
    this.db.run('UPDATE plan_phases SET start_input = ? WHERE id = ?', input && JSON.stringify({ input, typed_for: digest(this.phase(phaseId)) }), phaseId);
  }

  waitsFor(phaseId: number): number[] {
    return JSON.parse(this.db.get<{ waits_for: string | null }>('SELECT waits_for FROM plan_phases WHERE id = ?', phaseId)?.waits_for ?? '[]') as number[];
  }

  /** It waits no more, and did not start: the plan says why, and it is in Needs you. */
  gaveUp(phaseId: number, why: string) {
    this.db.run("UPDATE plan_phases SET waits_for = NULL, start_note = ?, next_up = 'shown' WHERE id = ?", why, phaseId);
    this.changed(this.phase(phaseId).plan_id);
  }

  /** The owner wants to hear no more of this phase: it is on the plan. */
  later(phaseId: number) {
    this.db.run("UPDATE plan_phases SET waits_for = NULL, start_note = NULL, next_up = 'later' WHERE id = ?", phaseId);
    this.changed(this.phase(phaseId).plan_id);
  }

  /** The phases whose owner was not told yet that they are ready. They are told by who asks: each is given once. */
  news(planId: number): number[] {
    const ids = this.db.all<{ id: number }>("SELECT id FROM plan_phases WHERE plan_id = ? AND status = 'ready' AND next_up = 'new' ORDER BY position", planId).map((r) => r.id);
    for (const id of ids) this.db.run("UPDATE plan_phases SET next_up = 'shown' WHERE id = ?", id);
    return ids;
  }

  /** A status the owner sets by hand. Running is not one: a phase runs because an orchestration works on it. */
  setStatus(phaseId: number, to: PhaseStatus, opts: { reason?: string }): PlanPhase {
    const p = this.phase(phaseId);
    const plan = this.get(p.plan_id);
    if (to === 'running') throw new SessionError('Start the phase: it runs when its orchestration does.');
    if (to === 'done' && p.status === 'running' && !this.orchestrationOver(p)) throw new SessionError('Its orchestration still works on it: wait until it ends, or stop it.', 409);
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
      // this change is the proposal's own: what is left of it is not out of date
      this.db.run("UPDATE plan_finishes SET plan_version = (SELECT version + 1 FROM plans WHERE id = ?) WHERE plan_id = ? AND state = 'open'", planId, planId);
    });
  }

  // ---------- in words ----------

  /** A phase in lines: its name, then what it says and its open notes. */
  private phaseText(p: PlanPhase): string[] {
    return [
      `Phase ${p.position} (id ${p.id}): ${p.title} [${p.status}${p.dropped_reason ? `: ${p.dropped_reason}` : ''}]`,
      p.goal && `  Goal: ${p.goal}`,
      p.outline_md && `  Outline: ${p.outline_md}`,
      p.done_when && `  Done when: ${p.done_when}`,
      ...p.items.map((i) => `  Item ${i.key}: ${i.title} [${i.status}]`),
      ...p.notes.filter((n) => !n.done).map((n) => `  Note ${n.id}${n.author === 'owner' ? ' (from the owner)' : ''}: ${n.text}`),
    ].filter(Boolean);
  }

  /** The plan for the agent: every phase, what it is for, its status and its open notes. */
  text(plan: Plan): string {
    const kept = this.db.all<{ phase_id: number }>("SELECT DISTINCT phase_id FROM phase_removals WHERE plan_id = ? AND state = 'declined'", plan.id).map((r) => r.phase_id);
    // each change once, also when it was proposed and declined again
    const declined = this.db.all<Row>("SELECT max(id), phase_id, title, goal, outline_md, done_when, close_notes, why FROM phase_looks WHERE plan_id = ? AND state = 'declined' GROUP BY phase_id, title, goal, outline_md, done_when, close_notes ORDER BY 1", plan.id);
    const parts = (c: Record<Part, unknown>, notes: boolean) => [...PARTS.filter((k) => c[k] !== null).map((k) => APPROVED[k]), ...(notes ? ['notes'] : [])].join(', ');
    const main = plan.main_repo_id ? this.store.repo(plan.main_repo_id) : undefined;
    return [
      `Title: ${plan.title}`,
      main && `Main repo: ${main.github_name}`,
      plan.summary_md && `Summary: ${plan.summary_md}`,
      ...plan.phases.map((p) => [
        ...this.phaseText(p),
        plan.removal?.phase_id === p.id && '  You proposed to drop this phase. The owner has not answered yet.',
        kept.includes(p.id) && !over(p) && '  The owner kept this phase when you proposed to drop it.',
        ...plan.changes.filter((c) => c.phase_id === p.id).map((c) => `  A change of this phase waits for the owner (${parts(c, c.close_notes.length > 0)}): ${c.why}`),
        ...(over(p) ? [] : declined.filter((c) => c.phase_id === p.id)).map((c) => `  The owner kept this phase as it was when this change of it was proposed (${parts(c as Record<Part, unknown>, c.close_notes !== '[]')}): ${String(c.why)}`),
      ].filter(Boolean).join('\n')),
      !plan.phases.length && 'No phases yet.',
    ].filter(Boolean).join('\n');
  }
}
