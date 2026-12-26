// The phases of a plan at work (DISP-317): one starts as an orchestration once the plan's documents are
// merged, it ends with that orchestration, or as its owner chooses, and the next one is then in Needs you. What happens is read
// from the database each time (`settle`), so an event that was missed, or a restart, loses nothing.
import type { z } from 'zod';
import { inboxPhaseText } from '../shared/attention.ts';
import { finishState } from '../shared/planState.ts';
import { DEFAULT_RUN_OPTIONS, FINAL_STATUSES, type Handover, type InboxPhase, type Orchestration, type PhaseEnd, type Plan, type PlanPhase, type Session, orchestrationInput } from '../shared/types.ts';
import type { Attachments } from './attachments.ts';
import type { Bus } from './bus.ts';
import type { GitHub } from './github.ts';
import type { Notifier } from './notify.ts';
import type { Orchestrator } from './orchestrator.ts';
import { HALF, type PlanFinishes } from './planFinish.ts';
import type { PlanRecords } from './planRecord.ts';
import { SessionError, type Sessions } from './sessions.ts';
import type { Store } from './store.ts';

type Input = z.infer<typeof orchestrationInput>;

const line = (s: string) => s.replace(/\s+/g, ' ').trim();

/** What an orchestrator handed over, for the one that goes on from there. */
const handedOver = (h: Handover) => [
  `- What was built: ${h.built}`,
  h.differs && `- What differs from the plan: ${h.differs}`,
  h.next && `- What you must know: ${h.next}`,
  h.left && `- What it left undone: ${h.left}`,
].filter(Boolean).join('\n');

/** The goal of the orchestration that builds a phase: all that the plan says about it, and where its documents are. */
export function phaseGoal(plan: Plan, phase: PlanPhase, documents: string[]): string {
  const notes = phase.notes.filter((n) => !n.done);
  // the last one that is done; what those before it left is in the documents
  const before = plan.phases.findLast((p) => p.position < phase.position && p.status === 'done');
  const left = before?.handover;
  const later = plan.phases.filter((p) => p.position > phase.position && p.status !== 'dropped' && p.status !== 'done');
  return [
    `Phase ${phase.position} of ${plan.phases.length} of the plan "${line(plan.title)}": ${line(phase.title)}`,
    phase.goal && `Goal: ${phase.goal}`,
    phase.outline_md && `What it changes:\n${phase.outline_md}`,
    phase.done_when && `Done when: ${phase.done_when}`,
    left && `What the phase before it left for you (phase ${before.position}, "${line(before.title)}"):\n${handedOver(left)}`,
    phase.status === 'ready' && phase.handover && `An orchestration of this phase was stopped after it had finished once. It said:\n${handedOver(phase.handover)}`,
    notes.length && `Notes from the planning:\n${notes.map((n) => `- ${line(n.text)}`).join('\n')}`,
    phase.items.length ? `Its items are in the trackers already; plan with these:\n${phase.items.map((i) => `- ${i.key} ${line(i.title)}`).join('\n')}` : 'It has no items yet. Ask me what is open, file the items it needs, then plan them.',
    documents.length && `Read the plan's documents first. They have the reasons, the decisions and the approved pages:\n${documents.map((d) => `- ${d}`).join('\n')}`,
    later.length && `Build this phase only. These come later: tell me when something belongs to one of them, and do not build it now.\n${later.map((p) => `- ${p.position}. ${line(p.title)}`).join('\n')}`,
  ].filter(Boolean).join('\n\n');
}

export class PlanPhases {
  private store: Store;
  private sessions: Sessions;
  private github: GitHub;
  private orchestrator: Pick<Orchestrator, 'start' | 'ownerWrote'>;
  private notifier: Notifier;
  private records: PlanRecords;
  private finishes: PlanFinishes;
  private attachments: Attachments;
  private off: () => void;

  constructor(deps: { store: Store; bus: Bus; sessions: Sessions; github: GitHub; orchestrator: Pick<Orchestrator, 'start' | 'ownerWrote'>; notifier: Notifier; records: PlanRecords; finishes: PlanFinishes; attachments: Attachments }) {
    this.store = deps.store;
    this.sessions = deps.sessions;
    this.github = deps.github;
    this.orchestrator = deps.orchestrator;
    this.notifier = deps.notifier;
    this.records = deps.records;
    this.finishes = deps.finishes;
    this.attachments = deps.attachments;
    this.off = deps.bus.on((e) => {
      if (e.t === 'plan') this.later(e.plan_id);
      if (e.t === 'orchestration' && e.orchestration.phase === 'stopped') this.later(this.records.planOfOrchestration(e.orchestration.session_id));
      if (e.t === 'session' && e.session.kind === 'orchestrator' && FINAL_STATUSES.includes(e.session.status)) this.later(this.records.planOfOrchestration(e.session.id));
    });
  }

  private stopped = false;
  stop() {
    this.stopped = true;
    this.off();
  }

  private get db() {
    return this.store.db;
  }

  /** After a server start: what happened to the plans while it was down. */
  resume() {
    for (const { id } of this.db.all<{ id: number }>('SELECT id FROM plans')) {
      this.safely(id, () => this.finishes.cutOff(id));
    }
  }

  /** A review of this batch changed, or its turn ended: the plan may have waited for that. */
  documentsChanged(s: Pick<Session, 'id'>) {
    this.later(this.store.documentsPlan(s.id));
  }

  /** Once what is running now, a transaction perhaps, is through; however often it is asked meanwhile. */
  private queued = new Set<number>();
  private later(planId: number | undefined) {
    if (planId === undefined || this.queued.has(planId)) return;
    this.queued.add(planId);
    queueMicrotask(() => {
      this.queued.delete(planId);
      if (!this.stopped) this.safely(planId);
    });
  }

  private safely(planId: number, first?: () => void) {
    try {
      first?.();
      this.settle(planId);
    } catch (e) {
      console.warn('plan %s: %s', planId, (e as Error).message);
    }
  }

  /** Bring a plan in line with what happened to its orchestrations and reviews. Doing it again changes nothing. */
  private settle(planId: number) {
    this.closeBatches(planId);
    for (const p of this.records.get(planId).phases) {
      if (p.status !== 'running') continue;
      if (this.records.orchestrationOver(p) === 'stopped') this.records.putBack(p.id);
      else if (p.ended?.met && ['completed', 'stopped'].includes(this.store.session(p.orchestration_id!)!.status)) this.records.move(p.id, 'done');
    }
    this.startMerged(planId);
    this.announce(planId);
    if (this.records.get(planId).state === 'closed') this.prune(planId);
  }

  // ---------- ending ----------

  /** The owner ends a phase whose orchestration did, or goes on with it when its goal was not met. */
  end(phaseId: number, how: PhaseEnd) {
    const p = this.records.mayMove(phaseId, 'done');
    const id = p.orchestration_id;
    if (p.status !== 'running' || id === null) throw new SessionError(`No orchestration worked on phase ${p.position}.`, 409);
    if (!p.ended) throw new SessionError('Its orchestration still works on it: wait until it ends, or stop it.', 409);
    if (how.how !== 'done' && p.ended.met) throw new SessionError(`Nothing is left of phase ${p.position}: mark it done.`, 409);
    if (how.how === 'go_on') {
      this.sessions.send(id, `Go on with this phase. What is left:\n\n${this.records.leftOf(p)}\n\nPlan it with set_plan, and finish again.`);
      return this.orchestrator.ownerWrote(id);
    }
    // both or neither: a phase that is done has its orchestration completed
    this.db.tx(() => {
      if (how.how === 'move') this.records.moveRest(p.id, how.into);
      this.records.move(p.id, 'done');
      this.sessions.finish(id, 'completed');
    });
  }

  // ---------- starting ----------

  /** What the start of the ready phase says; null when none is ready. */
  form(plan: Plan): Plan['start'] {
    const phase = plan.phases.find((p) => p.status === 'ready');
    return phase && plan.state === 'open' ? { phase_id: phase.id, goal: phaseGoal(plan, phase, this.finishes.addresses(plan)), documents_behind: this.finishes.behind(plan), input: this.records.startInput(phase.id), cost_limit_usd: this.limit(phase) } : null;
  }

  /** The cost limit of a start without the form: what its owner picked last, also for an orchestration of it that was stopped. */
  private limit(phase: PlanPhase): number | null {
    const picked = this.records.startInput(phase.id);
    if (picked) return picked.cost_limit_usd;
    return phase.orchestration_id === null ? null : this.store.orchestration(phase.orchestration_id)?.cost_limit_usd ?? null;
  }

  /** The owner starts the phase that is ready. */
  start(phaseId: number, input: Input, startedBy: string): Orchestration {
    const phase = this.records.phase(phaseId);
    const plan = this.records.get(phase.plan_id);
    const state = finishState(plan);
    if (state === 'running') throw new SessionError("Dispatch is making the plan's documents and items now: wait until that is done.", 409);
    if (state === 'stopped' || state === 'stopped_old') throw new SessionError('Finishing the plan stopped halfway: go on with that first, or put it away.', 409);
    const open = this.open(plan).map((x) => x.repo);
    if (open.length) throw new SessionError(`Merge the plan's documents first: ${open.join(', ')}.`, 409);
    return this.begin(phase, input, startedBy);
  }

  /** The phase runs, and its orchestration is made, in one transaction; `also` goes with it. */
  private begin(phase: PlanPhase, input: Input, startedBy: string | null, also?: () => void): Orchestration {
    this.records.mayMove(phase.id, 'running');
    const waits = this.unanswered(phase);
    if (waits) throw new SessionError(waits, 409);
    const typed = this.records.startInput(phase.id)?.goal === null ? this.records.typedGoal(phase.id) : null;
    const o = this.orchestrator.start(input, startedBy, undefined, (s) => {
      this.records.run(phase.id, s.id);
      also?.();
    });
    if (typed && typed !== input.goal) this.sessions.systemNote(o.session_id, `The phase changed after you typed a goal for it, so that goal is not used. You had typed:\n\n${typed}`);
    return o;
  }

  /** Start it without its owner at the form: with what they picked there before, else with what they start every orchestration with. */
  private beginByItself(phase: PlanPhase, also?: () => void) {
    const plan = this.records.get(phase.plan_id);
    const { started_by } = this.store.session(plan.session_id)!;
    const removed = this.sessions.removedStarter(started_by);
    if (removed) throw new SessionError(removed.message, 403);
    const goal = phaseGoal(plan, phase, this.finishes.addresses(plan));
    const picked = this.records.startInput(phase.id);
    this.begin(phase, picked ? orchestrationInput.parse({ ...picked, goal: picked.goal ?? goal }) : {
      goal, title: line(phase.title).slice(0, 80), project_keys: plan.project_keys,
      max_children: 2, answer_children: true, notify_owner: 'needs_you', cost_limit_usd: this.limit(phase), options: DEFAULT_RUN_OPTIONS,
    }, started_by, also);
  }

  /** The reviews of the plan's documents that nobody merged or closed yet. */
  private open(plan: Plan) {
    return plan.documents.flatMap((d) => d.prs.filter((x) => x.state === 'open'));
  }

  /** "Create and start": now, or once the documents are merged. `made` is kept in the transaction that does it. */
  async startAfterCreate({ id, plan_id }: PlanPhase, made: () => void) {
    await this.finishes.readReviews(plan_id);
    // the owner said Later meanwhile
    if (!this.finishes.starts(plan_id)) return made();
    const phase = this.records.phase(id);
    // dropped or done meanwhile, by its owner
    if (phase.status !== 'ready') return made();
    const open = this.open(this.records.get(plan_id));
    const closed = this.finishes.closedDocuments(plan_id);
    const half = this.finishes.halfWritten(plan_id);
    // a change that waits can still be answered while the reviews are open
    const not = closed.length ? this.closedReview(closed) : half.length ? this.notWritten(half) : this.changedText(id) ?? (open.length ? null : this.unanswered(phase));
    if (not) {
      made();
      return this.giveUp(phase, not);
    }
    if (!open.length) return this.beginByItself(phase, made);
    this.records.wait(id, open.map((x) => x.id), made);
  }

  /** The owner is not to be asked about this phase, and it does not start by itself, also not after documents that are written now. */
  putOff(phaseId: number) {
    this.finishes.cancelStart(this.records.phase(phaseId));
    this.records.later(phaseId);
  }

  /** A phase that waits for the documents: it starts at the last merge, and not when one was closed. */
  private startMerged(planId: number) {
    const plan = this.records.get(planId);
    const phase = plan.phases.find((p) => p.start_when_merged);
    if (!phase) return this.finishes.mergeByItself(planId, false);
    // while the documents are being written, or that stopped halfway, nothing of them is merged
    if (['running', 'stopped', 'stopped_old'].includes(finishState(plan))) return this.finishes.mergeByItself(planId, false, HALF);
    const open = this.open(plan);
    const waits = this.records.waitsFor(phase.id);
    const closed = waits.map((id) => this.store.pr(id)).filter((x) => x?.state !== 'merged' && x?.state !== 'open');
    if (closed.length) {
      return this.giveUp(phase, this.closedReview(closed.flatMap((x) => (x ? [x.repo_full_name] : []))));
    }
    if (open.length) {
      // the documents changed meanwhile, in a new review: that one counts too
      if (open.some((x) => !waits.includes(x.id))) this.records.wait(phase.id, [...new Set([...waits, ...open.map((x) => x.id)])]);
      return this.finishes.mergeByItself(planId, true);
    }
    // put away halfway: what was merged of them is not what the owner approved
    const half = this.finishes.halfWritten(planId);
    const not = half.length ? this.notWritten(half) : this.changedText(phase.id);
    if (not) return this.giveUp(phase, not);
    try {
      this.beginByItself(phase);
    } catch (e) {
      this.giveUp(phase, (e as Error).message);
    }
  }

  /** Claude can still change the text of a phase that waits: that starts nothing the owner has not read. Null: it is as approved. */
  private changedText(phaseId: number): string | null {
    const parts = this.records.notApproved(phaseId);
    return parts.length ? `Claude changed its ${parts.join(' and ')} after you pressed "Create and start". Read it, then start it.` : null;
  }

  /** A change that the orchestrator of an earlier phase proposed: the owner answers it before the phase starts. Null: none waits. */
  private unanswered(phase: PlanPhase): string | null {
    return this.records.get(phase.plan_id).changes.some((c) => c.phase_id === phase.id) ? `Answer Claude's change to phase ${phase.position} first.` : null;
  }

  private notWritten = (repos: string[]) => `The documents in ${repos.join(' and ')} are not written to the end.`;

  private closedReview = (repos: string[]) => `The review of the documents in ${repos.join(' and ') || 'a repo'} was closed without a merge.`;

  /** It does not start by itself: the plan says why, and one push does. */
  private giveUp(phase: PlanPhase, why: string) {
    const plan = this.records.get(phase.plan_id);
    // Continue still uses a goal that is for the phase as it is
    const typed = this.records.startInput(phase.id)?.goal === null && this.finishes.dropGoal(phase);
    this.records.gaveUp(phase.id, `Phase ${phase.position} did not start by itself. ${why}${typed ? ' The goal you typed is not used any more: it is in the planning chat.' : ''}`);
    this.tell(plan, phase, 'planPhases.notStarted', `${line(plan.title)}: phase ${phase.position} did not start`, why);
  }

  /** Writing the documents again stopped: whoever closed the page hears of it. `phaseId`: the phase that was to start after it. */
  documentsStopped(planId: number, phaseId: number | null, why: string) {
    const phase = phaseId === null ? null : this.records.phase(phaseId);
    // one that was dropped meanwhile was not to start any more
    if (phase?.status === 'ready') return this.giveUp(phase, why);
    const plan = this.records.get(planId);
    void this.notifier.send({ title: `${line(plan.title)}: the documents are not written`, body: why, url: `/plans/${planId}`, tag: `plan-documents-${planId}`, session_id: plan.session_id, source: 'planPhases.documents' }, this.store.session(plan.session_id)!.started_by);
  }

  /** A batch whose reviews are all merged is through; one that an agent works in ends its turn first. */
  private closeBatches(planId: number) {
    for (const d of this.records.get(planId).documents) {
      if (d.prs.length && d.prs.every((x) => x.state === 'merged') && this.store.session(d.session_id)!.status === 'idle') this.sessions.finish(d.session_id, 'completed');
    }
  }

  // ---------- the next phase ----------

  private tell(plan: Plan, phase: PlanPhase, source: string, title: string, body: string) {
    void this.notifier.send({ title, body, url: `/plans/${plan.id}`, tag: `phase-${phase.id}`, session_id: plan.session_id, source }, this.store.session(plan.session_id)!.started_by);
  }

  private card(kind: InboxPhase['kind'], plan: Plan, p: PlanPhase): InboxPhase {
    return { kind, plan_id: plan.id, phase_id: p.id, plan_title: plan.title, position: p.position, title: line(p.title), note: kind === 'next' ? p.start_note : null, changes: plan.changes.length, project_keys: plan.project_keys };
  }

  /** One push for a phase that became ready after another one ended. Kept as told before it is sent. */
  private announce(planId: number) {
    for (const id of this.records.news(planId)) {
      const phase = this.records.phase(id);
      const plan = this.records.get(planId);
      this.tell(plan, phase, 'planPhases.ready', `${line(plan.title)}: next phase`, inboxPhaseText(this.card('next', plan, phase)));
    }
  }

  /**
   * The phases in Needs you, of the plans whose session `mine` says yes to: the next one that can start, and
   * one that ended with something left. While its orchestration is open, that one's own card is there.
   */
  inbox(mine: (s: Session | undefined) => boolean): InboxPhase[] {
    return this.db.all<{ plan_id: number }>("SELECT DISTINCT plan_id FROM plan_phases WHERE (status = 'ready' AND next_up IN ('new', 'shown')) OR status = 'running' ORDER BY plan_id").flatMap((r) => {
      const plan = this.records.get(r.plan_id);
      if (!mine(this.store.session(plan.session_id))) return [];
      return plan.phases.flatMap((p) => {
        if (p.next_up) return [this.card('next', plan, p)];
        return p.status === 'running' && p.ended?.choose && FINAL_STATUSES.includes(this.store.session(p.orchestration_id!)!.status) ? [this.card('choose', plan, p)] : [];
      });
    });
  }

  // ---------- a plan that is closed ----------

  /** Of each page the newest version stays, and those with a comment or in a document. */
  private prune(planId: number) {
    const { session_id } = this.records.get(planId);
    const commented = new Set(this.store.pageComments(session_id).map((c) => c.version_id));
    const inDocuments = this.finishes.pagesWritten(planId);
    for (const page of this.store.planPages(session_id)) {
      for (const v of page.versions.slice(1)) {
        if (commented.has(v.id) || inDocuments.some((x) => x.name === page.name && x.version === v.version)) continue;
        const { file } = this.store.pageVersion(v.id)!;
        this.store.deletePageVersion(v.id);
        this.attachments.deletePage(session_id, file);
      }
    }
  }
}
