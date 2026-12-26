// Planning sessions (DISP-317): the owner plans a change over several projects in one chat. A
// session of kind 'plan' has no project of its own; it gets a clone of every repo in its projects,
// reads their items, and changes nothing in them.
import type { z } from 'zod';
import type { StartSpec } from '../shared/protocol.ts';
import { WIDTHS, pageKind, pageProblem } from '../shared/pages.ts';
import { phaseNoteText, planPatch, type PageComment, type Plan, type PlanPage, type Project, type Repo, type Session, type planSessionInput } from '../shared/types.ts';
import type { Attachments } from './attachments.ts';
import type { Bus } from './bus.ts';
import type { Orchestrator } from './orchestrator.ts';
import type { PlanFinishes } from './planFinish.ts';
import { checked, type PlanRecords } from './planRecord.ts';
import { orchestratorCheckouts, withFolders } from './repos.ts';
import { SessionError, type Sessions } from './sessions.ts';
import type { Store } from './store.ts';

export type PlanSessionInput = z.infer<typeof planSessionInput>;

const TITLE_MAX = 80;
const PAGE_NAME_MAX = 100;
const NOTE_MAX = 1000;
const REPLY_MAX = 2000;

const reply = (v: unknown) => String(v ?? '').trim().slice(0, REPLY_MAX);
const oneLine = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim();
const text = (v: unknown) => (v === undefined || v === null ? undefined : String(v));
const ITEM_KEY = /^([A-Z][A-Z0-9]*)-\d+$/;

export class Plans {
  private store: Store;
  private sessions: Sessions;
  private records: PlanRecords;
  private bus: Bus;
  private attachments: Attachments;
  /** whose defaults for model and effort a new session starts with */
  private orchestrator: () => Orchestrator;
  /** set by the app: what the agent proposes to make */
  finishes: PlanFinishes | null = null;

  constructor(deps: { store: Store; sessions: Sessions; records: PlanRecords; bus: Bus; attachments: Attachments; orchestrator: () => Orchestrator }) {
    this.store = deps.store;
    this.sessions = deps.sessions;
    this.records = deps.records;
    this.bus = deps.bus;
    this.attachments = deps.attachments;
    this.orchestrator = deps.orchestrator;
  }

  start(input: PlanSessionInput, starter: string): Session {
    const keys = [...new Set(input.project_keys.map((k) => k.trim().toUpperCase()))];
    const projects = keys.map((k) => {
      const p = this.store.projectByKey(k);
      if (!p) throw new SessionError(`Unknown project ${k}`);
      if (p.disabled) throw new SessionError(`Project ${k} is disabled: enable it first, or leave it out.`);
      return p;
    });
    const mine = this.orchestrator().defaults(starter);
    return this.sessions.startPlan({
      title: input.topic.split('\n')[0].trim().slice(0, TITLE_MAX).trim(), prompt: input.topic, projects,
      model: input.model ?? mine.model, effort: input.effort ?? mine.effort,
    }, starter, (s) => {
      this.store.createPlanSession(s.id, projects.map((p) => p.id));
      this.records.create(s.id, s.title);
    });
  }

  /**
   * The checkouts of a session: every repo of its projects, each in its own folder. A local repo is
   * cloned too, whatever its project says: a planning session makes no worktree in the owner's copy.
   */
  repos(s: Session): Repo[] {
    const repos = withFolders(this.store.planProjects(s.id).flatMap((p) => this.store.repos(p.id)))
      // the session's own folder is _plan (PLAN_DIR)
      .map((r) => ((r.dir ?? r.github_name).toLowerCase() === '_plan' ? { ...r, dir: `_plan-${r.id}` } : r))
      .map((r) => (r.kind === 'local' ? { ...r, worktree_from: 'clone' as const } : r));
    return orchestratorCheckouts(this.store, repos, s.worker_id);
  }

  /** What the worker's start spec says of its projects. */
  spec(s: Session): NonNullable<StartSpec['plan']> {
    const repos = this.repos(s);
    return {
      projects: this.store.planProjects(s.id).map((p) => ({
        key: p.key, name: p.name, description: p.description,
        repos: repos.filter((r) => r.project_id === p.id).map((r) => ({ dir: r.dir ?? r.github_name, setup_command: r.setup_command })),
      })),
    };
  }

  // ---------- its pages ----------

  /** Tell open screens to read the pages and comments of this session again. */
  changed(sessionId: number) {
    this.bus.emit({ t: 'pages', session_id: sessionId });
  }

  page(s: Session, name: unknown): PlanPage {
    const wanted = oneLine(name);
    const pages = this.store.planPages(s.id);
    const page = pages.find((p) => p.name === wanted);
    if (!page) throw new Error(`No page "${wanted}". ${pages.length ? `There are: ${pages.map((p) => p.name).join(', ')}.` : 'This session has no pages yet.'}`);
    return page;
  }

  private publish(s: Session, p: Record<string, unknown>) {
    const name = oneLine(p.name);
    if (!name) throw new Error('Give the page a name.');
    if (name.length > PAGE_NAME_MAX) throw new Error(`A page name has at most ${PAGE_NAME_MAX} characters.`);
    const data = Buffer.from(String(p.data ?? ''), 'base64');
    const problem = pageProblem(data);
    if (problem) throw new Error(problem);
    const kind = pageKind(data)!;
    const old = this.store.planPages(s.id).find((x) => x.name === name);
    if (old && old.kind !== kind) throw new Error(`"${name}" is an ${old.kind === 'html' ? 'HTML page. Publish the image' : 'image. Publish the HTML page'} under another name.`);
    // first all of them, so that nothing is published with half its answers
    const handled = (Array.isArray(p.handled) ? (p.handled as { comment_id?: unknown; reply?: unknown }[]) : []).map((h) => ({ id: this.sentComment(s, h.comment_id).id, reply: reply(h.reply) }));
    const file = this.attachments.savePage(s.id, data);
    const made = this.store.addPageVersion(s.id, name, kind, { note: oneLine(p.note).slice(0, NOTE_MAX), file, size: data.length });
    for (const h of handled) this.store.answerPageComment(h.id, { state: 'handled', reply: h.reply, version_id: made.id });
    this.changed(s.id);
    return { page: name, ...made };
  }

  private async content(s: Session, p: Record<string, unknown>) {
    const page = this.page(s, p.name);
    const version = p.version === undefined ? page.versions[0] : page.versions.find((v) => v.version === Number(p.version));
    if (!version) throw new Error(`"${page.name}" has no version ${String(p.version)}. The newest is ${page.versions[0].version}.`);
    const { file } = this.store.pageVersion(version.id)!;
    const stored = await this.attachments.readPage(s.id, file);
    if (!stored) throw new Error(`The file of "${page.name}" version ${version.version} is gone.`);
    return { page: page.name, version: version.version, ext: file.split('.')[1], data: stored.data.toString('base64') };
  }

  // ---------- the comments on them ----------

  /** A comment that this session's agent may read and answer: one that was sent to it. */
  private sentComment(s: Session, id: unknown): PageComment {
    const c = this.store.pageComments(s.id).find((x) => x.id === Number(id) && x.state !== 'draft');
    if (!c) throw new Error(`No comment ${String(id)} was sent in this session.`);
    return c;
  }

  /** Where a comment is, in words: `"Sign in" version 2, screen "login", at phone width, on button "Continue"`. */
  private place(c: PageComment): string {
    const v = this.store.pageVersion(c.version_id)!;
    const { pin } = c;
    const width = Object.entries(WIDTHS).find(([, px]) => px === pin.width)?.[0] ?? `${pin.width} px`;
    const parts = v.kind === 'image'
      ? [`${Math.round(pin.x * 100)}% from the left and ${Math.round(pin.y * 100)}% from the top`]
      : [pin.view && `screen "${pin.view}"`, `at ${width} width`, pin.text && `on ${pin.text}`];
    return [`"${v.page}" version ${v.version}`, ...parts].filter(Boolean).join(', ');
  }

  /**
   * Send every draft, and a general remark, to the agent as one message. They are sent only once the
   * session took the message: when it cannot (it waits for an answer), they stay drafts.
   */
  sendComments(s: Session, remark: string) {
    if (s.kind !== 'plan') throw new SessionError('Only a planning session has pages to comment on.');
    const drafts = this.store.pageComments(s.id).filter((c) => c.state === 'draft');
    if (!drafts.length && !remark) throw new SessionError('Write a comment first.');
    if (s.status === 'waiting_input') throw new SessionError('Answer the open question first.', 409);
    const text = drafts.length
      ? ['Comments on the pages:', ...drafts.map((c, i) => `${i + 1}. (comment ${c.id}) ${this.place(c)}:\n${c.text}`), remark, 'Use page_comments to see them with pictures. Say what you did with each: publish_page (handled) or answer_comment.'].filter(Boolean).join('\n\n')
      : remark;
    this.sessions.send(s.id, text);
    this.store.pageCommentsSent(drafts.map((c) => c.id));
    this.changed(s.id);
  }

  // ---------- its plan ----------

  private plan(s: Session): Plan {
    const plan = this.records.ofSession(s.id);
    if (!plan) throw new Error('This session has no plan.');
    return plan;
  }

  /** The plan in words, for the front of every message to the agent: of a planning session, or of an orchestration that works on a phase. */
  planText(s: Session): string | null {
    const phase = s.kind === 'orchestrator' ? this.records.workedOnBy(s.id) : null;
    const plan = phase ? this.records.get(phase.plan_id) : this.records.ofSession(s.id);
    if (!plan) return null;
    // while a step still has to run, or a new one waits for approval, `finish` is refused or too early
    const o = phase && this.store.orchestration(s.id);
    const finished = o && (phase.handover || o.phase === 'done') && !o.proposal && o.steps.every((x) => ['done', 'failed', 'skipped'].includes(x.state));
    return [
      this.records.text(plan),
      phase && `You work on phase ${phase.position} (id ${phase.id}). The others are not yours to build.`,
      finished && 'You had finished this phase, and it is open again. When there is nothing more to build for it, call `finish` again before you end your turn, with the handover and the look ahead in full: the phase stays open until you do.',
    ].filter(Boolean).join('\n\n');
  }

  /** The agent of `s` starts a turn with the plan in front, as it is now: that is what it knows of the later phases. */
  planGiven(s: Session) {
    const phase = s.kind === 'orchestrator' ? this.records.workedOnBy(s.id) : null;
    if (phase) this.records.gave(phase.id);
  }

  /** note_phase: a thought of the agent of `s` on a phase of its plan; its chat shows it. `by`: the phase it works on. */
  note(s: Session, planId: number, p: Record<string, unknown>, by?: number): string {
    const phase = this.records.phaseOf(planId, p.phase);
    const text = checked(phaseNoteText, p.text);
    const { text: said } = by === undefined ? this.records.note(phase.id, text, 'agent') : this.records.noteFrom(by, phase.id, text);
    this.say(s, [`Noted on phase ${phase.position}: ${said}`]);
    return `Noted on phase ${phase.position} "${phase.title}".`;
  }

  /** A repo of this plan, by its folder or its name. */
  repo(s: Session, name: unknown): Repo {
    const wanted = oneLine(name).replace(/^\.\//, '');
    const repos = this.repos(s);
    const repo = repos.find((r) => (r.dir ?? r.github_name) === wanted) ?? repos.find((r) => r.github_name === wanted || `${r.github_owner}/${r.github_name}` === wanted);
    if (!repo) throw new Error(`No repo "${wanted}" in this plan. There are: ${repos.map((r) => r.dir ?? r.github_name).join(', ')}.`);
    return repo;
  }

  private say(s: Session, lines: string[]) {
    for (const line of lines) this.sessions.systemNote(s.id, line);
    return lines.length ? lines.join('\n') : 'Nothing changed.';
  }

  private setInfo(s: Session, p: Record<string, unknown>) {
    const plan = this.plan(s);
    const patch = checked(planPatch, { title: text(p.title), summary_md: text(p.summary), main_repo_id: p.main_repo === undefined ? undefined : this.repo(s, p.main_repo).id });
    const now = this.records.edit(plan.id, patch, 'agent');
    return this.say(s, [
      ...(now.title !== plan.title ? [`The plan is now called: ${now.title}`] : []),
      ...(now.summary_md !== plan.summary_md ? ["Changed the plan's summary."] : []),
      ...(now.main_repo_id !== plan.main_repo_id ? [`Main repo: ${this.store.repo(now.main_repo_id!)!.github_name}`] : []),
    ]);
  }

  private setPhases(s: Session, p: Record<string, unknown>) {
    const list = (Array.isArray(p.phases) ? (p.phases as Record<string, unknown>[]) : []).map((x) => ({
      ...(x.id === undefined || x.id === null ? {} : { id: Number(x.id) }), title: text(x.title), goal: text(x.goal), outline_md: text(x.outline), done_when: text(x.done_when),
    }));
    const plan = this.plan(s);
    const said = this.say(s, this.records.setPhases(plan.id, list, 'agent'));
    return `${said}\n\n${this.records.text(this.records.get(plan.id))}`;
  }

  /** The owner's answer to the agent's wish to drop a phase; the chat shows it. */
  answerRemoval(removalId: number, accept: boolean): number {
    const { p, lapsed } = this.records.answerRemoval(removalId, accept);
    this.sessions.systemNote(this.records.get(p.plan_id).session_id, accept ? `Dropped phase ${p.position}: ${p.title}${lapsed ? `. Claude's change to phase ${lapsed.position} was not answered, and is gone: the phase says more now.` : ''}` : `You kept phase ${p.position}: ${p.title}`);
    return p.plan_id;
  }

  /** The owner's answer to a change that a phase's orchestrator proposed; the planning chat shows it. */
  answerChange(changeId: number, accept: boolean, version: number): number {
    const p = this.records.answerChange(changeId, accept, version);
    this.sessions.systemNote(this.records.get(p.plan_id).session_id, accept ? `Changed phase ${p.position}: ${p.title}` : `You kept phase ${p.position} as it was`);
    return p.plan_id;
  }

  // ---------- the session's tools ----------

  inScope(projects: Project[], key: unknown): Project {
    const k = String(key ?? '').trim().toUpperCase();
    const p = projects.find((x) => x.key === k);
    if (!p) throw new Error(`Project ${k || '(none)'} is not in this planning session (${projects.map((x) => x.key).join(', ')}).`);
    return p;
  }

  async rpc(s: Session, method: string, p: Record<string, unknown>): Promise<unknown> {
    const projects = this.store.planProjects(s.id);
    switch (method) {
      case 'list_projects':
        return projects.map((pr) => ({
          key: pr.key, name: pr.name, description: pr.description, disabled: pr.disabled,
          repos: this.store.repos(pr.id).map((r) => r.github_name),
          importance_scale: pr.importance_scale, effort_scale: pr.effort_scale,
        }));
      case 'list_items':
        return this.sessions.listItems(this.inScope(projects, p.project_key), p);
      case 'get_item': {
        const m = String(p.key ?? '').trim().toUpperCase().match(ITEM_KEY);
        if (!m) throw new Error(`Give the item key with its project, e.g. ${projects[0]?.key ?? 'AA'}-12.`);
        return this.sessions.itemRpc(s, method, p, this.inScope(projects, m[1]));
      }
      case 'get_image': {
        const img = this.store.itemImage(Number(p.id));
        const project = img && projects.find((x) => x.id === this.store.item(img.item_id)?.project_id);
        if (!project) throw new Error(`No image ${String(p.id)} in the projects of this planning session`);
        return this.sessions.itemRpc(s, method, p, project);
      }
      case 'publish_page': return this.publish(s, p);
      case 'page_content': return this.content(s, p);
      case 'page_comments':
        return this.store.pageComments(s.id).filter((c) => (p.all ? c.state !== 'draft' : c.state === 'sent')).map((c) => {
          const v = this.store.pageVersion(c.version_id)!;
          return { comment_id: c.id, page: v.page, version: v.version, kind: v.kind, where: this.place(c), pin: c.pin, text: c.text, state: c.state, reply: c.reply };
        });
      case 'answer_comment': {
        const c = this.sentComment(s, p.comment_id);
        this.store.answerPageComment(c.id, { state: p.done === false ? 'declined' : 'handled', reply: reply(p.note), version_id: null });
        this.changed(s.id);
        return { ok: true };
      }
      case 'set_plan_info': return this.setInfo(s, p);
      case 'set_phases': return this.setPhases(s, p);
      case 'note_phase': return this.note(s, this.plan(s).id, p);
      case 'close_note': {
        const at = this.records.notePlace(Number(p.note_id));
        if (at?.plan_id !== this.plan(s).id) throw new Error(`No note ${String(p.note_id)} in this plan.`);
        this.records.noteDone(Number(p.note_id), true, 'agent');
        const phase = this.records.phase(at.phase_id);
        return this.say(s, [`Closed a note on phase ${phase.position}: ${phase.notes.find((n) => n.id === Number(p.note_id))!.text}`]);
      }
      case 'propose_phase_removal': {
        const plan = this.plan(s);
        const phase = this.records.phaseOf(plan.id, p.phase);
        const into = p.into === undefined || p.into === null ? null : this.records.phaseOf(plan.id, p.into);
        this.records.proposeRemoval(plan.id, phase.id, into?.id ?? null, String(p.reason ?? ''));
        return 'The owner sees a card and decides. The phase stays until then: go on with the plan as it is.';
      }
      case 'propose_finish': return this.finishes!.propose(s, p);
      default:
        throw new Error(`A planning session cannot call ${method}.`);
    }
  }
}
