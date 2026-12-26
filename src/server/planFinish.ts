// Finish a plan (DISP-317): the agent proposes the documents of each repo and the items of the next
// phase; only the owner's button makes them. Making is a list of recorded steps, one after the other,
// so it can stop anywhere and go on: each step looks at what is there before it makes something.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DOCS_COMMIT } from '../shared/protocol.ts';
import { DOC_FILE, docPathProblem, docsFolder, mainDocument, partDocument, withWarning, type DocPart } from '../shared/planDocs.ts';
import { FINAL_STATUSES, ITEM_TYPES, tagList, type DocsEdit, type finishCreateInput, type orchestrationInput, type Plan, type PlanFinish, type PlanFinishStep, type PlanPhase, type Project, type Repo, type Session } from '../shared/types.ts';
import { mayUpdate } from '../shared/planState.ts';
import { effortLevel, importanceLevel } from './assistant.ts';
import type { Attachments } from './attachments.ts';
import type { Bus } from './bus.ts';
import type { GitHub } from './github.ts';
import { STALE_PLAN, checked, type PlanRecords } from './planRecord.ts';
import type { Plans } from './plans.ts';
import { assertWritable } from './projectLock.ts';
import { SessionError, type Sessions } from './sessions.ts';
import type { Store } from './store.ts';
import type { WorkerHub } from './workerHub.ts';
import type { Workers } from './workers.ts';

type Create = Omit<z.infer<typeof finishCreateInput>, 'over'> & { over?: { ref: string; blobs: string[] }[] };
type Doc = PlanFinish['documents'][number];
type PageRef = Doc['pages'][number];

/** The most that one `commit_docs` carries; a larger set goes in several commits. */
const CALL_BYTES = 10 * 1024 * 1024;

const loose = z.union([z.string(), z.number()]).nullish();
const finishInput = z.object({
  documents: z.array(z.object({
    repo: z.string(), folder: z.string().trim().nullish(), body: z.string().trim().min(1, 'Write the document.').max(200_000),
    pages: z.array(z.object({ name: z.string(), version: z.number().int().nullish(), path: z.string().trim().nullish() })).max(100).nullish(),
  })).max(100),
  items: z.array(z.object({
    project_key: z.string(), type: z.enum(ITEM_TYPES), title: z.string().trim().min(1, 'Give the item a title.').max(200), description: z.string().max(100_000).nullish(),
    importance: loose, effort: loose, tags: tagList.nullish(), modules: tagList.nullish(), page: z.string().nullish(),
  })).max(100).nullish(),
});

/** What the agent gets when the owner presses Finish plan. */
export const FINISH_ASK = 'I pressed "Finish plan". If something still has to be decided before the plan can be written down, ask me now. Else check that the title, the summary, the main repo and the phases are right, and call propose_finish: a document for the main repo and for each other repo that changes, and while no phase has started also the items of the first one, in full (after that, the orchestrator of each phase files its own).';

/** Told in a documents batch that Dispatch writes in again. */
export const HALF = 'Dispatch changes these files: nothing of them is merged before they are whole.';

const oneTitle = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'page';
const json = <T>(v: unknown) => JSON.parse(String(v)) as T;

/** Documents were changed by hand since Dispatch wrote them: nothing is written until the owner chose (DISP-328). */
class EditedByHand extends Error {
  readonly edits: DocsEdit[];
  constructor(repo: Repo, folder: string, edits: DocsEdit[]) {
    super(`${edits.map((e) => `${folder}/${e.path}`).join(', ')} in ${repo.github_name} ${edits.length === 1 ? 'was' : 'were'} changed by hand since Dispatch wrote ${edits.length === 1 ? 'it' : 'them'}. Nothing was written. Choose what happens with that change.`);
    this.edits = edits;
  }
}

/** Per path, the git blobs that may be written over. */
type Blobs = Record<string, string[]>;
const plus = (all: Blobs, edits: Pick<DocsEdit, 'path' | 'blob'>[]): Blobs => ({ ...all, ...Object.fromEntries(edits.map((e) => [e.path, [...new Set([...(all[e.path] ?? []), e.blob])]])) });

/** Told in the planning chat when the owner wants a change made by hand in the plan (DISP-328). */
export function takeAsk(repo: string, folder: string, edits: DocsEdit[], closed = false): string {
  // the change can have code blocks of its own
  const fence = '`'.repeat(Math.max(2, ...edits.flatMap((e) => (e.diff.match(/`+/g) ?? []).map((x) => x.length))) + 1);
  return [
    `Somebody changed documents of this plan by hand in ${repo}, after Dispatch wrote them. Take this into the plan, or the next update loses it: ${closed ? 'the plan is closed, so its phases stay as they are. Put it in the summary or the text of the document' : 'change the phases, the summary or the text of the document, whichever it belongs to'}. A changed page: publish it again with the change. Where a change is cut short below, read the file in the repo. Then call propose_finish with the whole set${closed ? ', without items' : ''}, and tell me what you did not take over, and why.`,
    ...edits.map((e) => `${folder}/${e.path}, from what Dispatch wrote to what it is now:\n\n${fence}diff\n${e.diff}\n${fence}`),
  ].join('\n\n');
}

interface Written { repo_id: number; folder: string; paths: string[]; merged: string[]; head: string | null; digest: string | null; pages: PageRef[]; session_id: number | null }

export class PlanFinishes {
  private store: Store;
  private bus: Bus;
  private sessions: Sessions;
  private github: GitHub;
  private hub: WorkerHub;
  private workers: Workers;
  private records: PlanRecords;
  private plans: Plans;
  private attachments: Attachments;
  /** what is being made now, by plan */
  private runs = new Map<number, Promise<void>>();
  /** "Create and start": what the last step does with the phase (app.ts) */
  start: (phase: PlanPhase, made: () => void) => Promise<void> = async (_, made) => made();

  /** writing the documents again stopped; `phaseId`: a phase was to start after it (app.ts) */
  stopped: (planId: number, phaseId: number | null, why: string) => void = () => {};
  /** the plans whose owner said Later after they pressed Create, before that wrote down what it does */
  private putOff = new Set<number>();

  constructor(deps: { store: Store; bus: Bus; sessions: Sessions; github: GitHub; hub: WorkerHub; workers: Workers; records: PlanRecords; plans: Plans; attachments: Attachments }) {
    this.store = deps.store;
    this.bus = deps.bus;
    this.sessions = deps.sessions;
    this.github = deps.github;
    this.hub = deps.hub;
    this.workers = deps.workers;
    this.records = deps.records;
    this.plans = deps.plans;
    this.attachments = deps.attachments;
  }

  private get db() {
    return this.store.db;
  }

  /** Until what is being made for this plan has stopped. */
  async settled(planId: number) {
    await this.runs.get(planId);
  }

  // ---------- asking for a proposal, and getting one ----------

  /** Finish plan: the proposal that is there, else the agent is asked for one. */
  ask(planId: number) {
    const plan = this.records.get(planId);
    if (plan.state === 'closed') throw new SessionError('This plan is closed: every phase is done or dropped.', 409);
    if (plan.proposal && (plan.proposal.running || plan.proposal.plan_version === plan.version)) return;
    this.sessions.send(plan.session_id, FINISH_ASK);
  }

  /** The phase that items are made for now: the one that is ready, or the first outline when none runs. */
  private target(plan: Plan): PlanPhase | null {
    const at = (status: PlanPhase['status']) => plan.phases.find((p) => p.status === status);
    return at('ready') ?? (at('running') ? null : at('outline') ?? null);
  }

  private written(planId: number): Written[] {
    return this.db.all<Record<string, unknown>>('SELECT * FROM plan_doc_repos WHERE plan_id = ? ORDER BY repo_id', planId).map((r) => ({
      repo_id: Number(r.repo_id), folder: String(r.folder), paths: json<string[]>(r.paths), merged: json<string[]>(r.merged), head: r.head as string | null, digest: r.digest as string | null, pages: json<PageRef[]>(r.pages), session_id: r.session_id === null ? null : Number(r.session_id),
    }));
  }

  /** propose_finish. It keeps what differs from what is made already, and replaces an earlier proposal. */
  propose(s: Session, p: unknown): string {
    const plan = this.records.ofSession(s.id)!;
    if (this.records.making.has(plan.id)) throw new Error('Your last proposal is being made right now: wait until that is done.');
    if (!plan.phases.length) throw new Error('The plan has no phases yet: write them down with set_phases first.');
    // closed, but its owner wants a change made by hand in its documents (DISP-328)
    const closed = plan.state === 'closed';
    if (closed && !this.db.get("SELECT 1 FROM plan_doc_repos WHERE plan_id = ? AND taken != '{}'", plan.id)) throw new Error('The plan is closed: every phase is done or dropped.');
    if (!plan.main_repo_id) throw new Error('Say first which repo the main document goes to: set_plan_info with main_repo.');
    const input = checked(finishInput, p);
    const before = this.written(plan.id);
    const documents = input.documents.map((d) => this.document(s, plan, d, before));
    const twice = documents.find((d, i) => documents.findIndex((x) => x.repo_id === d.repo_id) !== i);
    if (twice) throw new Error(`${twice.repo} is in your documents twice.`);
    if (!documents.some((d) => d.main)) throw new Error(`There is no document for ${this.store.repo(plan.main_repo_id)!.github_name}, the main repo of the plan. Give the whole set, also what did not change.`);

    const phase = this.target(plan);
    const items = (input.items ?? []).map((i) => this.item(s, i));
    const again = items.find((x, i) => items.findIndex((y) => y.project_key === x.project_key && oneTitle(y.item.title) === oneTitle(x.item.title)) !== i);
    if (again) throw new Error(`"${again.item.title}" is in your items twice.`);
    if (closed && items.length) throw new Error('The plan is closed, so there are no new items to make: leave `items` out.');
    if (!phase && items.length) throw new Error(`Phase ${plan.phases.find((x) => x.status === 'running')!.position} runs, so there are no new items to make now. Note them on the phase they are for, and leave \`items\` out.`);
    // later the orchestrator of each phase files its own, with what the phases before it taught
    const under = plan.phases.some((x) => x.status === 'running' || x.status === 'done');
    if (phase && !under && !items.length && !phase.items.length) throw new Error(`Phase ${phase.position} "${phase.title}" would have no items. Give them in full: it is the phase that is built next.`);

    // only what is not there yet
    const made = this.db.all<{ title: string; now: string; project_id: number; phase_id: number }>('SELECT x.title, i.title AS now, i.project_id, x.phase_id FROM plan_phase_items x JOIN plan_phases p ON p.id = x.phase_id JOIN items i ON i.id = x.item_id WHERE p.plan_id = ?', plan.id);
    const isMade = (x: PlanFinish['items'][number]) => made.find((m) => m.project_id === this.store.projectByKey(x.project_key)!.id && [m.title, m.now].some((t) => oneTitle(t) === oneTitle(x.item.title)));
    const proposal = { documents, items: items.filter((x) => !isMade(x)) };
    // the phases can have changed places since: the item stays where it is, and the agent hears of it
    const elsewhere = items.flatMap((x) => {
      const m = isMade(x);
      return m && m.phase_id !== phase?.id ? [`"${x.item.title}" is made already, for phase ${plan.phases.find((p) => p.id === m.phase_id)!.position}, and stays there.`] : [];
    });
    if (elsewhere.length) elsewhere.push('Give work that is not the same its own title, and propose again.');
    const texts = this.texts(plan, documents);
    const docs = documents.filter((d) => {
      const w = before.find((x) => x.repo_id === d.repo_id);
      return !w?.digest || w.digest !== this.digest(d, texts.get(d.repo_id)!) || this.closed(w);
    });
    if (!docs.length && !proposal.items.length && plan.state !== 'draft') throw new Error(['Nothing in this differs from what is made already. Tell the owner that everything is there.', ...elsewhere].join(' '));

    this.db.tx(() => {
      this.db.run("UPDATE plan_finishes SET state = 'dropped' WHERE plan_id = ? AND state = 'open'", plan.id);
      // all documents are kept: they name each other. The steps say which of them are written
      const id = this.db.run('INSERT INTO plan_finishes (plan_id, plan_version, phase_id, documents, items) VALUES (?, ?, ?, ?, ?)', plan.id, plan.version, phase?.id ?? null, JSON.stringify(documents), JSON.stringify(proposal.items)).lastId;
      for (const d of docs) this.addStep(id, `doc:${d.repo_id}`, 'documents', this.docLabel(d));
      proposal.items.forEach((x, i) => this.addStep(id, `item:${i}`, 'item', `${x.project_key}: ${x.item.title}`));
    });
    this.records.changed(plan.id);
    const n = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;
    this.sessions.systemNote(s.id, `Proposed to finish the plan: ${n(docs.length, 'document')}, ${n(proposal.items.length, 'item')}`);
    return `The owner sees a summary (${n(docs.length, 'document')}, ${n(proposal.items.length, 'item')}${documents.length - docs.length + items.length - proposal.items.length ? '; what is made already is left out' : ''}) and decides. Nothing is made until they press Create. End your turn. When the plan changes after this, propose again.${elsewhere.map((x) => ` ${x}`).join('')}`;
  }

  private docLabel = (d: Doc) => `${d.repo}: ${d.main ? 'main plan' : 'its part'}`;

  private addStep(finishId: number, ref: string, kind: PlanFinishStep['kind'], label: string) {
    this.db.run('INSERT INTO plan_finish_steps (finish_id, ref, kind, label) VALUES (?, ?, ?, ?)', finishId, ref, kind, label);
  }

  /** The review of what was written was closed without a merge: the repo does not have it. */
  private closed(w: Written) {
    const prs = this.store.prs({ session_id: w.session_id ?? 0 }).filter((x) => x.repo_id === w.repo_id);
    return prs.length > 0 && prs.every((x) => x.state === 'closed');
  }

  /** What Dispatch wrote of a repo's documents that is in the repo, when their batch is over: all of it, or only what was merged before. */
  private async landed(w: Written | undefined): Promise<string[]> {
    const s = w?.session_id ? this.store.session(w.session_id) : undefined;
    if (!w || !s) return w?.merged ?? [];
    const prs = this.store.prs({ session_id: s.id }).filter((x) => x.repo_id === w.repo_id);
    // without a review it can be merged by hand; a commit is what tells
    const merged = prs.length ? prs.some((x) => x.state === 'merged') : !!w.head && await this.github.landed(s, this.store.repo(w.repo_id)!, w.head);
    return merged ? w.paths : w.merged;
  }

  private document(s: Session, plan: Plan, d: z.infer<typeof finishInput>['documents'][number], before: Written[]): Doc {
    const repo = this.plans.repo(s, d.repo);
    const was = before.find((x) => x.repo_id === repo.id);
    const taken = (folder: string) => !!this.db.get('SELECT 1 FROM plan_doc_repos WHERE repo_id = ? AND folder = ? AND plan_id != ?', repo.id, folder, plan.id);
    let folder = d.folder ? d.folder.replace(/\/$/, '') : was?.folder;
    if (!folder) {
      const first = docsFolder(new Date().toISOString(), plan.title);
      folder = first;
      for (let n = 2; taken(folder); n++) folder = `${first}-${n}`;
    }
    const problem = docPathProblem(folder);
    if (problem) throw new Error(problem);
    if (was?.paths.length && was.folder !== folder) throw new Error(`The documents of ${repo.github_name} are in ${was.folder}: they stay there. Leave \`folder\` out.`);
    if (taken(folder)) throw new Error(`${folder} in ${repo.github_name} holds the documents of another plan: choose another folder.`);
    const pages = (d.pages ?? []).map((p): PageRef => {
      const page = this.plans.page(s, p.name);
      const version = p.version == null ? page.versions[0] : page.versions.find((v) => v.version === p.version);
      if (!version) throw new Error(`"${page.name}" has no version ${p.version}. The newest is ${page.versions[0].version}.`);
      const ext = this.store.pageVersion(version.id)!.file.split('.').at(-1)!;
      const path = p.path || `pages/${slug(page.name)}.${ext}`;
      const bad = docPathProblem(path);
      if (bad) throw new Error(bad);
      if (!path.toLowerCase().endsWith(`.${ext}`)) throw new Error(`The path of "${page.name}" must end in .${ext}: ${path}`);
      return { name: page.name, version: version.version, path };
    });
    for (const key of ['name', 'path'] as const) {
      const twice = pages.find((x, i) => pages.findIndex((y) => y[key].toLowerCase() === x[key].toLowerCase()) !== i);
      if (twice) throw new Error(`${twice[key]} is in the pages of ${repo.github_name} twice.`);
    }
    return { repo_id: repo.id, repo: `${repo.github_owner}/${repo.github_name}`, main: repo.id === plan.main_repo_id, folder, body_md: d.body, pages };
  }

  private item(s: Session, i: NonNullable<z.infer<typeof finishInput>['items']>[number]): PlanFinish['items'][number] {
    const project = this.plans.inScope(this.store.planProjects(s.id), i.project_key);
    try {
      const page = i.page ? this.plans.page(s, i.page).name : undefined;
      return {
        project_key: project.key, ...(page ? { page } : {}),
        item: { type: i.type, title: i.title, body_md: i.description ?? '', importance: importanceLevel(project, i.importance), effort: effortLevel(project, i.effort), labels: i.tags ?? [], modules: i.modules ?? [] },
      };
    } catch (e) {
      throw new Error(`Item "${i.title}": ${(e as Error).message}`);
    }
  }

  // ---------- the documents ----------

  /** Where a file of a repo is read once it is merged: a link for a repo on GitHub, else in words. */
  private address(repo: Repo, path: string): string {
    const at = this.github.gitHubOf(repo);
    return at ? `${this.github.gitBase}/${at.owner}/${at.repo}/blob/${encodeURI(repo.default_branch)}/${path.split('/').map(encodeURIComponent).join('/')}` : `${repo.github_name}: ${path}`;
  }

  /** The text of each document. The main one has the phases, from the record. */
  private texts(plan: Plan, documents: Doc[]): Map<number, string> {
    const parts = documents.map((d): DocPart => ({ ...d, pages: d.pages.map((p) => ({ name: p.name, title: p.name, path: p.path })) }));
    const main = documents.find((d) => d.main)!;
    const at = this.address(this.store.repo(main.repo_id)!, `${main.folder}/${DOC_FILE}`);
    return new Map(documents.map((d, i) => [d.repo_id, d.main ? mainDocument(plan, parts) : partDocument(plan, this.projectOf(d), parts[i], at)]));
  }

  /** The documents of the last Finish that was made, of the repos that are still in Dispatch; none without the main one. */
  private last(planId: number): Doc[] {
    const r = this.db.get<{ documents: string }>("SELECT documents FROM plan_finishes WHERE plan_id = ? AND state = 'done' ORDER BY id DESC LIMIT 1", planId);
    const documents = r ? json<Doc[]>(r.documents).filter((d) => this.store.repo(d.repo_id)) : [];
    return documents.some((d) => d.main) ? documents : [];
  }

  /** The repos whose documents do not say what the plan says now, or whose review was closed: the next Finish writes them. */
  behind(plan: Plan): string[] {
    const documents = this.last(plan.id);
    if (!documents.length) return [];
    const written = this.written(plan.id);
    const texts = this.texts(plan, documents);
    return documents.filter((d) => written.some((w) => w.repo_id === d.repo_id && (w.digest !== this.digest(d, texts.get(d.repo_id)!) || this.closed(w)))).map((d) => d.repo);
  }

  /**
   * The documents of the last Finish once more, as the plan is now, in the repos that are behind. Dispatch
   * makes them from its record: no agent takes part. With `start`, the phase that is ready starts once they
   * are merged, with what the owner picked for it; a goal they left as it was is made again then.
   */
  async again(planId: number, input: { version: number; start?: z.infer<typeof orchestrationInput> }): Promise<number> {
    const plan = this.records.get(planId);
    if (this.records.making.has(planId)) throw new SessionError('Dispatch is making it already.', 409);
    if (input.version !== plan.version) throw new SessionError(STALE_PLAN, 409);
    if (!mayUpdate(plan)) throw new SessionError("Claude's proposal is not answered yet: create it, or put it away.", 409);
    const behind = this.behind(plan);
    if (!behind.length) throw new SessionError('The documents say what the plan says: there is nothing to update.', 409);
    const phase = this.target(plan);
    const { start } = input;
    if (start) {
      if (start.phase_id !== phase?.id) this.records.mayMove(start.phase_id ?? 0, 'running');
      for (const key of start.project_keys) if (!this.store.projectByKey(key.trim().toUpperCase())) throw new SessionError(`Unknown project ${key}`);
    }
    const documents = this.last(planId);
    const before = phase && this.records.keptStart(phase.id);
    // a goal that the form did not show any more: this start takes its place
    const lost = start && this.records.startInput(phase!.id)?.goal === null ? this.records.typedGoal(phase!.id) : null;
    const goal = this.records.startOf?.(plan)?.goal.trim();
    const id = this.db.tx(() => {
      // its own that stopped, or one that the plan went past: this one writes the same documents
      if (plan.proposal) this.db.run("UPDATE plan_finishes SET state = 'dropped' WHERE id = ?", plan.proposal.id);
      const made = this.db.run('INSERT INTO plan_finishes (plan_id, plan_version, phase_id, documents, items, again) VALUES (?, ?, ?, ?, ?, 1)', planId, plan.version, phase?.id ?? null, JSON.stringify(documents), '[]').lastId;
      for (const d of documents.filter((x) => behind.includes(x.repo))) this.addStep(made, `doc:${d.repo_id}`, 'documents', this.docLabel(d));
      if (start) this.records.keepStart(phase!.id, { ...start, goal: start.goal === goal ? null : start.goal });
      return made;
    });
    try {
      await this.create(id, { version: plan.version, leave_out: [], start: !!start });
      if (plan.proposal && !plan.proposal.again) this.sessions.systemNote(plan.session_id, "Put away Claude's proposal to finish: Dispatch writes the documents from the plan as it is now. What was made of it stays, and what was not made yet is not made.");
      if (lost && lost !== start!.goal) this.sayDropped(plan, phase!.position, lost);
      return planId;
    } catch (e) {
      // refused before anything was made: all is as it was
      this.db.tx(() => {
        this.db.run("UPDATE plan_finishes SET state = 'dropped' WHERE id = ?", id);
        if (plan.proposal) this.db.run("UPDATE plan_finishes SET state = 'open' WHERE id = ?", plan.proposal.id);
        if (start) this.records.restoreStart(phase!.id, before);
      });
      this.records.changed(planId);
      throw e;
    }
  }

  /** The repos (owner/name) whose last review was closed without a merge. */
  closedDocuments(planId: number): string[] {
    return this.written(planId).filter((w) => this.closed(w)).map((w) => this.store.repo(w.repo_id)!).map((r) => `${r.github_owner}/${r.github_name}`);
  }

  /** The reviews as they are now: the owner can have merged or closed one that Dispatch has not read since. */
  async readReviews(planId: number, projectKey?: string) {
    const at = this.records.get(planId).documents.filter((d) => (!projectKey || d.project_key === projectKey) && (!d.prs.length || d.prs.some((x) => x.state === 'open')));
    for (const d of at) {
      try {
        await this.github.syncSession(this.store.session(d.session_id)!);
      } catch (e) {
        throw new SessionError(`The reviews of the documents in ${d.project_key} could not be read: ${(e as Error).message}`, 502);
      }
    }
  }

  /**
   * The documents merge by themselves only while a phase waits for them. What Dispatch turned on it turns
   * off; an auto-merge that somebody else turned on, or off, stays as it is.
   */
  mergeByItself(planId: number, on: boolean, why = on ? 'A phase starts once this is merged: Dispatch merges it when its checks pass.' : 'No phase waits for this any more: it is merged when you say so.') {
    const half = this.halfWritten(planId);
    const mine = this.db.all<{ session_id: number }>('SELECT session_id FROM plan_documents WHERE plan_id = ? AND merges', planId).map((r) => r.session_id);
    for (const d of this.records.get(planId).documents) {
      const s = this.store.session(d.session_id)!;
      const open = d.prs.filter((x) => x.state === 'open');
      const is = s.options.auto_merge !== 'off';
      if (on === mine.includes(s.id) || (on && (is || !open.length || open.some((x) => half.includes(x.repo))))) continue;
      this.db.run('UPDATE plan_documents SET merges = ? WHERE session_id = ?', Number(on), s.id);
      if (is !== on && (open.length || !FINAL_STATUSES.includes(s.status))) this.sessions.setOptions(s.id, { auto_merge: on ? 'github' : 'off' }, why);
      if (on) void this.github.syncSession(this.store.session(s.id)!).catch((e) => console.warn('reading the reviews of session %s failed: %s', s.id, (e as Error).message));
    }
  }

  /** Where the plan's documents are read, the main one first: those that were merged. */
  addresses(plan: Plan): string[] {
    const main = (w: Written) => Number(w.repo_id === plan.main_repo_id);
    return this.written(plan.id).filter((w) => w.digest && this.store.prs({ session_id: w.session_id ?? 0 }).some((x) => x.repo_id === w.repo_id && x.state === 'merged')).sort((a, b) => main(b) - main(a))
      .map((w) => this.address(this.store.repo(w.repo_id)!, `${w.folder}/${DOC_FILE}`));
  }

  /** The repos (owner/name) whose documents were not written to the end the last time. */
  halfWritten(planId: number): string[] {
    return this.written(planId).filter((w) => !w.digest).map((w) => this.store.repo(w.repo_id)!).map((r) => `${r.github_owner}/${r.github_name}`);
  }

  /** The pages, by name and version, that are in the plan's documents, or in a proposal that is still open. */
  pagesWritten(planId: number): { name: string; version: number }[] {
    return [...this.written(planId).flatMap((w) => w.pages), ...(this.records.get(planId).proposal?.documents ?? []).flatMap((d) => d.pages)];
  }

  private projectOf(d: Doc): Project {
    return this.store.project(this.store.repo(d.repo_id)!.project_id)!;
  }

  private digest(d: Doc, text: string) {
    return createHash('sha256').update(JSON.stringify([d.folder, text, d.pages.map((p) => [p.name, p.version, p.path])])).digest('hex');
  }

  /** The documents batch this repo's documents go to: the one with its review still open, or one it is not in yet. Null: a new one. */
  private batch(plan: Plan, d: Doc): Session | null {
    const project = this.projectOf(d);
    const rows = this.db.all<{ session_id: number }>('SELECT session_id FROM plan_documents WHERE plan_id = ? AND project_id = ? ORDER BY session_id DESC', plan.id, project.id)
      .map((r) => ({ s: this.store.session(r.session_id)!, prs: this.store.prs({ session_id: r.session_id }).filter((x) => x.repo_id === d.repo_id) }));
    return rows.find((r) => r.prs.some((x) => x.state === 'open'))?.s ?? (rows[0] && !rows[0].prs.length && !FINAL_STATUSES.includes(rows[0].s.status) ? rows[0].s : null);
  }

  // ---------- making it ----------

  private finish(id: number): { plan: Plan; proposal: PlanFinish } {
    const r = this.db.get<{ plan_id: number }>('SELECT plan_id FROM plan_finishes WHERE id = ?', id);
    if (!r) throw new SessionError('Proposal not found', 404);
    const plan = this.records.get(r.plan_id);
    if (plan.proposal?.id !== id) throw new SessionError('This proposal is made, or was replaced. Read the plan again.', 409);
    return { plan, proposal: plan.proposal };
  }

  /** Create, and Continue after it stopped: check everything, then make what is left. It answers when the making begins. */
  async create(id: number, input: Create): Promise<number> {
    const { id: planId } = this.finish(id).plan;
    if (this.records.making.has(planId)) throw new SessionError('Dispatch is making it already.', 409);
    this.records.making.add(planId);
    this.putOff.delete(planId);
    try {
      const { writes } = this.asked(id, input);
      // a phase may wait for these documents: they do not merge in the middle of this
      this.mergeByItself(planId, false, HALF);
      // which batch a document goes to depends on them, and whether a phase may start
      if (writes || input.start) await this.readReviews(planId);
      if (this.putOff.has(planId)) input = { ...input, start: false };
      const { plan, open, phase } = this.asked(id, input);
      this.db.tx(() => {
        // only what was on their screen: it can have changed again, and stopped again, since
        for (const { ref, blobs } of input.over ?? []) this.mayGo(planId, ref, open.find((x) => x.ref === ref)?.edits?.filter((e) => blobs.includes(e.blob)) ?? [], 'blobs');
        for (const x of open) this.db.run('UPDATE plan_finish_steps SET state = ?, error = NULL, edits = NULL WHERE finish_id = ? AND ref = ?', input.leave_out.includes(x.ref) ? 'left_out' : 'waiting', id, x.ref);
        this.db.run("DELETE FROM plan_finish_steps WHERE finish_id = ? AND kind = 'start' AND state != 'made'", id);
        if (!input.start) return;
        // the screen of Claude's proposal does not show a goal that was typed before
        if (!plan.proposal!.again) this.dropGoal(phase!);
        this.records.approve(phase!.id);
        this.db.run("INSERT INTO plan_finish_steps (finish_id, ref, kind, label) VALUES (?, 'start', 'start', ?) ON CONFLICT DO NOTHING", id, `Start phase ${phase!.position}`);
      });
      this.records.changed(planId);
      const run = this.run(plan, id, phase?.id).catch((e) => {
        console.error('finishing plan %s failed', planId, e);
        // outside a step: the first one that was not made says it
        const next = this.db.get<{ ref: string }>("SELECT ref FROM plan_finish_steps WHERE finish_id = ? AND state = 'waiting' ORDER BY id LIMIT 1", id);
        if (next) this.failed(planId, id, next.ref, e as Error);
      }).finally(() => {
        this.records.making.delete(planId);
        this.runs.delete(planId);
        this.records.changed(planId);
      });
      this.runs.set(planId, run);
      return planId;
    } catch (e) {
      this.records.making.delete(planId);
      // what happened to the plan meanwhile has waited for this
      this.records.changed(planId);
      throw e;
    }
  }

  /** What the owner asks to make, if it can be made as things are now: a refusal makes nothing. */
  private asked(id: number, input: Create) {
    const { plan, proposal } = this.finish(id);
    if (input.version !== plan.version || proposal.plan_version !== plan.version) throw new SessionError(STALE_PLAN, 409);
    const open = proposal.steps.filter((x) => x.state !== 'made' && x.kind !== 'start');
    const strange = input.leave_out.find((ref) => !open.some((x) => x.ref === ref));
    if (strange) throw new SessionError(`${strange} is not something that can be left out.`);
    const steps = open.filter((x) => !input.leave_out.includes(x.ref));
    const phase = this.target(plan);
    if (input.start && !phase) throw new SessionError('There is no phase that can start now.', 409);
    if (!steps.length && !input.start && proposal.steps.every((x) => x.state !== 'made') && proposal.steps.length) throw new SessionError('Everything is left out: there is nothing to make.');
    this.check(plan, proposal, steps, input.start);
    return { plan, open, phase, writes: steps.some((x) => x.kind === 'documents') };
  }

  /** Everything that can be known before the first step: a refusal makes nothing. */
  private check(plan: Plan, proposal: PlanFinish, steps: PlanFinishStep[], start: boolean) {
    const docs = proposal.documents.filter((d) => steps.some((x) => x.ref === `doc:${d.repo_id}`));
    const items = proposal.items.filter((_, i) => steps.some((x) => x.ref === `item:${i}`));
    // the text of each document names the others, so also one that is made or left out must be there
    for (const x of proposal.documents) if (!this.store.repo(x.repo_id)) throw new SessionError(`${x.repo} is not in Dispatch any more. Ask Claude to propose again.`, 409);
    // the orchestration of a phase is for all projects of the plan
    const projects = [...new Map([...docs.map((d) => this.projectOf(d)), ...[...items.map((i) => i.project_key), ...(start ? plan.project_keys : [])].map((k) => this.store.projectByKey(k)!)].map((p) => [p.id, p])).values()];
    for (const p of projects) assertWritable(this.store, p);
    if (!docs.length) return;
    const s = this.store.session(plan.session_id)!;
    const name = this.workers.get(s.worker_id ?? -1)?.name ?? 'the worker';
    const facts = this.hub.isConnected(s.worker_id ?? -1) ? this.hub.facts(s.worker_id) : null;
    if (!facts) throw new SessionError(`Worker ${name} is not connected. Start it, then try again.`, 503);
    // one that does not know of changes by hand would write over them (DISP-328)
    if (!facts.caps?.includes('docs') || !facts.caps.includes('docs_edits')) throw new SessionError(`Worker ${name} is too old to write documents. Update the worker, then try again.`, 409);
    for (const d of docs) {
      const project = this.projectOf(d);
      this.sessions.documentsWorker(project, s.worker_id!, s.started_by);
      try {
        this.github.assertWrites(s.started_by, this.store.repo(d.repo_id)!);
      } catch (e) {
        throw e instanceof SessionError ? e : new SessionError(`${d.repo}: ${(e as Error).message}`, 409);
      }
      const batch = this.batch(plan, d);
      if (batch && !['idle', ...FINAL_STATUSES].includes(batch.status)) throw new SessionError(`An agent works on the documents of ${d.repo} (#${batch.id}). Wait until it is done, or stop it.`, 409);
    }
  }

  private async run(plan: Plan, id: number, phaseId?: number) {
    const now = () => this.records.get(plan.id).proposal!.steps;
    // the plan as it was when the owner pressed: all documents say the same
    const { documents, items } = plan.proposal!;
    const texts = this.texts(plan, documents);
    const done = () => this.db.run("UPDATE plan_finishes SET state = 'done' WHERE id = ?", id);
    for (const x of now()) {
      if (x.state !== 'waiting' || x.kind === 'start') continue;
      try {
        if (x.kind === 'documents') await this.makeDocuments(plan, id, documents.find((d) => x.ref === `doc:${d.repo_id}`)!, texts);
        else this.makeItem(plan, id, Number(x.ref.split(':')[1]), items);
      } catch (e) {
        return this.failed(plan.id, id, x.ref, e as Error);
      }
      this.records.changed(plan.id);
    }
    // the first full Create opens the plan, with its first phase ready
    this.records.finished(plan.id);
    if (now().some((x) => x.kind === 'start' && x.state === 'waiting')) {
      try {
        // kept with the start itself: what is started is never started again
        await this.start(this.records.phase(phaseId!), () => {
          this.step(id, 'start', { state: 'made' });
          done();
        });
      } catch (e) {
        return this.failed(plan.id, id, 'start', e as Error);
      }
    } else done();
    const steps = this.db.all<{ kind: string }>("SELECT kind FROM plan_finish_steps WHERE finish_id = ? AND state = 'made'", id);
    const n = (kind: string, one: string) => {
      const c = steps.filter((x) => x.kind === kind).length;
      return `${c} ${one}${c === 1 ? '' : 's'}`;
    };
    if (plan.proposal!.again) this.sessions.systemNote(plan.session_id, `Dispatch wrote the plan's documents again: ${steps.filter((x) => x.kind === 'documents').length} to review`);
    else this.sessions.systemNote(plan.session_id, `Finished the plan: ${n('documents', 'document')} to review, ${n('item', 'item')} made`);
  }

  /** A step was not made. When Dispatch began this itself, its owner is told: no agent does. */
  private failed(planId: number, id: number, ref: string, e: Error) {
    this.step(id, ref, { state: 'failed', error: e.message.slice(0, 1000), edits: e instanceof EditedByHand ? e.edits : null });
    const f = this.records.get(planId).proposal;
    const starts = !!f?.steps.some((x) => x.kind === 'start');
    if (f?.again) this.stopped(planId, starts ? f.phase_id : null, starts && ref !== 'start' ? `The documents are not written to the end: ${e.message}` : e.message);
    this.records.changed(planId);
    console.warn('plan %s: %s failed: %s', planId, ref, e.message);
  }

  /** After a server start: what it was writing by itself then has stopped. */
  cutOff(planId: number) {
    const f = this.records.get(planId).proposal;
    const next = f?.steps.find((x) => x.state === 'waiting');
    if (f?.again && next && !f.running && !f.steps.some((x) => x.state === 'failed')) this.failed(planId, f.id, next.ref, new Error('Dispatch was restarted while it worked on this.'));
  }

  // ---------- the start that comes after it ----------

  /** Whether a phase still starts after what is being made now. */
  starts(planId: number): boolean {
    return !!this.records.get(planId).proposal?.steps.some((x) => x.kind === 'start' && x.state === 'waiting');
  }

  /** Later: the phase does not start after what is being made, or that stopped. The rest of it is made. */
  cancelStart({ id, plan_id }: PlanPhase) {
    const plan = this.records.get(plan_id);
    const f = plan.proposal;
    if (this.target(plan)?.id === id && this.records.making.has(plan_id)) this.putOff.add(plan_id);
    this.db.run("DELETE FROM plan_finish_steps WHERE kind = 'start' AND state != 'made' AND finish_id IN (SELECT id FROM plan_finishes WHERE plan_id = ? AND phase_id = ? AND state = 'open')", plan_id, id);
    // only the start was left of one that stopped: it is through
    if (f?.phase_id === id && !f.running && f.steps.some((x) => x.state === 'made') && f.steps.every((x) => x.kind === 'start' || x.state === 'made' || x.state === 'left_out')) this.db.run("UPDATE plan_finishes SET state = 'done' WHERE id = ?", f.id);
  }

  /** The goal that the owner typed for this phase is not used any more; what else they picked is. The planning chat keeps it. */
  dropGoal({ id, plan_id, position }: PlanPhase): boolean {
    const typed = this.records.typedGoal(id);
    if (!typed) return false;
    this.records.keepStart(id, { ...this.records.startInput(id)!, goal: null });
    this.sayDropped(this.records.get(plan_id), position, typed);
    return true;
  }

  private sayDropped(plan: Plan, position: number, typed: string) {
    this.sessions.systemNote(plan.session_id, `The goal you typed for phase ${position} is not used any more. You had typed:\n\n${typed}`);
  }

  private step(id: number, ref: string, x: { state: PlanFinishStep['state']; error?: string | null; url?: string | null; edits?: DocsEdit[] | null }) {
    this.db.run('UPDATE plan_finish_steps SET state = ?, error = ?, url = ?, edits = ? WHERE finish_id = ? AND ref = ?', x.state, x.error ?? null, x.url ?? null, x.edits ? JSON.stringify(x.edits) : null, id, ref);
  }

  private async makeDocuments(plan: Plan, id: number, d: Doc, texts: Map<number, string>, again = false): Promise<void> {
    const project = this.projectOf(d);
    const repo = this.store.repo(d.repo_id)!;
    const session = this.store.session(plan.session_id)!;
    // what is above it took its time: a review can have ended since
    await this.readReviews(plan.id, project.key);
    const batch = this.batch(plan, d) ?? this.db.tx(() => {
      // auto-merge comes with the start step: a plan that stopped halfway merges nothing
      const made = this.sessions.startDocuments(project, { title: plan.title, worker_id: session.worker_id!, auto_merge: 'off' }, session.started_by!);
      this.db.run('INSERT INTO plan_documents (plan_id, project_id, session_id) VALUES (?, ?, ?)', plan.id, project.id, made.id);
      return made;
    });
    // not in the middle of this, whoever turned it on
    if (batch.options.auto_merge !== 'off') this.sessions.setOptions(batch.id, { auto_merge: 'off' }, HALF);
    this.records.changed(plan.id);

    const files: { path: string; data: Buffer }[] = [{ path: DOC_FILE, data: Buffer.from(withWarning(texts.get(d.repo_id)!)) }];
    for (const p of d.pages) {
      const version = this.plans.page(session, p.name).versions.find((v) => v.version === p.version);
      const stored = version && await this.attachments.readPage(session.id, this.store.pageVersion(version.id)!.file);
      if (!stored) throw new Error(`The file of "${p.name}" version ${p.version} is gone.`);
      files.push({ path: p.path, data: stored.data });
    }
    const calls: (typeof files)[] = [];
    let size = Infinity;
    for (const f of files) {
      size += f.data.length;
      if (size > CALL_BYTES) {
        calls.push([]);
        size = f.data.length;
      }
      calls.at(-1)!.push(f);
    }
    const before = this.written(plan.id).find((x) => x.repo_id === repo.id);
    const paths = files.map((f) => f.path);
    // what Dispatch may write over or take away: only what a call has written that came to its end. What one
    // that was cut off wrote, the worker sees itself: any other file is the owner's. In a new batch it is
    // what was merged of the last one
    const same = before?.session_id === batch.id ? before : null;
    let mine = same ? same.paths : await this.landed(before);
    const merged = same ? same.merged : mine;
    const start = mine;
    let head = '';
    const keep = () => this.db.run('UPDATE plan_doc_repos SET paths = ?, head = ? WHERE plan_id = ? AND repo_id = ?', JSON.stringify(mine), head || null, plan.id, repo.id);
    this.db.run(
      `INSERT INTO plan_doc_repos (plan_id, repo_id, folder, paths, merged, session_id) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (plan_id, repo_id) DO UPDATE SET folder = excluded.folder, digest = NULL, paths = excluded.paths, merged = excluded.merged, session_id = excluded.session_id`,
      plan.id, repo.id, d.folder, JSON.stringify(mine), JSON.stringify(merged), batch.id);
    const row = this.db.get<{ blobs: string; taken: string }>('SELECT blobs, taken FROM plan_doc_repos WHERE plan_id = ? AND repo_id = ?', plan.id, repo.id)!;
    let blobs = json<Blobs>(row.blobs);
    const keepBlobs = (now: Record<string, string>) => {
      blobs = plus(blobs, Object.entries(now).map(([path, blob]) => ({ path, blob })));
      this.db.run('UPDATE plan_doc_repos SET blobs = ? WHERE plan_id = ? AND repo_id = ?', JSON.stringify(blobs), plan.id, repo.id);
    };
    // before it is written: an answer that gets lost must not make Dispatch's own text somebody's change
    keepBlobs(Object.fromEntries(files.map((f) => [f.path, createHash('sha1').update(`blob ${f.data.length}\0`).update(f.data).digest('hex')])));
    // what Claude was asked to take into the plan may go with its own proposal: Dispatch's own text has nothing of it
    const taken = plan.proposal!.again ? {} : json<Blobs>(row.taken);
    let ignored = false;
    for (const [i, call] of calls.entries()) {
      const now = call.map((f) => f.path);
      // the files that no call has go with the first; those of another call are left to it
      const replaces = mine.filter((x) => now.includes(x) || (i === 0 && !paths.includes(x)));
      const answer = await this.github.commitDocs(this.store.session(batch.id)!, repo, {
        folder: d.folder, files: call.map((f) => ({ path: f.path, data: f.data.toString('base64') })), replaces, fixed: mine.length > 0,
        wrote: Object.fromEntries([...new Set([...mine, ...now])].map((x) => [x, [...(blobs[x] ?? []), ...(taken[x] ?? [])]])), wrote_at: before?.head ?? null,
        message: `${DOCS_COMMIT}${plan.title}${calls.length > 1 ? ` (${i + 1} of ${calls.length})` : ''}`,
      });
      if (answer.edited?.length) throw new EditedByHand(repo, d.folder, answer.edited);
      ignored ||= !!answer.ignored;
      keepBlobs(answer.blobs ?? {});
      mine = [...new Set([...mine.filter((x) => !replaces.includes(x)), ...now])];
      head = answer.head;
      keep();
    }
    const pr = await this.github.review(this.store.session(batch.id)!, repo, head);
    if (pr === 'over') {
      // the review ended while this was written, without it: it goes in a new one
      if (again) throw new Error(`The review of the documents in ${d.repo} was ended while they were written. Try again.`);
      mine = start;
      keep();
      return this.makeDocuments(plan, id, d, texts, true);
    }
    this.db.tx(() => {
      // nothing to review: the default branch has them already
      if (!pr) this.db.run('UPDATE plan_doc_repos SET merged = paths WHERE plan_id = ? AND repo_id = ?', plan.id, repo.id);
      this.db.run("UPDATE plan_doc_repos SET digest = ?, pages = ?, ignored = ?, taken = '{}' WHERE plan_id = ? AND repo_id = ?", this.digest(d, texts.get(d.repo_id)!), JSON.stringify(d.pages), Number(ignored), plan.id, repo.id);
      this.step(id, `doc:${repo.id}`, { state: 'made', url: pr && `/pr/${pr.id}` });
    });
  }

  private makeItem(plan: Plan, id: number, index: number, items: PlanFinish['items']) {
    const { project_key, item, page } = items[index];
    const project = this.store.projectByKey(project_key)!;
    const phase = this.records.phase(plan.proposal!.phase_id!);
    if (phase.status !== 'outline' && phase.status !== 'ready') throw new Error(`Phase ${phase.position} is ${phase.status} now: its items cannot be made any more.`);
    const made = this.db.tx(() => {
      const it = this.store.createItem(project.id, { ...item, body_md: [item.body_md.trim(), this.origin(plan, phase, project, page)].filter(Boolean).join('\n\n'), status: 'backlog', source_id: null });
      this.db.run('INSERT INTO plan_phase_items (phase_id, item_id, title) VALUES (?, ?, ?)', phase.id, it.id, item.title);
      this.step(id, `item:${index}`, { state: 'made', url: `/items/${it.id}` });
      return it;
    });
    this.bus.emit({ t: 'item', item: made });
  }

  /** The lines under an item that say where it comes from: its phase, its page and its document. */
  private origin(plan: Plan, phase: PlanPhase, project: Project, page?: string): string {
    const written = this.written(plan.id).filter((w) => w.digest).map((w) => ({ ...w, repo: this.store.repo(w.repo_id)! }));
    const mine = [...written.filter((w) => w.repo.project_id === project.id), ...written.filter((w) => w.repo_id === plan.main_repo_id), ...written];
    const text = (s: string) => s.replace(/[\\[\]]/g, '\\$&');
    const link = (name: string, at: string) => (/^(https?:|\/)/.test(at) ? `[${text(name)}](${at})` : `\`${at}\``);
    const shown = page && mine.find((w) => w.pages.some((x) => x.name === page));
    const at = page && (shown
      ? link(page, this.address(shown.repo, `${shown.folder}/${shown.pages.find((x) => x.name === page)!.path}`))
      : link(page, `/s/${plan.session_id}/pages/${this.store.planPages(plan.session_id).find((x) => x.name === page)!.id}`));
    return [
      `Phase ${phase.position} "${phase.title}" of the plan [${text(plan.title)}](/plans/${plan.id}).`,
      ...(at ? [`Page: ${at}`] : []),
      ...(mine[0] ? [`Document: ${link(`${mine[0].folder}/${DOC_FILE}`, this.address(mine[0].repo, `${mine[0].folder}/${DOC_FILE}`))}`] : []),
    ].map((l) => `- ${l}`).join('\n');
  }

  /** The versions of a step's documents that the owner was shown may be written over: always, or only by a proposal of Claude's. */
  private mayGo(planId: number, ref: string, edits: DocsEdit[], as: 'blobs' | 'taken') {
    const repoId = Number(ref.split(':')[1]);
    const now = this.db.get<Record<string, string>>(`SELECT ${as} AS v FROM plan_doc_repos WHERE plan_id = ? AND repo_id = ?`, planId, repoId);
    if (now) this.db.run(`UPDATE plan_doc_repos SET ${as} = ? WHERE plan_id = ? AND repo_id = ?`, JSON.stringify(plus(json<Blobs>(now.v), edits)), planId, repoId);
  }

  /** A change made by hand goes into the plan (DISP-328): Claude gets it in the planning chat, and what stopped on it goes away. */
  take(id: number, input: { version: number; ref: string }): number {
    const { plan, proposal } = this.finish(id);
    if (this.records.making.has(plan.id)) throw new SessionError('Dispatch is making it right now: wait until that is done.', 409);
    if (input.version !== plan.version) throw new SessionError(STALE_PLAN, 409);
    const step = proposal.steps.find((x) => x.ref === input.ref && x.edits);
    if (!step) throw new SessionError('Nothing was changed by hand there.', 409);
    const d = proposal.documents.find((x) => step.ref === `doc:${x.repo_id}`)!;
    // first the message: a chat that takes none leaves all as it is
    this.sessions.send(plan.session_id, takeAsk(d.repo, d.folder, step.edits!, plan.state === 'closed'));
    this.mayGo(plan.id, step.ref, step.edits!, 'taken');
    return this.drop(id);
  }

  /** Keep planning: the proposal goes away. What was made of it stays. */
  drop(id: number): number {
    const { plan } = this.finish(id);
    if (this.records.making.has(plan.id)) throw new SessionError('Dispatch is making it right now: wait until that is done.', 409);
    this.db.run("UPDATE plan_finishes SET state = 'dropped' WHERE id = ?", id);
    this.records.changed(plan.id);
    this.sessions.systemNote(plan.session_id, plan.proposal!.again || plan.state === 'closed' ? 'What stopped halfway was put away. What is made stays.' : 'You keep planning: the proposal to finish was put away.');
    return plan.id;
  }
}
