// Session lifecycle: creating batches and planner chats, queueing, and applying worker events.
import { randomUUID } from 'node:crypto';
import { failureReason } from '../shared/attention.ts';
import type { GithubCred, ServerToWorker, StartSpec, StatusMsg, WorkerToServer } from '../shared/protocol.ts';
import type { ClaudeAccountInfo } from '../shared/accounts.ts';
import {
  CHAT_KINDS,
  crossProjectSummary,
  FINAL_STATUSES,
  ITEM_STATUSES,
  OPEN_ITEM_STATUSES,
  itemPatch,
  proposedItemSchema,
  SEVERITIES,
  type InputAnswer,
  type Item,
  type ItemChanges,
  type PendingInput,
  type PendingInputPayload,
  type Proposal,
  DEFAULT_RUN_OPTIONS,
  orchestratorModel,
  type OrchestratorModel,
  type OrchestrationStep,
  type Project,
  type ProposedItem,
  type PullRequest,
  type RunKind,
  type RunOptions,
  type ReleaseInfo,
  type Repo,
  type ItemStatus,
  type Schedule,
  type Session,
  type SessionStatus,
  type Source,
  type WorkerFacts,
} from '../shared/types.ts';
import { signingProblem } from '../shared/signing.ts';
import { z } from 'zod';
import { CHAT_IMAGE_FILE, MAX_IMAGE_BYTES, chatImageType, sniffImage, withImageMarkers } from '../shared/chatImages.ts';
import { scrub } from '../shared/scrub.ts';
import { searchTerms, snippetOf } from '../shared/search.ts';
import type { Attachments } from './attachments.ts';
import type { Plans } from './plans.ts';
import { withPlan } from '../shared/planText.ts';
import type { Bus } from './bus.ts';
import type { ChildNoticeKind, Notice, Notifier } from './notify.ts';
import { labelReleased } from './releases.ts';
import { runKind } from './scheduler.ts';
import { orchestratorCheckouts, placementProblem } from './repos.ts';
import { assertWritable, disabledMessage } from './projectLock.ts';
import type { Store } from './store.ts';
import type { WorkerEvent, WorkerHub } from './workerHub.ts';
import type { Workers } from './workers.ts';
import type { Users } from './users.ts';
import type { Config } from './config.ts';
import { getChatModel, getModelDefaults, withModelDefaults } from './modelDefaults.ts';
import { isRefusal, needsGithub, removedStarter, type GithubIdentity, type IdentityRefusal } from './identity.ts';

/** Resolves as whom a session started by `startedBy` acts on GitHub (identity.ts; set by app.ts). */
export type IdentityResolver = (startedBy: string | null, project: Project | null, workerId?: number) => GithubIdentity | IdentityRefusal;

/** How a push names the session it is about: its project, or for an orchestrator or a planning session (no project) its title. */
const pushName = (s: Session) => (s.kind === 'orchestrator' || s.kind === 'plan' ? s.title : (s.project_key ?? 'Assistant'));

/** Two cards of the same kind are versions of one another: same title, or items in common. */
function overlaps(a: Proposal, b: Proposal): boolean {
  if (a.type === 'batch' && b.type === 'batch') {
    return a.title.trim().toLowerCase() === b.title.trim().toLowerCase() || a.item_ids.some((id) => b.item_ids.includes(id));
  }
  if (a.type === 'items' && b.type === 'items') {
    const titles = new Set(a.items.map((i) => i.title.trim().toLowerCase()));
    return b.items.some((i) => titles.has(i.title.trim().toLowerCase()));
  }
  return false;
}

/** Sent when a session's Claude conversation is picked up again without a message from the owner. */
/** Sent when the owner signed the session's account in again and pressed Retry (DISP-60). */
const LOGIN_RESUME_NOTE = 'Your Claude account was signed in again, and Dispatch resumed this session. Your last turn stopped on the sign-in error; continue where you stopped.';
const RESUME_NOTE = 'The Dispatch worker restarted and this session was resumed. Any question you asked before was not answered; ask it again if you still need it, otherwise continue.';

export class SessionError extends Error {
  readonly status: number;
  /** more for the answer, e.g. `code` and `connect_url` of a GitHub identity refusal (DISP-63) */
  readonly extra: Record<string, unknown>;

  constructor(message: string, status = 400, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/** A refused GitHub identity as an answer: 403 with its code and the link to connect. `message`: in the caller's words. */
export function refusalError(r: IdentityRefusal, message = r.message) {
  return new SessionError(message, 403, { code: r.code, connect_url: r.connect_url });
}

const slug = (s: string) =>
  s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'work';

export function branchName(projectKey: string, sessionId: number, title: string) {
  return `dispatch/${projectKey.toLowerCase()}-${sessionId}-${slug(title)}`;
}

const documentsPrompt = (title: string) =>
  `This branch holds the documents of the plan "${title.replace(/\s+/g, ' ')}", and nothing else. Dispatch wrote them from the plan that the owner made in a planning session; no agent worked here before you. The plan in Dispatch is the truth and these files are its copy, so do not change what the plan says: Dispatch writes the folder again when the owner finishes the plan again. Do only what the owner asks for below, for example to solve a conflict with the base branch.`;

const proposalSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('batch'),
    project_key: z.string().optional(),
    title: z.string().min(1),
    item_ids: z.array(z.number().int()).default([]),
    new_items: z.array(proposedItemSchema).default([]),
    prompt: z.string().default(''),
    force_plan: z.boolean().default(false),
    worker: z.string().optional(),
    worker_reason: z.string().max(300).optional(),
  }),
  z.object({
    type: z.literal('items'), source_id: z.number().int().nullable().default(null), items: z.array(proposedItemSchema).min(1),
    report: z.object({
      title: z.string(), summary_md: z.string(),
      findings: z.array(z.object({ repo: z.string(), severity: z.enum(SEVERITIES), evidence_md: z.string(), action_md: z.string() })),
    }).optional(),
  }),
  z.object({ type: z.literal('planner'), project_key: z.string(), prompt: z.string().default('') }),
  z.object({ type: z.literal('orchestration'), title: z.string().min(1), goal: z.string().min(1), project_keys: z.array(z.string()).min(1) }),
  z.object({
    type: z.literal('item_update'),
    key: z.string(),
    title: z.string().min(1).max(200).optional(),
    body_md: z.string().optional(),
    item_type: z.enum(['backlog', 'bug']).optional(),
    status: z.enum(ITEM_STATUSES).optional(),
    importance: z.union([z.number(), z.string()]).optional(),
    effort: z.union([z.number(), z.string()]).nullable().optional(),
    tags: z.array(z.string()).optional(),
    modules: z.array(z.string()).optional(),
    comment: z.string().optional(),
    reason: z.string().default(''),
  }),
]);

/** The system note a work session gets for the items the owner unticked on its card (DISP-38). */
const LEFT_OUT = 'Left out by the owner on the proposal card: ';
/** waiting_reason of a session whose chat the server could not save */
const UNSAVED = 'Chat could not be saved';
/** `waiting_reason` of a session that stopped on its usage limit and goes on after the reset (DISP-108); the reset time is in `limit_wait`. */
export const LIMIT_WAIT = 'Waiting for the usage limit to reset';
/** `waiting_reason` of a session whose last message was lost on the way to its worker, and could not go again (DISP-203) */
const LOST_MESSAGE = 'The last message may not have arrived: send it again';
/** A start or send to a worker: a turn (DISP-202, DISP-203). */
type TurnMsg = Extract<ServerToWorker, { t: 'start' | 'send' }>;

type BatchProposal =Extract<z.infer<typeof proposalSchema>, { type: 'batch' }>;
type ItemUpdateProposal = Extract<z.infer<typeof proposalSchema>, { type: 'item_update' }>;

/** What a scheduled run may start: never items on hold, in review or closed (DISP-13). */
const SCHEDULED_START = ['triage', 'backlog', 'todo'];
/** The statuses a scheduled run may give an item: never done, and it cannot take one off hold. */
const SCHEDULED_SET = ['triage', 'backlog', 'todo', 'hold', 'canceled'];
/** The statuses an agent may give an item it releases from its batch (DISP-290). */
const RELEASE_TO: ItemStatus[] = ['backlog', 'todo', 'hold'];
/** The start of a scheduled run's batch prompt (DISP-290): nobody watches it, so a blocker ends it without the owner. */
const SCHEDULED_BATCH = (name: string) => `This batch was started by the scheduled run "${name}": nobody is watching it. If you stop on a blocker before you change the repos (a missing secret, a decision the owner must make, a service that is down), call \`release_from_batch\` for each blocked item with status backlog or hold and the reason, then \`end_session\` as aborted. If you change nothing, the session closes when your turn ends; if you change the repos, it goes to review as usual.`;
/** Starting work for someone with no worker of their own (DISP-63). */
export const NO_WORKER = 'You have no worker yet. Add one in Settings → Workers.';
/** at most this many items from a cross-project search (DISP-55) */
const CROSS_SEARCH_MAX = 20;
/** The agents' `dispatch` tools that change their project: refused while it is disabled (DISP-59). */
const RPC_WRITES = ['attach_image', 'add_comment', 'add_to_batch', 'release_from_batch', 'create_item', 'release_items', 'update_item', 'propose', 'merge_pr', 'report_findings'];
/** A run's report (DISP-295): its findings, each the item the owner may tick. */
const reportInput = z.object({
  title: z.string().min(1).max(200),
  summary_md: z.string().default(''),
  findings: z.array(proposedItemSchema.pick({ type: true, title: true, importance: true, effort: true }).extend({
    repo: z.string(), severity: z.enum(SEVERITIES), evidence_md: z.string(), action_md: z.string(),
  })).min(1).max(100),
});

/** An image file the worker read from the session checkout (DISP-74): checked again here, as for a paste. */
function checkoutImageData(path: string, data: unknown): { data: Buffer } {
  if (!path || typeof data !== 'string') throw new Error('Give the path of an image file in the session checkout.');
  const buf = Buffer.from(data, 'base64');
  if (buf.length > MAX_IMAGE_BYTES) throw new Error(`${path} is too large: the limit is ${MAX_IMAGE_BYTES / (1024 * 1024)} MB. Save a smaller image and attach that.`);
  if (!sniffImage(buf)) throw new Error(`${path} is not an image: only PNG, JPEG, GIF and WebP files can be attached.`);
  return { data: buf };
}

/** With a message from the web app: its id, so a retry is stored once (DISP-83), and the projects tagged with @ (DISP-82). */
/** What a question or approval asks, in one line. */
export function inputReason(p: PendingInputPayload): string {
  return p.kind === 'plan_approval' ? 'Plan ready for approval' : p.kind === 'cross_project' ? crossProjectSummary(p) : p.questions[0]?.question ?? 'Question';
}

export interface SendOpts { client_id?: string; project_keys?: string[] }

export type AssistantRpc = (s: Session, method: string, params: Record<string, unknown>) => Promise<unknown>;

type CostCount = { cost_usd: number; cost_run?: string; cost_run_usd?: number };

/**
 * Add a reported cost to a session's total (DISP-89). Claude reports a running total per process. A resumed
 * session goes on from the old total after a clean exit, and starts at 0 again after a hard kill (measured,
 * SDK 0.3.300). So the server keeps the last total of the reporting process (`run`) and adds what is new:
 * a repeated or late report adds nothing, and a new process that reports less than the one before it
 * started at 0. Not seen: a restart at 0 whose first report is above the old process's last total.
 */
export function countCost(u: Partial<CostCount>, reported: number, run?: string): CostCount {
  const total = u.cost_usd ?? 0;
  // a worker from before `run`: the old count
  if (!run) return { cost_usd: Math.max(total, reported) };
  const last = u.cost_run_usd ?? total;
  if (run === u.cost_run) return { cost_usd: total + Math.max(0, reported - last), cost_run: run, cost_run_usd: Math.max(last, reported) };
  return { cost_usd: total + (reported >= last ? reported - last : reported), cost_run: run, cost_run_usd: reported };
}

export class Sessions {
  private store: Store;
  private bus: Bus;
  private hub: WorkerHub;
  private notifier: Notifier;
  private workers: Workers;
  private users: Users;
  /** Who may use this install (DISP-195): a session whose starter is off a non-empty list does not run. */
  private cfg: Pick<Config, 'authUsers'>;
  /** Where tool-result images are stored (set by app.ts). */
  attachments: Attachments | null = null;
  /** Tools for assistant chats (set by app.ts; see assistant.ts). */
  assistantRpc: AssistantRpc | null = null;
  /** A project's own instructions for agents (set by app.ts; see projectRules.ts). */
  rules: (p: Project) => Promise<string> = async () => '';
  /** `session:project` pairs whose rules a session was shown before filing there (DISP-126) */
  private neighbourRulesShown = new Set<string>();
  /** The orchestrator's tools (set by app.ts). */
  orchestratorRpc: ((s: Session, method: string, p: Record<string, unknown>) => Promise<unknown>) | null = null;
  /** What GitHub reports for a GitHub check's or a run's repos (DISP-258; set by app.ts). */
  githubFindings: ((s: Session, repos: Repo[]) => Promise<unknown>) | null = null;
  /** A run merges a dependency bot's PR (DISP-294; set by app.ts, see GitHub.mergeBotPr). */
  mergeBotPr: ((s: Session, repo: Repo, number: number) => Promise<PullRequest>) | null = null;
  /**
   * What an orchestrator session spans (set by app.ts): the repos of its projects, the project it
   * acts as on GitHub for its own read-only checkouts, and its part of the start spec.
   */
  orchestrationOf: ((s: Session) => { repos: Repo[]; first: Project | undefined; spec: NonNullable<StartSpec['orchestration']> } | null) | null = null;
  /** Planning sessions: their checkouts, their part of the start spec and their tools (set by app.ts; DISP-317). */
  plans: Pick<Plans, 'repos' | 'spec' | 'rpc' | 'planText' | 'planGiven'> | null = null;
  /** As whom sessions act on GitHub (set by app.ts; without it, the env accounts as before users). */
  identity: IdentityResolver | null = null;
  /** Secrets a session's worker messages must not carry: its starter's token, the env accounts' (set by app.ts; DISP-63). */
  secretsOf: ((s: Session) => string[]) | null = null;
  /**
   * Does a repo's default branch require signed commits (set by app.ts; DISP-282)? Undefined until
   * GitHub answered; the session waits for it and dispatch runs again then.
   */
  signingRequired: ((repo: Repo, s: Session) => boolean | undefined) | null = null;
  private toldSigning = new Set<number>();

  constructor(store: Store, bus: Bus, hub: WorkerHub, notifier: Notifier, workers: Workers, users: Users, cfg: Pick<Config, 'authUsers'> = { authUsers: [] }) {
    this.cfg = cfg;
    this.workers = workers;
    this.users = users;
    this.store = store;
    this.bus = bus;
    this.hub = hub;
    this.notifier = notifier;
  }

  // ---------- creation ----------

  /**
   * The Claude account a new session runs on: the requested one (batch override) or the project's
   * default, checked against the project's allowed list and, when the worker has said which accounts
   * it has, against those. null = the legacy default (one unnamed login).
   */
  claudeAccountFor(project: Project | null, requested: string | null | undefined, chat?: 'assistant', workerId?: number): string | null {
    // the target worker's accounts: live, or what it reported when it was last seen
    const known = (workerId === undefined ? this.hub.claudeAccounts()
      : this.hub.isConnected(workerId) ? this.hub.claudeAccounts(workerId)
      : this.workers.get(workerId)?.facts?.claude_accounts ?? []).map((a) => a.name);
    const name = chat === 'assistant'
      ? requested ?? this.store.db.setting('assistant_claude_account') ?? null
      : requested ?? project?.claude_account ?? null;
    const fallback = known.length && !known.includes('default') ? known[0] : null;
    const chosen = name ?? (project?.claude_allowed?.length ? project.claude_allowed[0] : fallback);
    if (!chosen) return null;
    if (known.length && !known.includes(chosen)) {
      const worker = workerId !== undefined ? this.workers.get(workerId)?.name : undefined;
      throw new SessionError(worker ? `Worker ${worker} has no Claude account "${chosen}" (it has: ${known.join(', ')}).` : `Unknown Claude account "${chosen}". The worker has: ${known.join(', ')}.`);
    }
    if (project?.claude_allowed?.length && !project.claude_allowed.includes(chosen)) {
      throw new SessionError(`Project ${project.key} does not allow the Claude account "${chosen}" (allowed: ${project.claude_allowed.join(', ')}).`);
    }
    return chosen === 'default' ? null : chosen;
  }

  /** Whose workers a session started by `user` may use: theirs; no user (the legacy token) is the install owner. */
  private workerOwner(user: string | null): string {
    return user ?? this.users.installOwner;
  }

  /** The worker `id`, if it is live and `user`'s to start work on (DISP-63); else an error. */
  private ownWorker(id: number, user: string | null) {
    const w = this.workers.get(id);
    if (!w || w.revoked_at) throw new SessionError(`Unknown worker ${id}`);
    if (w.owner !== this.workerOwner(user)) throw new SessionError(`Worker ${w.name} is not yours.`);
    return w;
  }

  /**
   * The worker a new session started by `user` runs on. Only that user's own workers count (the
   * install owner's for no user): the requested one, else the project's default if it is theirs,
   * their own default, a connected one, any. A project with local repos runs only on a worker with
   * an ok copy of each (DISP-45): asking for another is an error, and without a request the first
   * such worker in that order is used.
   */
  workerFor(project: Project | null, requested: number | null | undefined, user: string | null): number {
    if (requested) this.ownWorker(requested, user);
    const who = this.workerOwner(user);
    const mine = this.workers.list(who).map((w) => w.id);
    if (!mine.length) throw new SessionError(NO_WORKER);
    const local = project ? this.store.repos(project.id).filter((r) => r.kind === 'local') : [];
    if (local.length) {
      if (requested) {
        const why = placementProblem(this.store, local, requested);
        if (why) throw new SessionError(why);
        return requested;
      }
      const holders = [...new Set(local.flatMap((r) => (r.placements ?? []).map((p) => p.worker_id)))].filter((id) => mine.includes(id));
      const order = [project!.worker_id, this.users.defaultWorker(who), ...holders.filter((id) => this.hub.isConnected(id)), ...holders];
      const pick = order.find((id): id is number => id != null && mine.includes(id) && !placementProblem(this.store, local, id));
      if (pick == null) {
        const reasons = holders.map((id) => placementProblem(this.store, local, id)).filter(Boolean);
        throw new SessionError(`No worker has an ok copy of this project's local repos. ${reasons.join(' ')}`.trim());
      }
      return pick;
    }
    if (requested) return requested;
    const order = [project?.worker_id, this.users.defaultWorker(who), ...mine.filter((id) => this.hub.isConnected(id)), ...mine];
    return order.find((id): id is number => id != null && mine.includes(id))!;
  }

  /**
   * A worker that said which accounts it has must have the session's (the start would fail). A
   * session that acts as its user's own GitHub account needs none of the worker's.
   */
  private checkAccounts(workerId: number, claudeAccount: string | null, project: Project | null, identity?: GithubIdentity | null) {
    const facts = this.hub.facts(workerId) ?? this.workers.get(workerId)?.facts ?? null;
    if (!facts) return;
    const name = this.workers.get(workerId)?.name ?? String(workerId);
    const claude = facts.claude_accounts.map((a) => a.name);
    if (claudeAccount && claude.length && !claude.includes(claudeAccount)) {
      throw new SessionError(`Worker ${name} has no Claude account "${claudeAccount}" (it has: ${claude.join(', ')}).`);
    }
    const gh = identity?.source === 'user' ? null : project?.github_account;
    if (gh && facts.github_accounts.length && !facts.github_accounts.includes(gh)) {
      throw new SessionError(`Worker ${name} has no GitHub account "${gh}" (it has: ${facts.github_accounts.join(', ')}).`);
    }
  }

  /**
   * As whom a session of `project`, started by `startedBy` on `workerId`, acts on GitHub; null when
   * the project needs no GitHub. A refusal comes back as one, and so does a worker too old to act as
   * the user (known only while it is connected: an offline one is checked again at dispatch).
   */
  private identityFor(startedBy: string | null, project: Project | null | undefined, workerId: number | null | undefined): GithubIdentity | IdentityRefusal | null {
    const removed = this.removedStarter(startedBy);
    if (removed) return removed;
    if (!project || !this.identity || !needsGithub(this.store, project)) return null;
    const id = this.identity(startedBy, project, workerId ?? undefined);
    if (isRefusal(id) || id.source !== 'user' || workerId == null) return id;
    const facts = this.hub.facts(workerId);
    if (facts && !facts.caps?.includes('github_cred')) {
      const name = this.workers.get(workerId)?.name ?? String(workerId);
      return { refused: true, code: 'worker_too_old', user: startedBy, message: `Worker ${name} is too old to act as you on GitHub; update it.`, connect_url: '/settings#workers' };
    }
    return id;
  }

  /**
   * A starter taken off AUTH_USERS (DISP-195): their sessions neither start nor resume, with or
   * without GitHub, so a queued or idle one does not run on as them later.
   */
  removedStarter(startedBy: string | null): IdentityRefusal | null {
    return removedStarter(this.cfg.authUsers, startedBy);
  }

  /** Stop a session whose starter was taken off AUTH_USERS (DISP-208), saying why; false while they may use the install. */
  private stopRemoved(s: Session): boolean {
    const removed = this.removedStarter(s.started_by);
    if (!removed) return false;
    this.addEvent(s.id, { kind: 'error', text: removed.message });
    // a planning session fails: its unpublished files stay, as nobody chose to end it (DISP-317)
    this.finish(s.id, s.kind === 'plan' ? 'failed' : 'stopped');
    return true;
  }

  /**
   * Before any row of a new session exists (DISP-63): who acts on GitHub for it. A refusal is a 403
   * with the link to connect; `context` words it for the caller (a schedule names its owner).
   */
  private preflight(startedBy: string | null, project: Project | null | undefined, workerId: number | null | undefined, context?: (r: IdentityRefusal) => string): GithubIdentity | null {
    const id = this.identityFor(startedBy, project, workerId);
    if (isRefusal(id)) throw refusalError(id, context?.(id) ?? id.message);
    return id;
  }

  /** As whom an existing session acts on GitHub now (null: no GitHub needed, or an assistant chat). */
  private identityOf(s: Session) {
    // an orchestrator: as for its first project. Its checkouts each use their own project's GitHub
    // account (Repo.github_account, DISP-167); a user's own credential is used for all of them
    if (s.kind === 'orchestrator') return this.identityFor(s.started_by, this.orchestrationOf?.(s)?.first, s.worker_id);
    // a planning session: also as for its first project; its worker only fetches with it
    if (s.kind === 'plan') return this.identityFor(s.started_by, this.store.planProjects(s.id)[0], s.worker_id);
    if (s.kind === 'assistant' || !s.project_id) return this.removedStarter(s.started_by);
    return this.identityFor(s.started_by, this.store.project(s.project_id), s.worker_id);
  }

  /** The starter's own GitHub credential for a worker command, when the session acts as them (else null: the worker's env accounts). */
  private credOf(s: Session): GithubCred | null {
    const id = this.identityOf(s);
    return id && !isRefusal(id) && id.source === 'user' ? { token: id.token, login: id.login, git_name: id.git_name, git_email: id.git_email } : null;
  }

  /** Remember that a proposal card was acted on, so no device offers it again. */
  assertProposalOpen(ref: { session_id: number; event_id: number } | undefined) {
    if (ref && this.store.events(ref.session_id).some((e) => e.body.kind === 'proposal_done' && e.body.event_id === ref.event_id)) {
      throw new SessionError('This proposal was already used.', 409);
    }
  }

  markProposalDone(ref: { session_id: number; event_id: number } | undefined, note: string) {
    if (!ref || !this.store.session(ref.session_id)) return;
    this.assertProposalOpen(ref);
    this.addEvent(ref.session_id, { kind: 'proposal_done', event_id: ref.event_id, note });
    // the cards it revised (from turns before it) cannot be started any more either
    const accepted = this.store.events(ref.session_id).find((e) => e.id === ref.event_id);
    if (accepted) this.closeOlderProposals(ref.session_id, accepted.seq, 'Not used: a later version was started');
    this.closePlannerAfterProposal(ref.session_id);
  }

  /**
   * In a planning chat, a proposal from a later turn replaces the open ones of the same kind
   * before it (you asked for a change). Open cards from turns before `seq` get a note instead of Start buttons; cards
   * proposed together in one turn stay open (they are meant side by side).
   */
  private closeOlderProposals(sessionId: number, seq: number, note: string) {
    const s = this.store.session(sessionId);
    if (!s || s.kind !== 'planner') return;
    const events = this.store.events(sessionId);
    const newer = events.find((e) => e.seq === seq);
    // only the same kind of card is a revision: a new batch replaces a batch, a new item list an
    // item list; filing an extra item leaves the batch on offer
    if (newer?.body.kind !== 'proposal') return;
    const card = newer.body.proposal;
    const turnStart = Math.max(0, ...events.filter((e) => e.body.kind === 'user' && e.seq < seq).map((e) => e.seq));
    const done = new Set(events.flatMap((e) => (e.body.kind === 'proposal_done' ? [e.body.event_id] : [])));
    for (const e of events) {
      if (e.body.kind !== 'proposal' || e.seq >= seq || done.has(e.id) || e.body.proposal.type !== card.type) continue;
      // from an earlier turn, or a version of the same card (same title or shared items) in this one;
      // cards with nothing in common in one turn are meant side by side
      if (e.seq < turnStart || overlaps(e.body.proposal, card)) this.addEvent(sessionId, { kind: 'proposal_done', event_id: e.id, note });
    }
  }

  /** Sessions that proposed something this turn: the push is sent when the turn ends. */
  private proposalNotice = new Map<number, string>();

  /** Planning chats whose proposal was accepted while Claude was still writing: complete them at turn end. */
  private closeWhenIdle = new Set<number>();

  /** Batches whose agent called end_session this turn (DISP-290): they end at turn end if nothing changed. */
  private endWhenIdle = new Map<number, { outcome: 'done' | 'aborted'; reason: string }>();

  /**
   * A planning chat has done its job once you accept its proposal: mark it complete. If Claude is
   * still writing, wait for the end of the turn. A message to it later reopens it, as usual.
   */
  private closePlannerAfterProposal(sessionId: number) {
    const s = this.store.session(sessionId);
    if (!s || s.kind !== 'planner' || FINAL_STATUSES.includes(s.status)) return;
    // another card is still on offer (e.g. the batch, after filing an extra item): the chat stays open
    const events = this.store.events(sessionId);
    const done = new Set(events.flatMap((e) => (e.body.kind === 'proposal_done' ? [e.body.event_id] : [])));
    if (events.some((e) => e.body.kind === 'proposal' && !done.has(e.id))) return;
    if (s.status === 'running' || s.status === 'queued') this.closeWhenIdle.add(s.id);
    else this.finish(s.id, 'completed');
  }

  /**
   * Done, canceled, or held by a work session that is not finished. `forNewBatch`: the owner starts a
   * batch with it: a session that only waits for its usage limit does not hold it (the new batch takes it over, DISP-108).
   */
  movedOn(item: Item, forNewBatch = false): boolean {
    return item.status === 'done' || item.status === 'canceled'
      || this.store.sessionsForItem(item.id, 'work').some((s) => !FINAL_STATUSES.includes(s.status) && !(forNewBatch && s.limit_wait));
  }

  /**
   * A new batch takes items of a session that waits for its usage limit: that wait is abandoned
   * (DISP-108). The old session is stopped and says it was interrupted; it is not done, and nothing merges it.
   */
  private abandonLimitWaits(next: Session, items: Item[]) {
    const waiting = new Map<number, Session>();
    for (const it of items) {
      for (const s of this.store.sessionsForItem(it.id, 'work')) {
        if (s.id !== next.id && s.limit_wait && !FINAL_STATUSES.includes(s.status)) waiting.set(s.id, s);
      }
    }
    for (const old of waiting.values()) {
      const keys = items.filter((i) => old.item_ids.includes(i.id)).map((i) => i.key).join(', ');
      this.addEvent(old.id, { kind: 'system', text: `Interrupted: this session waited for the usage limit, and session #${next.id} now works on ${keys}. It is stopped, not done: its work was not finished and is not merged.` });
      this.addEvent(next.id, { kind: 'system', text: `Session #${old.id} worked on ${keys} and stopped on the usage limit. It is marked as interrupted; its unfinished work stays on its branch ${old.branch ?? ''}.`.replace(/ \.$/, '.') });
      this.finish(old.id, 'stopped', false, items.map((i) => i.id));
    }
  }

  /** The items on a batch card that the owner did not pick when starting it. */
  private leftOutOfCard(ref: { session_id: number; event_id: number } | undefined, picked: number[]): Item[] {
    if (!ref) return [];
    const card = this.store.events(ref.session_id).find((e) => e.id === ref.event_id);
    if (card?.body.kind !== 'proposal' || card.body.proposal.type !== 'batch') return [];
    return this.store.itemsByIds(card.body.proposal.item_ids.filter((id) => !picked.includes(id)));
  }

  /** `startedBy`: the user who starts it (null: no user, the legacy token); it runs on their worker. */
  startBatch(project: Project, input: { title?: string; item_ids: number[]; new_items: ProposedItem[]; prompt: string; force_plan?: boolean; source_id?: number | null; options?: RunOptions; worker?: string; proposal?: { session_id: number; event_id: number }; schedule_id?: number }, startedBy: string | null): Session {
    assertWritable(this.store, project.id);
    this.assertProposalOpen(input.proposal);
    let requested = input.options?.worker_id ?? null;
    if (!requested && input.worker) {
      const named = this.workers.byName(input.worker);
      if (!named) throw new SessionError(`Unknown worker "${input.worker}".`);
      requested = named.id;
    }
    const workerId = this.workerFor(project, requested, startedBy);
    const identity = this.preflight(startedBy, project, workerId);
    const claudeAccount = this.claudeAccountFor(project, input.options?.claude_account, undefined, workerId);
    this.checkAccounts(workerId, claudeAccount, project, identity);
    let items = this.store.itemsByIds(input.item_ids).filter((i) => i.project_id === project.id);
    // a card can be older than the items on it: never re-open or re-run what moved on since
    const gone = input.proposal ? items.filter((i) => this.movedOn(i, true)) : [];
    if (gone.length) {
      items = items.filter((i) => !gone.includes(i));
      if (!items.length && !input.new_items.length) throw new SessionError(`Nothing left to start: ${gone.map((i) => i.key).join(', ')} ${gone.length === 1 ? 'is' : 'are'} already closed or in progress elsewhere.`, 409);
    }
    // what the owner unticked on the card: its instructions may still name them, so say they are out (DISP-38)
    const leftOut = this.leftOutOfCard(input.proposal, input.item_ids).filter((i) => i.project_id === project.id && !this.movedOn(i));
    const prompt = leftOut.length
      ? `The owner left ${leftOut.map((i) => i.key).join(', ')} out of this batch. Do not work on ${leftOut.length === 1 ? 'it' : 'them'} and do not add ${leftOut.length === 1 ? 'it' : 'them'} to the batch, even where the instructions below mention ${leftOut.length === 1 ? 'it' : 'them'}.\n\n${input.prompt}`.trim()
      : input.prompt;
    // refuse before the card's new items are filed: a retry would file them again (DISP-143)
    if (!items.length && !input.new_items.length && !input.prompt.trim()) throw new SessionError('Pick at least one item or write a prompt.');
    if (!this.store.repos(project.id).length) throw new SessionError('Add a repo to this project first.');
    const created = this.store.createProposedItems(project.id, input.new_items, input.source_id ?? null);
    const all = [...items, ...created];
    const title = input.title?.trim() || (all.length === 1 ? `${all[0].key} ${all[0].title}` : all.length ? `${all.map((i) => i.key).join(', ')}` : input.prompt.slice(0, 80));
    let session = this.store.createSession({
      project_id: project.id,
      kind: 'work',
      title,
      status: 'queued',
      force_plan: input.force_plan ?? project.default_force_plan,
      branch: null,
      initial_prompt: prompt,
      source_id: input.source_id ?? null,
      item_ids: all.map((i) => i.id),
      options: { ...(input.options ?? DEFAULT_RUN_OPTIONS), worker_id: workerId },
      claude_account: claudeAccount,
      worker_id: workerId,
      started_by: startedBy,
      schedule_id: input.schedule_id ?? null,
    });
    session = this.store.updateSession(session.id, { branch: branchName(project.key, session.id, all.length === 1 || !input.title?.trim() ? all[0]?.title ?? title : title) });
    for (const it of all) this.bus.emit({ t: 'item', item: this.store.updateItem(it.id, { status: 'in_progress', marked: false }) });
    if (leftOut.length) this.addEvent(session.id, { kind: 'system', text: `${LEFT_OUT}${leftOut.map((i) => i.key).join(', ')}` });
    this.abandonLimitWaits(session, items);
    const left = (gone.length ? ` (left out ${gone.map((i) => i.key).join(', ')}: closed or in progress elsewhere)` : '')
      + (leftOut.length ? ` (left out ${leftOut.map((i) => i.key).join(', ')})` : '');
    this.markProposalDone(input.proposal, `Started session #${session.id}${left}`);
    this.emitSession(session);
    this.dispatch();
    return this.store.session(session.id)!;
  }

  private checkImages(sessionId: number | null, images: string[]) {
    if (!images.length) return;
    const missing = this.attachments ? this.attachments.canClaim(sessionId, images) : images[0];
    if (missing) throw new SessionError(`Image ${missing} was not found; paste it again.`);
  }

  /**
   * The owner's message in the transcript, with the images pasted into it, and the text for the
   * agent: the same, with a marker per image (its worker fetches them, get_chat_image).
   */
  private userMessage(sessionId: number, text: string, images: string[], opts: SendOpts = {}): string {
    this.checkImages(sessionId, images);
    const tags = this.tagged(opts.project_keys);
    const extra = { ...(opts.client_id ? { client_id: opts.client_id } : {}), ...(tags.keys.length ? { project_keys: tags.keys } : {}) };
    if (!images.length) {
      this.addEvent(sessionId, { kind: 'user', text, ...extra });
      return text + tags.line;
    }
    this.attachments!.claim(sessionId, images);
    this.addEvent(sessionId, { kind: 'user', text, images: images.map((f) => ({ url: `/api/sessions/${sessionId}/attachments/${f}`, media_type: chatImageType(f) })), ...extra });
    return withImageMarkers(text, images) + tags.line;
  }

  /**
   * The projects tagged with @ in a message (DISP-82): the known ones, and the line that tells the
   * agent about them ("Tagged projects: HC (Home cache)"). Unknown keys are left out.
   */
  private tagged(keys: string[] = []): { keys: string[]; line: string } {
    const known = [...new Set(keys)].flatMap((k) => {
      const p = this.store.projectByKey(k);
      return p ? [p] : [];
    });
    return { keys: known.map((p) => p.key), line: known.length ? `\n\nTagged projects: ${known.map((p) => `${p.key} (${p.name})`).join(', ')}` : '' };
  }

  /** A chat (assistant or discuss): continue the open thread, or start one on the first message. */
  private chatSend(open: Session | undefined, create: (prompt: string) => Session, text: string, images: string[], opts: SendOpts = {}): Session {
    if (open) {
      this.send(open.id, text, images, opts);
      return this.store.session(open.id)!;
    }
    this.checkImages(null, images);
    // a new chat starts at once, or waits in the queue for its worker
    const s = create(withImageMarkers(text, images) + this.tagged(opts.project_keys).line);
    this.userMessage(s.id, text, images, opts);
    this.emitSession(s);
    this.dispatch();
    return this.store.session(s.id)!;
  }

  /** The assistant chat: one open thread at a time per user. */
  assistantSend(startedBy: string | null, text: string, images: string[] = [], opts: SendOpts = {}): Session {
    return this.chatSend(this.currentAssistant(startedBy), (prompt) => {
      const workerId = this.workerFor(null, null, startedBy);
      return this.store.createSession({
        project_id: null, kind: 'assistant', title: 'Assistant', status: 'queued', force_plan: false, branch: null,
        initial_prompt: prompt, source_id: null, item_ids: [], claude_account: this.claudeAccountFor(null, null, 'assistant', workerId),
        worker_id: workerId, started_by: startedBy,
      });
    }, text, images, opts);
  }

  /** `user`'s open assistant thread. */
  currentAssistant(user: string | null): Session | undefined {
    return this.store.sessions({ kind: 'assistant', started_by: user, limit: 1 }).find((s) => !FINAL_STATUSES.includes(s.status));
  }

  /** "Discuss this" on an item: a read-only chat about it, one open thread per item and user. */
  discussSend(itemId: number, startedBy: string | null, text: string, images: string[] = [], opts: SendOpts = {}): Session {
    const item = this.store.item(itemId);
    if (!item) throw new SessionError('Unknown item', 404);
    assertWritable(this.store, item.project_id);
    return this.chatSend(this.currentDiscuss(itemId, startedBy), (prompt) => {
      const project = this.store.project(item.project_id)!;
      const workerId = this.workerFor(project, null, startedBy);
      this.preflight(startedBy, project, workerId);
      return this.store.createSession({
        project_id: item.project_id, kind: 'discuss', title: `Discuss ${item.key}`, status: 'queued', force_plan: false, branch: null,
        initial_prompt: prompt, source_id: item.source_id, item_ids: [item.id],
        claude_account: this.claudeAccountFor(project, null, undefined, workerId), worker_id: workerId, started_by: startedBy,
      });
    }, text, images, opts);
  }

  /** `user`'s open discussion of the item. */
  currentDiscuss(itemId: number, user: string | null): Session | undefined {
    return this.store.sessionsForItem(itemId, 'discuss').find((s) => s.started_by === user && !FINAL_STATUSES.includes(s.status));
  }

  startPlanner(project: Project, input: { prompt: string; source_id: number | null; proposal?: { session_id: number; event_id: number } }, startedBy: string | null): Session {
    assertWritable(this.store, project.id);
    this.assertProposalOpen(input.proposal);
    const source = input.source_id ? this.store.source(input.source_id) : null;
    if (input.source_id && (!source || source.project_id !== project.id)) throw new SessionError('Unknown source', 404);
    const title = source ? `Split: ${source.title}` : input.prompt.trim() ? `Plan: ${input.prompt.trim().slice(0, 60)}` : 'Plan next batch';
    const prompt = input.prompt.trim() || (source
      ? 'Read the source document in your instructions and split it into backlog items and bugs. Call propose_items with the result.'
      : 'Look at the open backlog, bugs and the code, and propose the next batch of work. Call propose_batch with your suggestion.');
    const workerId = this.workerFor(project, null, startedBy);
    this.preflight(startedBy, project, workerId);
    const session = this.store.createSession({
      project_id: project.id, kind: 'planner', title, status: 'queued', force_plan: false, branch: null,
      initial_prompt: prompt, source_id: source?.id ?? null, item_ids: [], claude_account: this.claudeAccountFor(project, null, undefined, workerId),
      worker_id: workerId, started_by: startedBy,
    });
    this.markProposalDone(input.proposal, `Started planning chat #${session.id}`);
    this.emitSession(session);
    this.dispatch();
    return this.store.session(session.id)!;
  }

  /**
   * A GitHub check (DISP-258): a planner that reads what GitHub reports for the project's repos,
   * files an item for each finding that matters and proposes fixes. One check per project at a
   * time: starting it while one works gives that one; a finished one (idle) is closed for the new one.
   */
  startGithubCheck(project: Project, startedBy: string | null): Session {
    assertWritable(this.store, project.id);
    const last = this.githubCheck(project.id);
    if (last && !FINAL_STATUSES.includes(last.status)) {
      if (last.status !== 'idle') return last;
      this.finish(last.id, 'completed');
    }
    if (!this.store.repos(project.id).some((r) => !r.local_path)) throw new SessionError('This project has no GitHub repo.');
    const workerId = this.workerFor(project, null, startedBy);
    this.preflight(startedBy, project, workerId);
    const session = this.store.createSession({
      project_id: project.id, kind: 'planner', title: 'GitHub check', status: 'queued', force_plan: false, branch: null,
      initial_prompt: "Check what GitHub reports for this project's repos and deal with it, as your instructions say.",
      source_id: null, item_ids: [], claude_account: this.claudeAccountFor(project, null, undefined, workerId),
      worker_id: workerId, started_by: startedBy, github_check: true,
    });
    this.emitSession(session);
    this.dispatch();
    return this.store.session(session.id)!;
  }

  /** The project's latest GitHub check (DISP-258), open or not. */
  githubCheck(projectId: number): Session | undefined {
    return this.store.sessions({ project_id: projectId, kind: 'planner', limit: null }).filter((s) => s.github_check).sort((a, b) => b.id - a.id)[0];
  }

  /**
   * A schedule's run (DISP-13): a planner that starts the work it picks, with nobody watching. One
   * run of a schedule at a time. It runs as the schedule's owner, on their worker.
   */
  startScheduled(project: Project, schedule: Schedule): Session {
    assertWritable(this.store, project.id);
    const open = this.store.sessions({ project_id: project.id, kind: 'planner' }).find((s) => s.schedule_id === schedule.id && !FINAL_STATUSES.includes(s.status));
    if (open) throw new SessionError(`The last run of "${schedule.name}" (#${open.id}) has not finished yet.`, 409);
    if (!this.store.repos(project.id).length) throw new SessionError('Add a repo to this project first.');
    const workerId = this.scheduledWorker(project, schedule);
    const session = this.store.createSession({
      project_id: project.id, kind: 'planner', title: `Scheduled: ${schedule.name}`, status: 'queued', force_plan: false, branch: null,
      initial_prompt: `It is time for the scheduled run "${schedule.name}". Follow the scope in your instructions: start the work that clearly fits it, or nothing.`,
      source_id: null, item_ids: [], claude_account: this.claudeAccountFor(project, schedule.options.claude_account, undefined, workerId),
      worker_id: workerId, schedule_id: schedule.id, started_by: schedule.owner,
    });
    this.emitSession(session);
    this.dispatch();
    return this.store.session(session.id)!;
  }

  /** The worker a schedule's run starts on, as its owner, who must be able to act on GitHub. */
  private scheduledWorker(project: Project, schedule: Schedule): number {
    const workerId = this.workerFor(project, null, schedule.owner);
    this.preflight(schedule.owner, project, workerId, (r) => (r.code === 'github_not_connected'
      ? `Schedule '${schedule.name}' runs as ${r.user}, who has not connected GitHub.`
      : r.code === 'github_token_unreadable' ? `Schedule '${schedule.name}' runs as ${r.user}, whose GitHub connection cannot be used. Connect again in Settings → Your GitHub.`
      : `Schedule '${schedule.name}': ${r.message}`));
    return workerId;
  }

  /**
   * A run of a run kind (DISP-296): a scheduled planner that carries out the kind's brief on `repos`
   * of `project`, unwatched. One open run per schedule and project.
   */
  startRun(project: Project, schedule: Schedule, kind: RunKind, repos: Repo[]): Session {
    assertWritable(this.store, project.id);
    const open = this.store.sessions({ project_id: project.id, kind: 'planner' }).find((s) => s.schedule_id === schedule.id && !FINAL_STATUSES.includes(s.status));
    if (open) throw new SessionError(`The last run of "${schedule.name}" (#${open.id}) has not finished yet.`, 409);
    const workerId = this.scheduledWorker(project, schedule);
    const session = this.store.createSession({
      project_id: project.id, kind: 'planner', title: `${kind.title}: ${schedule.name}`, status: 'queued', force_plan: false, branch: null,
      initial_prompt: `It is time for the run "${schedule.name}" (${kind.title}, a schedule of ${this.store.project(schedule.project_id)?.key ?? project.key}). Carry out your brief on ${repos.map((r) => `${r.github_owner}/${r.github_name}`).join(', ')}.`,
      source_id: null, item_ids: [], claude_account: this.claudeAccountFor(project, schedule.options.claude_account, undefined, workerId),
      worker_id: workerId, schedule_id: schedule.id, started_by: schedule.owner, run_kind: kind.id, run_repo_ids: repos.map((r) => r.id), auto_handled: true,
    });
    this.emitSession(session);
    this.dispatch();
    return this.store.session(session.id)!;
  }

  /** A run's repos (DISP-296): those of its project it was started on. */
  private runRepoList(s: Session): Repo[] {
    return (s.run_repo_ids ?? []).map((id) => this.store.repo(id)).filter((r): r is Repo => !!r && r.project_id === s.project_id);
  }

  /**
   * An orchestrator session: it belongs to no project (its orchestration names the projects it
   * spans) and runs on the worker of `first`, as the planner of that project would. `init` runs
   * before the session can start, so the orchestration exists when the worker gets its spec.
   */
  startOrchestrator(input: { title: string; prompt: string; first: Project; model?: OrchestratorModel; effort?: RunOptions['effort']; schedule_id?: number }, startedBy: string | null, init: (s: Session) => void): Session {
    const workerId = this.workerFor(input.first, null, startedBy);
    this.preflight(startedBy, input.first, workerId);
    // one transaction: an orchestration that cannot be made leaves no orchestrator session behind
    const session = this.store.db.tx(() => {
      const created = this.store.createSession({
        project_id: null, kind: 'orchestrator', title: input.title, status: 'queued', force_plan: false, branch: null,
        initial_prompt: input.prompt, source_id: null, item_ids: [], claude_account: this.claudeAccountFor(input.first, null, undefined, workerId),
        // its own model and effort; the run options of its batches are kept with the orchestration
        options: { ...DEFAULT_RUN_OPTIONS, model: input.model ?? 'default', effort: input.effort ?? 'default', worker_id: workerId },
        worker_id: workerId, started_by: startedBy, schedule_id: input.schedule_id ?? null,
      });
      init(created);
      return created;
    });
    this.emitSession(session);
    this.dispatch();
    return this.store.session(session.id)!;
  }

  /** Why a worker cannot run planning sessions, from what it says now or said last; null when it can (DISP-317). */
  private planProblem(workerId: number | null): string | null {
    const w = this.workers.get(workerId ?? -1);
    const name = w?.name ?? String(workerId);
    const facts = this.hub.facts(workerId) ?? w?.facts;
    if (!facts) return `Worker ${name} has not connected yet: start it first.`;
    if (!facts.caps?.includes('plan')) return `Worker ${name} is too old for planning sessions: update it.`;
    if (!facts.caps.includes('browser')) return `Worker ${name} has no Chrome or Chromium: install one, or set BROWSER_PATH.`;
    return null;
  }

  /** Whether the worker of a session says that it can do this; not when it is away. */
  workerCan(s: Pick<Session, 'worker_id'>, cap: string): boolean {
    return !!this.hub.facts(s.worker_id)?.caps?.includes(cap);
  }

  private unfit(s: Session): string | null {
    return s.kind === 'plan' ? this.planProblem(s.worker_id) : null;
  }

  /**
   * The worker a new planning session of `user` runs on: the first of theirs, in the order of
   * `workerFor`, that can run one and has an ok copy of every local repo of the projects.
   */
  planWorker(projects: Project[], user: string | null): number {
    const who = this.workerOwner(user);
    const mine = this.workers.list(who).map((w) => w.id);
    if (!mine.length) throw new SessionError(NO_WORKER);
    const repos = projects.flatMap((p) => this.store.repos(p.id));
    const order = [...new Set([...projects.map((p) => p.worker_id), this.users.defaultWorker(who), ...mine.filter((id) => this.hub.isConnected(id)), ...mine])]
      .filter((id): id is number => id != null && mine.includes(id));
    const problems: string[] = [];
    for (const id of order) {
      const why = this.planProblem(id) ?? placementProblem(this.store, repos, id);
      if (!why) return id;
      problems.push(why);
    }
    throw new SessionError(problems.join(' '));
  }

  /**
   * A planning session (DISP-317): like an orchestrator it has no project of its own. `init` stores
   * its projects before it can start, so its spec has them.
   */
  startPlan(input: { title: string; prompt: string; projects: Project[]; model: OrchestratorModel; effort: RunOptions['effort'] }, startedBy: string | null, init: (s: Session) => void): Session {
    const first = input.projects[0];
    const workerId = this.planWorker(input.projects, startedBy);
    this.preflight(startedBy, first, workerId);
    const session = this.store.db.tx(() => {
      const created = this.store.createSession({
        project_id: null, kind: 'plan', title: input.title, status: 'queued', force_plan: false, branch: null,
        initial_prompt: input.prompt, source_id: null, item_ids: [], claude_account: this.claudeAccountFor(first, null, undefined, workerId),
        options: { ...DEFAULT_RUN_OPTIONS, model: input.model, effort: input.effort, worker_id: workerId },
        worker_id: workerId, started_by: startedBy,
      });
      init(created);
      return created;
    });
    this.emitSession(session);
    this.dispatch();
    return this.store.session(session.id)!;
  }

  /** The worker a documents batch of this project runs on, or why `startedBy` cannot have one there. */
  documentsWorker(project: Project, requested: number, startedBy: string | null): number {
    assertWritable(this.store, project.id);
    const workerId = this.workerFor(project, requested, startedBy);
    this.checkAccounts(workerId, null, project, this.preflight(startedBy, project, workerId));
    return workerId;
  }

  /**
   * A documents batch (DISP-317): the batch that a project's plan documents are reviewed and merged as.
   * Dispatch writes its branch (`commit_docs`); no agent runs, and none is queued. It is idle from the
   * start. An agent starts on its branch when the owner writes to it. The caller checked the worker.
   */
  startDocuments(project: Project, input: { title: string; worker_id: number; auto_merge: RunOptions['auto_merge'] }, startedBy: string): Session {
    const workerId = this.documentsWorker(project, input.worker_id, startedBy);
    const created = this.store.createSession({
      project_id: project.id, kind: 'work', title: `Plan documents: ${input.title}`, status: 'idle', force_plan: false, branch: null,
      initial_prompt: documentsPrompt(input.title), source_id: null, item_ids: [], claude_account: this.claudeAccountFor(project, null, undefined, workerId),
      // base_check would start an agent only to bring the default branch in; these files are nobody else's, and nothing of them is deployed
      options: { ...DEFAULT_RUN_OPTIONS, worker_id: workerId, auto_merge: input.auto_merge, base_check: false, deploy: false },
      worker_id: workerId, started_by: startedBy,
    });
    const session = this.store.updateSession(created.id, { branch: branchName(project.key, created.id, input.title) });
    this.emitSession(session);
    return session;
  }

  /** The text of a turn; a documents batch had none that told its first agent what the branch is for. */
  private turnText(s: Session, text: string) {
    return !s.sdk_session_id && this.store.documentsPlan(s.id) ? `${s.initial_prompt}\n\n${text}` : text;
  }

  /** A line from Dispatch itself in a session's chat (not the owner's, not Claude's). */
  systemNote(sessionId: number, text: string) {
    this.addEvent(sessionId, { kind: 'system', text });
  }

  /** Give a session another title (an orchestration's, DISP-110). */
  setTitle(sessionId: number, title: string) {
    this.emitSession(this.store.updateSession(this.mustGet(sessionId).id, { title }));
  }

  /** Change a live session's options (its orchestration's setting or step changed, DISP-109, DISP-262): from its next merge or turn on. */
  setOptions(sessionId: number, patch: Partial<RunOptions>, why: string) {
    const s = this.mustGet(sessionId);
    this.emitSession(this.store.updateSession(s.id, { options: { ...s.options, ...patch } }));
    this.addEvent(s.id, { kind: 'system', text: why });
  }

  /**
   * A message to an idle session from Dispatch itself: its next turn. The chat shows it as a
   * system line, not as the owner's words. A session that works, waits for an answer or is closed
   * is not interrupted: the caller keeps the message and sends it later (the orchestrator queues its
   * messages to a batch that works, see `Orchestrator.deliverQueued`).
   */
  sendFromDispatch(sessionId: number, text: string) {
    const s = this.mustGet(sessionId);
    if (s.status !== 'idle') throw new SessionError(`Session #${s.id} is ${s.status}: it takes a message from Dispatch only when idle.`, 409);
    const identity = this.identityOf(s);
    if (isRefusal(identity)) throw refusalError(identity);
    this.addEvent(s.id, { kind: 'system', text });
    text = this.turnText(s, text);
    if (this.held(s) || !this.sendTurn(s.worker_id, { t: 'send', session_id: s.id, text, spec: this.spec(s, text, s.sdk_session_id, null, identity) })) {
      // its worker is away (or an update is about to stop it): the message waits, and the session resumes with it when the worker is back
      this.setStatus(s.id, 'queued', { pending_prompt: s.pending_prompt ? `${s.pending_prompt}\n\n${text}` : text });
      this.dispatch();
      return;
    }
    this.setStatus(s.id, 'running', { waiting_reason: null });
  }

  /**
   * A message from Dispatch to a session that works (DISP-263): it goes into the running turn, and
   * Claude reads it after its current tool step, as a message typed while Claude Code works. False
   * when that cannot be done now (its worker is away, or an update holds it): nothing was sent, and
   * the caller keeps the message for the turn's end.
   */
  sendDuringTurn(sessionId: number, text: string): boolean {
    const s = this.mustGet(sessionId);
    if (s.status !== 'running') throw new SessionError(`Session #${s.id} is ${s.status}: only a session that works takes a message during its turn.`, 409);
    const identity = this.identityOf(s);
    if (isRefusal(identity)) throw refusalError(identity);
    if (this.held(s) || !this.sendTurn(s.worker_id, { t: 'send', session_id: s.id, text, spec: this.spec(s, text, s.sdk_session_id, null, identity) })) return false;
    this.addEvent(s.id, { kind: 'system', text });
    return true;
  }

  /**
   * A scheduled run's propose_batch: the batch starts at once, with the schedule's run options.
   * Items it may not start are left out; past the schedule's cap nothing starts. The card stays in
   * the transcript with what happened, and the planner gets the same answer.
   */
  private startScheduledBatch(s: Session, schedule: Schedule, proposal: BatchProposal): string {
    const project = this.store.project(s.project_id!)!;
    const started = this.store.events(s.id).filter((e) => e.body.kind === 'proposal_done' && e.body.note.startsWith('Started session #')).length;
    const ev = this.addEvent(s.id, { kind: 'proposal', proposal });
    const refuse = (why: string) => {
      this.addEvent(s.id, { kind: 'proposal_done', event_id: ev.id, note: `Not started: ${why}` });
      return `Not started: ${why}`;
    };
    const max = schedule.max_batches;
    if (started >= max) return refuse(`this run may start at most ${max} batch${max === 1 ? '' : 'es'}.`);
    const items = this.store.itemsByIds(proposal.item_ids).filter((i) => i.project_id === project.id);
    const ok = items.filter((i) => SCHEDULED_START.includes(i.status) && !this.movedOn(i));
    const why = (i: Item) => (i.status === 'hold' ? 'on hold' : SCHEDULED_START.includes(i.status) ? 'in another batch' : i.status.replace('_', ' '));
    const left = items.filter((i) => !ok.includes(i)).map((i) => `${i.key}: ${why(i)}`);
    if (items.length && !ok.length && !proposal.new_items.length) return refuse(`nothing left to start (${left.join(', ')}).`);
    let session: Session;
    try {
      session = this.startBatch(project, {
        title: proposal.title, item_ids: ok.map((i) => i.id), new_items: proposal.new_items, prompt: `${SCHEDULED_BATCH(schedule.name)}\n\n${proposal.prompt}`.trim(),
        force_plan: proposal.force_plan || undefined, options: schedule.options, worker: proposal.worker, proposal: { session_id: s.id, event_id: ev.id }, schedule_id: schedule.id,
      }, s.started_by);
    } catch (e) {
      return refuse((e as Error).message);
    }
    // a run decided this itself (DISP-294): its batch and items are marked for the record
    if (s.run_kind) {
      this.store.markAutoHandled(session.item_ids);
      for (const it of this.store.itemsByIds(session.item_ids)) this.bus.emit({ t: 'item', item: it });
      this.emitSession(this.store.updateSession(session.id, { auto_handled: true }));
    }
    const more = max - started - 1;
    return [
      `Started session #${session.id} "${session.title}"${left.length ? ` (left out ${left.join(', ')})` : ''}.`,
      more > 0 ? `You may start ${more} more batch${more === 1 ? '' : 'es'} in this run, only if more work clearly fits the scope.` : 'That was the last batch this run may start.',
    ].join(' ');
  }

  /**
   * A release, on the worker whose config offers it (not the project's usual worker). Callers
   * check the capability, version and items (routes/releases.ts). branch stays null: tidy treats
   * a session's merged branch as deletable, and a release works on the default branch itself.
   */
  startRelease(project: Project, input: { workerId: number; repo: Repo; release: ReleaseInfo; items: Item[] }, startedBy: string | null): Session {
    assertWritable(this.store, project.id);
    this.ownWorker(input.workerId, startedBy);
    const live = this.store.sessions({ project_id: project.id, kind: 'release' })
      .find((s) => !FINAL_STATUSES.includes(s.status) && s.release?.repo_id === input.repo.id);
    if (live) throw new SessionError(`Release #${live.id} of ${input.repo.github_name} is not finished yet.`, 409);
    const identity = this.preflight(startedBy, project, input.workerId);
    const claudeAccount = this.claudeAccountFor(project, null, undefined, input.workerId);
    this.checkAccounts(input.workerId, claudeAccount, project, identity);
    const session = this.store.createSession({
      project_id: project.id, kind: 'release', title: `Release ${input.repo.github_name} ${input.release.version}`, status: 'queued',
      force_plan: false, branch: null, initial_prompt: `Release ${input.release.version} of ${input.repo.github_name}.`, source_id: null,
      item_ids: input.items.map((i) => i.id), options: { ...DEFAULT_RUN_OPTIONS, worker_id: input.workerId },
      claude_account: claudeAccount, worker_id: input.workerId, release: input.release, started_by: startedBy,
    });
    this.emitSession(session);
    this.dispatch();
    return this.store.session(session.id)!;
  }

  // ---------- user actions ----------

  /** `images`: files pasted into the chat (from POST /api/chat-images), sent along (DISP-34) */
  send(sessionId: number, ownText: string, images: string[] = [], opts: SendOpts = {}) {
    const s = this.mustGet(sessionId);
    // a retry of a message that was stored (its answer was lost on the way): nothing to do (DISP-83)
    if (opts.client_id && this.store.hasUserMessage(s.id, opts.client_id)) return;
    if (s.status === 'queued' && (CHAT_KINDS.includes(s.kind) || s.sdk_session_id)) {
      // a chat that has not started yet: the message goes with its first turn (sent quickly one after another);
      // a started session that waits with a reply already: this one goes with it (DISP-248 #66)
      const text = this.userMessage(sessionId, ownText, images, opts);
      const before = s.pending_prompt ?? (s.sdk_session_id ? null : s.initial_prompt);
      this.emitSession(this.store.updateSession(s.id, { pending_prompt: before ? `${before}\n\n${text}` : text }));
      return;
    }
    if (s.status === 'queued') throw new SessionError('Session has not started yet.');
    if (s.status === 'waiting_input') throw new SessionError('Answer the open question first.');
    // before the message is kept: a session that may not act on GitHub now does not go on
    const identity = this.identityOf(s);
    if (isRefusal(identity)) throw refusalError(identity);
    const text = this.turnText(s, this.userMessage(sessionId, ownText, images, opts));
    const reopen = FINAL_STATUSES.includes(s.status);
    if (this.held(s) || !this.sendTurn(s.worker_id, { t: 'send', session_id: sessionId, text, spec: this.spec(s, text, s.sdk_session_id, null, identity) })) {
      // its worker is away (or an update is about to stop it): the reply waits, and the session resumes with it when the worker is back
      this.setStatus(sessionId, 'queued', { ended_at: reopen ? null : s.ended_at, login_needed: null, pending_prompt: s.pending_prompt ? `${s.pending_prompt}\n\n${text}` : text });
      this.dispatch();
      return;
    }
    this.setStatus(sessionId, 'running', { ended_at: reopen ? null : s.ended_at, waiting_reason: null, login_needed: null });
  }

  /**
   * Retry a session that stopped on a signed-out Claude account (DISP-60): ask its worker whether
   * the account is signed in now. If it is, the session resumes where it stopped, with no message
   * from the owner; if not, nothing runs and the answer says what is still missing.
   */
  async retryLogin(sessionId: number): Promise<{ resumed: boolean; account: ClaudeAccountInfo; session: Session }> {
    // a double tap, or two tabs, would send two resume turns (DISP-156)
    if (this.retrying.has(sessionId)) throw new SessionError('This session is already retrying.', 409);
    this.retrying.add(sessionId);
    try {
      return await this.retryLoginNow(sessionId);
    } finally {
      this.retrying.delete(sessionId);
    }
  }

  private retrying = new Set<number>();

  private async retryLoginNow(sessionId: number): Promise<{ resumed: boolean; account: ClaudeAccountInfo; session: Session }> {
    const s = this.mustGet(sessionId);
    const seq = this.store.unread(s.id).last_seq;
    if (s.status !== 'idle' && s.status !== 'failed') throw new SessionError(s.status === 'completed' || s.status === 'stopped' ? 'This session is closed.' : 'This session is not stopped.', 409);
    // its retry has its items now: both would work on them (DISP-248 #68)
    if (s.closed_reason === 'retried') throw new SessionError(`This session was retried${this.store.retryOf(s.id) ? ` in #${this.store.retryOf(s.id)!.id}` : ''}.`, 409);
    const name = this.workers.get(s.worker_id ?? -1)?.name ?? 'its worker';
    if (!this.hub.isConnected(s.worker_id ?? -1)) throw new SessionError(`Worker ${name} is not connected. Start it, then press Retry.`, 503);
    // an update is about to stop the server or this worker: a turn that starts now would be cut off
    if (this.held(s)) throw new SessionError(this.unfit(s) ?? 'Dispatch is updating. Press Retry in a moment.', 503);
    const identity = this.identityOf(s);
    if (isRefusal(identity)) throw refusalError(identity);
    const account = await this.hub.cmd<ClaudeAccountInfo>(s.worker_id, { c: 'check_login', account: s.claude_account }, 20_000);
    this.accountChecked(s.worker_id!, account);
    this.unchangedSince(s, seq, 'retry');
    if (account.logged_in === false) return { resumed: false, account, session: s };
    this.addEvent(s.id, { kind: 'system', text: `${account.label} account is signed in on ${name}. The session resumes where it stopped.` });
    // a conversation that exists goes on; one that never got going starts from its first message
    const text = s.sdk_session_id ? LOGIN_RESUME_NOTE : s.pending_prompt ?? s.initial_prompt;
    if (!this.sendTurn(s.worker_id, { t: 'send', session_id: s.id, text, spec: this.spec(s, text, s.sdk_session_id, null, identity) })) {
      throw new SessionError(`Worker ${name} is not connected. Start it, then press Retry.`, 503);
    }
    this.setStatus(s.id, 'running', { ended_at: null, waiting_reason: null, login_needed: null, pending_prompt: s.sdk_session_id ? s.pending_prompt : null });
    return { resumed: true, account, session: this.store.session(s.id)! };
  }

  // ---------- failed sessions (DISP-81) ----------

  private mustBeFailed(sessionId: number, ignoring = false) {
    const s = this.mustGet(sessionId);
    if (s.status !== 'failed') throw new SessionError('This session has not failed.', 409);
    if (CHAT_KINDS.includes(s.kind)) throw new SessionError('Only agent sessions can be retried or discussed this way.');
    // a new session would not hold its plan: the same one goes on when the owner writes to it
    if (s.kind === 'orchestrator') throw new SessionError('Write to the orchestrator to continue it: its plan stays with this session.');
    if (s.kind === 'plan' && !ignoring) throw new SessionError('Write to the planning session to continue it: its pages stay with this session.');
    return s;
  }

  /**
   * Mark a failed session as ignored: it stays failed in history but leaves Needs you, and its
   * items stay as they are. `ignored` false shows it in Needs you again.
   */
  ignoreFailed(sessionId: number, ignored = true): Session {
    const s = this.mustBeFailed(sessionId, true);
    if (s.closed_reason === 'retried') throw new SessionError(`This session was retried${this.store.retryOf(s.id) ? ` in #${this.store.retryOf(s.id)!.id}` : ''}.`, 409);
    if (ignored === (s.closed_reason === 'ignored')) return s;
    const updated = this.store.updateSession(s.id, ignored ? { closed_at: new Date().toISOString(), closed_reason: 'ignored' } : { closed_at: null, closed_reason: null });
    this.emitSession(updated);
    return updated;
  }

  /**
   * "What would fix the issue?": a read-only discussion of the failed session, seeded with its
   * error and last messages. The failed session itself does not run again. One open discussion per
   * failed session and user: asking again returns it.
   */
  discussFailure(sessionId: number, startedBy: string | null): Session {
    const s = this.mustBeFailed(sessionId);
    const open = this.openDiscussion(s.id, startedBy);
    if (open) return open;
    const project = s.project_id ? this.store.project(s.project_id) ?? null : null;
    assertWritable(this.store, project);
    return this.chatSend(undefined, (prompt) => {
      const workerId = this.workerFor(project, null, startedBy);
      this.preflight(startedBy, project, workerId);
      return this.store.createSession({
        project_id: s.project_id, kind: 'discuss', title: `Why #${s.id} failed`, status: 'queued', force_plan: false, branch: null,
        initial_prompt: prompt, source_id: s.source_id, item_ids: [], about_session: s.id,
        claude_account: this.claudeAccountFor(project, null, undefined, workerId), worker_id: workerId, started_by: startedBy,
      });
    }, this.failurePrompt(s), []);
  }

  /** A user's discussion of a failed session that has not ended: the page links it, and asking again returns it. */
  openDiscussion(sessionId: number, user: string | null): Session | undefined {
    return this.store.discussionsAbout(sessionId).find((d) => d.started_by === user && !FINAL_STATUSES.includes(d.status));
  }

  /** The first message of a failure discussion: what the session was, its error, and its last messages. */
  private failurePrompt(s: Session): string {
    const cut = (t: string, max: number) => (t.length > max ? `${t.slice(0, max)}…` : t);
    const worker = this.workers.get(s.worker_id ?? -1)?.name;
    const items = this.store.itemsByIds(s.item_ids).map((i) => `${i.key} ${i.title}`);
    const who = { user: 'Owner', assistant: 'Claude', error: 'Error', system: 'Dispatch' } as const;
    const last = this.store.events(s.id)
      .flatMap((e) => (e.body.kind in who ? [`**${who[e.body.kind as keyof typeof who]}:** ${cut((e.body as { text: string }).text.trim(), 800)}`] : []))
      .slice(-8);
    const error = this.store.lastError(s.id) ?? (s.login_needed ? failureReason(s, null) : null);
    return [
      `Session #${s.id} "${s.title}" (${s.kind}${s.project_key ? `, project ${s.project_key}` : ''}${worker ? `, worker ${worker}` : ''}) failed. It is not running and will not restart from this chat.`,
      'What went wrong, and what should I fix before I retry it? Give short, concrete steps. Say what you are unsure of.',
      '',
      ...(items.length ? ['Its items:', ...items.map((i) => `- ${i}`), ''] : []),
      ...(error ? ['The error:', '```', cut(error.trim(), 3000), '```', ''] : []),
      ...(s.initial_prompt.trim() ? ['Its first prompt:', '', cut(s.initial_prompt.trim(), 1500), ''] : []),
      ...(last.length ? ['Its last messages:', '', ...last.flatMap((m) => [m, ''])] : []),
    ].join('\n').trim();
  }

  /**
   * "I've fixed it, please retry": a new session with the same prompt, options, items, worker and
   * Claude account, linked to the failed one (`retry_of`). The failed session is closed as retried.
   */
  retryFailed(sessionId: number): Session {
    const s = this.mustBeFailed(sessionId);
    if (this.store.documentsPlan(s.id)) throw new SessionError('This batch holds the documents of a plan. Write to it to go on in its branch.', 409);
    if (s.closed_reason === 'retried') throw new SessionError(`This session was already retried${this.store.retryOf(s.id) ? ` in #${this.store.retryOf(s.id)!.id}` : ''}.`, 409);
    const project = s.project_id ? this.store.project(s.project_id) ?? null : null;
    assertWritable(this.store, project);
    const workerId = this.workerFor(project, s.worker_id, s.started_by);
    const identity = this.preflight(s.started_by, project, workerId);
    this.checkAccounts(workerId, s.claude_account, project, identity);
    let next = this.store.createSession({
      project_id: s.project_id, kind: s.kind, title: s.title, status: 'queued', force_plan: s.force_plan, branch: null,
      initial_prompt: s.initial_prompt, source_id: s.source_id, item_ids: s.item_ids, options: { ...s.options, worker_id: workerId },
      claude_account: s.claude_account, worker_id: workerId, release: s.release, schedule_id: s.schedule_id, started_by: s.started_by, retry_of: s.id,
    });
    // a fresh branch: the failed one may hold half-done work
    if (s.kind === 'work' && project) next = this.store.updateSession(next.id, { branch: branchName(project.key, next.id, s.title) });
    if (s.kind === 'work') {
      for (const it of this.store.itemsByIds(s.item_ids)) {
        if (['triage', 'backlog', 'todo', 'hold'].includes(it.status)) this.bus.emit({ t: 'item', item: this.store.updateItem(it.id, { status: 'in_progress' }) });
      }
    }
    // a step's batch: its retry belongs to the same orchestration (its cost counts there, and its step follows it)
    if (s.orchestrator_id) {
      this.store.setOrchestrator(next.id, s.orchestrator_id);
      next = this.store.session(next.id)!;
    }
    this.takeTests(s.id, next.id);
    this.addEvent(next.id, { kind: 'system', text: `Retry of session #${s.id}, which failed.` });
    this.addEvent(s.id, { kind: 'system', text: `Retried in session #${next.id}.` });
    this.emitSession(this.store.updateSession(s.id, { closed_at: new Date().toISOString(), closed_reason: 'retried' }));
    this.emitSession(next);
    this.dispatch();
    return this.store.session(next.id)!;
  }

  /** What the owner still has to test by hand goes along to the session that continues this one (DISP-314). */
  private takeTests(from: number, to: number) {
    if (!this.store.moveOpenManualTests(from, to)) return;
    for (const session_id of [from, to]) this.bus.emit({ t: 'manual_tests', session_id });
  }

  /** Check whether a worker's Claude account is signed in now, and keep the answer (DISP-60). */
  async checkAccount(workerId: number, account: string): Promise<ClaudeAccountInfo> {
    const name = this.workers.get(workerId)?.name ?? 'the worker';
    if (!this.hub.isConnected(workerId)) throw new SessionError(`Worker ${name} is not connected.`, 503);
    if (!this.hub.claudeAccounts(workerId).some((a) => a.name === account)) throw new SessionError(`Worker ${name} has no Claude account "${account}".`, 404);
    const info = await this.hub.cmd<ClaudeAccountInfo>(workerId, { c: 'check_login', account }, 20_000);
    this.accountChecked(workerId, info);
    return info;
  }

  /** A worker's account status changed: what the server knows of the worker says so too. */
  private accountChecked(workerId: number, info: ClaudeAccountInfo) {
    const facts = this.hub.facts(workerId);
    if (!facts?.claude_accounts.some((a) => a.name === info.name)) return;
    facts.claude_accounts = facts.claude_accounts.map((a) => (a.name === info.name ? { ...a, logged_in: info.logged_in, missing: info.missing ?? null } : a));
    this.workers.seen(workerId, facts);
  }

  answer(inputId: number, answer: InputAnswer) {
    const input = this.store.input(inputId);
    if (!input) throw new SessionError('Unknown input', 404);
    if (input.answered_at || input.expired) throw new SessionError('This question is already closed.', 409);
    if (input.payload.kind !== answer.kind) throw new SessionError('Answer kind does not match the question.');
    if (!this.hub.send(this.store.session(input.session_id)?.worker_id, { t: 'answer', session_id: input.session_id, local_id: input.local_id, answer })) {
      throw new SessionError('Worker is not connected.', 503);
    }
    const saved = this.store.answerInput(inputId, answer);
    this.bus.emit({ t: 'input', input: saved });
    if (!this.store.openInputs().some((i) => i.session_id === input.session_id)) {
      this.setStatus(input.session_id, 'running', { waiting_reason: null });
    }
  }

  interrupt(sessionId: number) {
    const s = this.mustGet(sessionId);
    this.hub.send(s.worker_id, { t: 'interrupt', session_id: sessionId });
  }

  /** End a session. `completed` = you are done with it; `stopped` = abandoned. */
  /** Called once a session is finished (app.ts wires it to the janitor, which tidies its folders). */
  onFinished: ((s: Session, status: 'completed' | 'stopped', removeAll: boolean) => void) | null = null;

  /** `keepItems`: ids of its items that stay in progress when it is stopped (another session has them now). */
  finish(sessionId: number, status: 'completed' | 'stopped' | 'failed', cleanup = false, keepItems: number[] = []) {
    const s = this.mustGet(sessionId);
    // already ended (moved, stopped at a limit wait, failed): only the tidy-up; its items may be another session's now (DISP-228)
    if (FINAL_STATUSES.includes(s.status)) {
      if (cleanup) this.cleanupFinished(sessionId);
      return;
    }
    this.turns.delete(sessionId);
    // the janitor removes worktrees and merged branches after the runner has stopped
    this.hub.send(s.worker_id, { t: 'close', session_id: sessionId });
    for (const i of this.store.expireInputs(sessionId)) this.bus.emit({ t: 'input', input: i });
    if (status === 'stopped' && s.kind === 'work') {
      for (const it of this.store.itemsByIds(s.item_ids)) {
        if (it.status === 'in_progress' && !keepItems.includes(it.id)) this.bus.emit({ t: 'item', item: this.store.updateItem(it.id, { status: 'todo' }) });
      }
    }
    this.setStatus(sessionId, status, { ended_at: new Date().toISOString(), waiting_reason: null, login_needed: null });
    if (status !== 'failed') this.onFinished?.(this.store.session(sessionId)!, status, cleanup);
    this.dispatch();
  }

  /** "Delete worktree from disk" of an ended session: its status and items stay as they are (DISP-228). */
  cleanupFinished(sessionId: number) {
    const s = this.mustGet(sessionId);
    if (!FINAL_STATUSES.includes(s.status)) throw new SessionError('The session has not ended: stop or complete it first.', 409);
    this.onFinished?.(s, s.status === 'completed' ? 'completed' : 'stopped', true);
  }

  // ---------- worker events ----------

  onWorkerHello(workerId: number, live: number[], statuses: StatusMsg[] = [], acks: Record<string, string> | null = null, waiting: string[] = []) {
    // a removed starter's sessions that wait for the usage limit over there end now, not at the reset (DISP-208)
    for (const s of this.liveSessions()) if (s.worker_id === workerId && s.limit_wait && live.includes(s.id)) this.stopRemoved(s);
    // a repeated idle of the turn before a lost message is no turn end (DISP-203): staleEnd drops it
    const coming = this.lostStatuses(workerId, live, statuses);
    this.lostTurns(workerId, live, acks);
    this.lostAnswers(workerId, live, waiting);
    // Runners the worker still has but we consider finished (closed while it was disconnected): stop them.
    for (const id of live) {
      const s = this.store.session(id);
      if (s && s.worker_id !== workerId) continue; // another worker's session: not this one's to close
      // the runner kept going while the link was down, and the owner replied: deliver it there
      // (unless it may not act on GitHub now: then it is closed and waits in the queue, see dispatch)
      // (nor while an update holds it or the owner paused it, DISP-248 #70: it waits in the queue as well)
      const identity = s?.status === 'queued' && s.pending_prompt ? this.identityOf(s) : null;
      if (s && s.status === 'queued' && s.pending_prompt && !isRefusal(identity) && !this.held(s) && !s.paused) {
        this.sendTurn(workerId, { t: 'send', session_id: s.id, text: s.pending_prompt, spec: this.spec(s, s.pending_prompt, s.sdk_session_id, null, identity) });
        this.setStatus(s.id, 'running', { waiting_reason: null, pending_prompt: null });
        continue;
      }
      if (!s || FINAL_STATUSES.includes(s.status) || s.status === 'queued') {
        this.hub.send(workerId, { t: 'close', session_id: id });
      }
    }
    // still running over there: no longer waiting for it
    for (const s of this.liveSessions().filter((x) => x.worker_id === workerId && x.status === 'running' && live.includes(x.id))) {
      if (s.waiting_reason?.startsWith('Waiting for worker')) this.emitSession(this.store.updateSession(s.id, { waiting_reason: null }));
    }
    // Anything of this worker's we believe is live but it does not know about was lost (worker restart): resume it.
    // (one whose turn end waits in the worker's outbox is not lost: it comes right after the hello)
    const lost = this.liveSessions().filter((s) => s.worker_id === workerId && !live.includes(s.id) && !coming.has(s.id));
    for (const s of lost) {
      for (const i of this.store.expireInputs(s.id)) this.bus.emit({ t: 'input', input: i });
      if (CHAT_KINDS.includes(s.kind)) {
        // a chat is not resumed: its turn is over, and the owner asks again (DISP-239 #24)
        this.addEvent(s.id, { kind: 'system', text: 'The worker restarted during this turn, so Claude did not finish its answer. Send your message again.' });
        this.setStatus(s.id, 'idle', { waiting_reason: null });
        continue;
      }
      // an update about to stop it would cut the turn off, and a paused one waits (DISP-248 #70)
      if (!s.sdk_session_id || this.held(s) || s.paused) {
        this.setStatus(s.id, 'queued');
        continue;
      }
      const identity = this.identityOf(s);
      if (isRefusal(identity)) {
        // it may not act on GitHub now: it waits in the queue (dispatch says why), and resumes from there
        this.setStatus(s.id, 'queued');
        continue;
      }
      // a lost start that carried the owner's waiting reply sends that reply again, not the note (DISP-229)
      const note = s.pending_prompt ? null : RESUME_NOTE;
      this.addEvent(s.id, { kind: 'system', text: 'Worker restarted — session resumed.' });
      this.sendTurn(workerId, { t: 'start', spec: this.spec(s, s.pending_prompt ?? RESUME_NOTE, s.sdk_session_id, note, identity) });
      this.setStatus(s.id, 'running', { waiting_reason: null });
    }
    this.dispatch();
  }

  /**
   * Per session, the last start or send written to its worker, by `turn_id`. A status names the
   * turn the worker had got when it wrote it (`ack`): an idle that names an older one ends the turn
   * before a message still on its way, not the session's turn (DISP-202). Kept in memory: after a
   * restart nothing is compared.
   */
  private turns = new Map<number, { id: string; worker: number; msg: TurnMsg; begins: boolean }>();

  /**
   * An idle or failed that names an older turn than the last start or send (`ack`): it ends the turn
   * before a message still on its way, not the session's turn (DISP-202, DISP-248).
   */
  private staleEnd(s: Session, msg: StatusMsg) {
    const turn = this.turns.get(s.id);
    return (msg.status === 'idle' || msg.status === 'failed') && !!msg.ack && !!turn && msg.ack !== turn.id;
  }

  /** What goes to the agent of a planning session, or of a phase's orchestration, has the plan in front (DISP-317), also when it is sent again; the chat and the queue keep the message as it was. */
  private withPlan(msg: TurnMsg): TurnMsg {
    const s = msg.spec.kind === 'plan' || msg.spec.kind === 'orchestrator' ? this.store.session(msg.spec.session_id) : undefined;
    const plan = s && this.plans?.planText(s);
    if (!plan) return msg;
    const front = (text: string) => withPlan(plan, text);
    const spec = { ...msg.spec, prompt: front(msg.spec.prompt), resume_note: msg.spec.resume_note && front(msg.spec.resume_note) };
    return msg.t === 'send' ? { ...msg, text: front(msg.text), spec } : { ...msg, spec };
  }

  /**
   * A start or send, named so the worker's statuses and hello can say whether it arrived. `begins`: it is
   * the first message of a turn. One that joins a running turn can come after what the agent does next,
   * so the plan in front of it does not count as read (DISP-317).
   */
  private sendTurn(workerId: number | null | undefined, msg: TurnMsg, begins = msg.t === 'start' || !['running', 'waiting_input', 'queued'].includes(this.store.session(msg.spec.session_id)?.status ?? '')) {
    const id = randomUUID();
    if (!this.hub.send(workerId, { ...this.withPlan(msg), turn_id: id })) return false;
    if (begins && msg.spec.kind === 'orchestrator') this.plans?.planGiven(this.store.session(msg.spec.session_id)!);
    this.turns.set(msg.spec.session_id, { id, worker: workerId!, msg, begins });
    return true;
  }

  /**
   * A start or send written on a half-open link was lost (DISP-203): the hello names the last one
   * the worker got of each live session. A lost message is sent again, so it is answered and the
   * last turn's repeated idle is not taken for its end. If it cannot go now, the session is idle
   * and says the message may not have arrived. An older worker names none: nothing to compare.
   */
  private lostTurns(workerId: number, live: number[], acks: Record<string, string> | null) {
    for (const [id, turn] of this.turns) {
      if (turn.worker !== workerId) continue;
      const s = this.store.session(id);
      if (!acks || !live.includes(id) || !s || s.worker_id !== workerId) {
        this.turns.delete(id);
        continue;
      }
      if (acks[String(id)] === turn.id || s.status !== 'running') continue;
      const name = this.workers.get(workerId)?.name ?? 'its worker';
      const identity = this.identityOf(s);
      if (this.held(s) || isRefusal(identity)) {
        this.turns.delete(id);
        console.warn(`session ${id}: its last ${turn.msg.t} to worker ${workerId} was lost, and cannot go again now`);
        this.addEvent(id, { kind: 'error', text: `The last message may not have reached worker ${name}: the link to it dropped. Send it again.` });
        this.setStatus(id, 'idle', { waiting_reason: LOST_MESSAGE });
        continue;
      }
      console.warn(`session ${id}: its last ${turn.msg.t} to worker ${workerId} was lost; sent again`);
      this.addEvent(id, { kind: 'system', text: `The last message did not reach worker ${name} (the link to it dropped): Dispatch sent it again.` });
      const msg: TurnMsg = turn.msg.t === 'send' ? { ...turn.msg, spec: this.spec(s, turn.msg.text, s.sdk_session_id, null, identity) } : turn.msg;
      this.sendTurn(workerId, msg, turn.begins);
    }
  }

  /**
   * An answer written on a half-open link was lost (DISP-239 #26): the runner still waits on a
   * question that is answered here. Its stored answer goes again.
   */
  private lostAnswers(workerId: number, live: number[], waiting: string[]) {
    if (!waiting.length) return;
    for (const id of live) {
      if (this.store.session(id)?.worker_id !== workerId) continue;
      for (const i of this.store.inputs(id)) {
        if (!i.answer || !waiting.includes(i.local_id)) continue;
        console.warn(`session ${id}: the answer to question ${i.id} was lost on the link to worker ${workerId}; sent again`);
        this.hub.send(workerId, { t: 'answer', session_id: id, local_id: i.local_id, answer: i.answer });
      }
    }
  }

  /**
   * A status the worker wrote on a half-open link was lost (DISP-197): its hello repeats the last
   * one of each live session. A turn that ended over there while we still think it works is
   * handled now, as if the status had come; a newer sdk session id is kept.
   * A session closed over there since its last hello (DISP-248) whose turn ended is not lost: its
   * end is handled now, or, if it waits in the worker's outbox (`queued`), when it comes. Returns those.
   */
  private lostStatuses(workerId: number, live: number[], statuses: StatusMsg[]) {
    const coming = new Set<number>();
    for (const msg of statuses) {
      const s = this.store.session(msg.session_id);
      if (!s || s.worker_id !== workerId) continue;
      const ends = (s.status === 'running' || s.status === 'waiting_input') && (msg.status === 'idle' || msg.status === 'failed');
      if (!live.includes(s.id)) {
        if (!ends || this.staleEnd(s, msg)) continue;
        if (msg.queued) {
          coming.add(s.id);
          continue;
        }
      }
      if (ends) {
        console.warn(`session ${s.id}: its "${msg.status}" was lost on the link to worker ${workerId}; taken from its hello`);
        this.onWorkerMessage(workerId, msg);
      } else if (msg.sdk_session_id && msg.sdk_session_id !== s.sdk_session_id && ['running', 'waiting_input', 'idle'].includes(s.status)) {
        this.emitSession(this.store.updateSession(s.id, { sdk_session_id: msg.sdk_session_id }));
      }
    }
    return coming;
  }

  /** Sessions of every kind with a runner, chats too (DISP-239 #24). */
  private liveSessions() {
    return this.store.sessions({ statuses: ['running', 'waiting_input'], all_kinds: true, limit: null });
  }

  onWorkerMessage(workerId: number, msg: WorkerEvent) {
    const s = this.store.session(msg.session_id);
    if (!s || s.worker_id !== workerId) return; // not this worker's session
    // the worker scrubs what it sends; an old one does not: scrub again before anything is kept (DISP-63)
    if ((msg.t === 'event' || msg.t === 'notice' || msg.t === 'status') && this.secretsOf) msg = scrub(msg, this.secretsOf(s));
    if (msg.t === 'deploy_result') return this.onDeployResult(s, msg); // often after the session ended
    if (msg.t === 'session_check') return this.onSessionCheck(s, msg); // a stopped check's last word ends its run (DISP-149)
    if (FINAL_STATUSES.includes(s.status)) {
      // A runner that should not exist any more (closed while the worker was away): ignore it and stop it.
      if (msg.t !== 'status') this.hub.send(workerId, { t: 'close', session_id: s.id });
      return;
    }
    switch (msg.t) {
      case 'notice': {
        this.addEvent(s.id, { kind: 'error', text: `${msg.title}\n${msg.body}` });
        if (msg.login) {
          // the session shows the sign-in steps and Retry (DISP-60); the worker's account reads "needs sign-in"
          const worker = this.workers.get(workerId)?.name;
          this.emitSession(this.store.updateSession(s.id, { login_needed: { ...msg.login, ...(worker ? { worker } : {}) } }));
          this.accountChecked(workerId, { name: msg.login.account ?? 'default', label: msg.login.label, kind: msg.login.kind, config_dir: msg.login.config_dir, logged_in: false, missing: 'Claude refused the sign-in.' });
        }
        this.notify(s, 'sessions.workerNotice', `${s.project_key ?? 'Dispatch'}: ${msg.title}`, msg.body, `notice-${s.id}`);
        return;
      }
      case 'event': {
        if (msg.images?.length && msg.body.kind === 'tool_result' && this.attachments) {
          msg.body.images = this.attachments.save(s.id, msg.images);
        }
        this.addEvent(s.id, msg.body);
        if (msg.body.kind === 'assistant') this.emitSession(this.store.updateSession(s.id, { last_text: msg.body.text.slice(0, 300) }));
        if (msg.body.kind === 'result') {
          const u = s.usage ?? {};
          // cost is a running total per Claude process; turns are per turn
          const usage = { ...u, ...countCost(u, msg.body.cost_usd ?? 0, msg.body.run), turns: (u.turns ?? 0) + (msg.body.turns ?? 0) };
          this.emitSession(this.store.updateSession(s.id, { usage }));
        }
        return;
      }
      case 'status': {
        // its starter was taken off AUTH_USERS (DISP-208): a session that waits for the usage limit, or
        // comes back from that wait, does not go on as them after the reset
        if (msg.status === 'running' && (msg.limit || s.limit_wait) && this.stopRemoved(s)) return;
        if (this.staleEnd(s, msg)) {
          // the end of the turn before the last message, which is on its way: its turn runs next (DISP-202)
          if (msg.sdk_session_id && msg.sdk_session_id !== s.sdk_session_id) this.emitSession(this.store.updateSession(s.id, { sdk_session_id: msg.sdk_session_id }));
          return;
        }
        // a reply waits in the queue (an update holds it, or it is paused): a turn the runner started by itself (the
        // usage limit reset) does not deliver it, and its end does not drop it (DISP-248 #63)
        if (s.status === 'queued' && s.pending_prompt && (this.held(s) || s.paused) && (msg.status === 'running' || msg.status === 'idle')) {
          if (msg.sdk_session_id && msg.sdk_session_id !== s.sdk_session_id) this.emitSession(this.store.updateSession(s.id, { sdk_session_id: msg.sdk_session_id }));
          return;
        }
        const patch: Partial<Session> = {};
        if (msg.sdk_session_id) patch.sdk_session_id = msg.sdk_session_id;
        if (msg.model) patch.run_model = msg.model;
        if (msg.status === 'failed') {
          this.closeWhenIdle.delete(s.id); // the next message reopens the chat, not closes it (DISP-248 #69)
          patch.ended_at = new Date().toISOString();
          if (msg.error) this.addEvent(s.id, { kind: 'error', text: msg.error });
        }
        if (msg.status === 'idle') patch.waiting_reason = this.unsaved.has(s.id) ? UNSAVED : 'Turn finished';
        if (msg.status === 'running') {
          patch.waiting_reason = null;
          if (s.pending_prompt) patch.pending_prompt = null; // delivered
        }
        // the usage limit stopped the turn (DISP-108): it stays running, so nothing treats it as done, and says why
        if (msg.status === 'running' && msg.limit) {
          patch.limit_wait = { resets_at: msg.limit.resets_at };
          patch.waiting_reason = LIMIT_WAIT;
        }
        if (msg.status === 'idle') patch.unclean = msg.unclean ?? null;
        if (msg.status === 'idle' || msg.status === 'failed') {
          for (const i of this.store.expireInputs(s.id)) this.bus.emit({ t: 'input', input: i });
        }
        const was = s.status;
        this.setStatus(s.id, msg.status, patch);
        // a message that waited for this turn end started the next turn (DISP-105): this one is not "waiting for you"
        if (msg.status === 'idle' && this.store.session(s.id)?.status !== 'idle') {
          this.proposalNotice.delete(s.id);
          this.dispatch();
          return;
        }
        // a scheduled run (DISP-13) sends no push: it ends with its turn, and its last message says what it did
        if (s.kind === 'planner' && s.schedule_id && msg.status !== 'running') {
          // a run's report (DISP-295) waits for the owner to pick from it: that one push goes out
          const report = this.proposalNotice.get(s.id);
          if (report && msg.status === 'idle') this.notify(s, 'sessions.proposalReady', `${pushName(s)}: ${report} ready`, this.store.session(s.id)?.last_text ?? s.title, `proposal-${s.id}`);
          this.proposalNotice.delete(s.id);
          this.closeWhenIdle.delete(s.id);
          if (msg.status === 'idle') this.finish(s.id, 'completed');
          else this.dispatch();
          return;
        }
        // an orchestrator's turn end is not "waiting for you": it waits for its steps. The orchestration
        // says what the owner must know (a plan to approve, the result), and takes its queued events
        // a repeated idle report (a worker that reconnects) is no new turn end: it is not handled again (DISP-170)
        if (s.kind === 'orchestrator' && msg.status === 'idle') {
          if (was !== 'idle') this.onOrchestratorIdle?.(this.store.session(s.id)!);
          this.dispatch();
          return;
        }
        const proposed = msg.status === 'running' ? undefined : this.proposalNotice.get(s.id);
        if (msg.status !== 'running') this.proposalNotice.delete(s.id);
        if (msg.status === 'idle' && this.closeWhenIdle.delete(s.id)) {
          this.finish(s.id, 'completed'); // its proposal was accepted during the turn
          return;
        }
        // the agent ended its batch, or a scheduled run's batch stopped (DISP-290): with nothing changed it
        // closes now, with no push and nothing in the owner's review list; a batch with changes goes to review
        const ending = this.endWhenIdle.get(s.id);
        if (msg.status !== 'running') this.endWhenIdle.delete(s.id);
        if (msg.status === 'idle' && s.kind === 'work' && was !== 'idle' && (ending || s.schedule_id)) {
          if (!msg.unclean && msg.changes === false && !this.store.prs({ session_id: s.id }).length) {
            this.endWithoutChanges(s.id, ending ?? { outcome: 'done', reason: '' });
            return;
          }
          if (ending) this.addEvent(s.id, { kind: 'system', text: `Not ended as ${ending.outcome}: ${msg.changes === false && !msg.unclean ? 'it has a pull request' : 'its repos have changes, or the worker could not tell'}, so it goes to review.` });
        }
        // with auto-merge on, the merge check speaks for this turn (merged / not merged / branch behind);
        // "waiting for you" goes out only if it said nothing
        const mergeSpeaks = msg.status === 'idle' && s.kind === 'work' && s.options.auto_merge !== 'off' && was !== 'idle';
        if (mergeSpeaks) this.settling.add(s.id); // queued "after" batches wait for this merge check
        const idleWork = msg.status === 'idle' && s.kind === 'work' ? this.onWorkIdle?.(this.store.session(s.id)!) : undefined;
        if (mergeSpeaks) {
          void (idleWork ?? Promise.resolve(false)).finally(() => {
            this.settling.delete(s.id);
            this.dispatch();
          });
        }
        // a turn that ended well with nothing to merge: its items wait for the owner's review (DISP-274)
        if (msg.status === 'idle' && s.kind === 'work' && was !== 'idle' && !msg.unclean && msg.changes === false) {
          void (idleWork ?? Promise.resolve(false)).catch(() => false).then(() => this.reviewWithoutChanges(s.id))
            .catch((e) => console.warn(`session ${s.id}: could not put its items in review:`, (e as Error).message));
        }
        // it works on them again
        if (msg.status === 'running' && s.kind === 'work' && was !== 'running') {
          for (const it of this.store.itemsByIds(s.item_ids)) if (it.status === 'in_review') this.bus.emit({ t: 'item', item: this.store.updateItem(it.id, { status: 'in_progress' }) });
        }
        if (msg.status === 'idle' && proposed !== undefined) {
          // one notice for the turn: the proposal, with Claude's explanation
          const text = this.store.session(s.id)?.last_text || proposed;
          this.notify(s, 'sessions.proposalReady', `${pushName(s)}: proposal ready`, text, `proposal-${s.id}`);
        } else if (msg.status === 'idle' && was !== 'idle' && !CHAT_KINDS.includes(s.kind)) {
          const waiting = () => {
            const text = this.store.session(s.id)?.last_text ?? 'Claude finished its turn.';
            this.notify(s, 'sessions.turnEnd', `${pushName(s)}: waiting for you`, text, `idle-${s.id}`, 'turn_end');
          };
          if (mergeSpeaks && idleWork) void idleWork.then((told) => !told && waiting(), waiting);
          else waiting();
        }
        if (msg.status === 'failed') this.notify(s, 'sessions.failed', `${s.project_key ?? s.title}: session failed`, msg.error ?? s.title, `failed-${s.id}`, 'routine');
        if (msg.status !== 'running') this.dispatch();
        return;
      }
      case 'input_request': {
        const created = this.store.createInput(s.id, msg.local_id, msg.payload);
        this.addEvent(s.id, { kind: 'input_request', input_id: created.id });
        // a step's batch: its orchestrator may take the question first; the owner is told only if it does not
        const delegated = s.kind === 'work' && !!s.orchestrator_id && (this.delegateInput?.(s, created) ?? false);
        const input = this.store.input(created.id)!;
        this.bus.emit({ t: 'input', input });
        const reason = inputReason(input.payload);
        this.setStatus(s.id, 'waiting_input', { waiting_reason: delegated ? `Asked the orchestrator: ${reason}` : reason });
        if (!delegated) this.tellOwnerInput(s, input);
        return;
      }
    }
  }

  onWorkerDisconnect(workerId: number) {
    // Sessions stay in their state; onWorkerHello reconciles when the worker comes back.
    this.awaySince.set(workerId, Date.now());
    // still away after the grace time: the waiting sessions get their push then
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.hub.isConnected(workerId)) this.dispatch();
    }, this.workerGraceMs + 1000).unref();
    this.timers.add(t);
    const name = this.workers.get(workerId)?.name ?? String(workerId);
    for (const s of this.liveSessions().filter((x) => x.worker_id === workerId && x.status === 'running')) {
      this.emitSession(this.store.updateSession(s.id, { waiting_reason: `Waiting for worker ${name}` }));
    }
    this.dispatch(); // queued sessions for it now show that they wait
  }

  /** The worker did not start a session: it waits in the queue again. */
  onRefused(workerId: number, sessionId: number, reason: string) {
    const s = this.store.session(sessionId);
    if (!s || s.worker_id !== workerId || s.status !== 'running') return;
    const name = this.workers.get(workerId)?.name ?? String(workerId);
    if (reason === 'busy') {
      this.setStatus(s.id, 'queued', { waiting_reason: `Waiting for worker ${name} (busy)` });
      return;
    }
    this.addEvent(s.id, { kind: 'error', text: reason });
    this.setStatus(s.id, 'failed', { ended_at: new Date().toISOString(), waiting_reason: null });
    this.notify(s, 'sessions.refused', `${s.project_key ?? 'Dispatch'}: session failed`, reason, `failed-${s.id}`, 'routine');
  }

  /** The `dispatch` MCP tools the agent calls. `workerId`: the worker that asks (must be the session's). */
  async rpc(sessionId: number, method: string, params: unknown, workerId?: number): Promise<unknown> {
    const s = this.mustGet(sessionId);
    if (workerId !== undefined && s.worker_id !== workerId) throw new Error('This session runs on another worker.');
    const p = (params ?? {}) as Record<string, unknown>;
    // images pasted into this chat (DISP-34): any kind of session reads its own
    if (method === 'get_chat_image') {
      const file = String(p.file ?? '');
      const img = CHAT_IMAGE_FILE.test(file) ? await this.attachments?.read(s.id, file) : null;
      if (!img) throw new Error(`No pasted image ${file} in this chat`);
      return { mime: img.type, data: img.data.toString('base64') };
    }
    // an orchestrator spans projects: its own tools, each checked against its scope
    if (s.kind === 'orchestrator') {
      if (!this.orchestratorRpc) throw new Error('Orchestrator tools are not available');
      return this.orchestratorRpc(s, method, p);
    }
    // a planning session too; it only reads
    if (s.kind === 'plan') {
      if (!this.plans) throw new Error('Planning tools are not available');
      return this.plans.rpc(s, method, p);
    }
    // a disabled project (DISP-59): the agent reads, but writes nothing (the assistant: checked per project)
    if (s.kind !== 'assistant' && RPC_WRITES.includes(method)) assertWritable(this.store, s.project_id);
    if (method === 'attach_image') return this.attachChatImage(s, p);
    // the assistant reads and comments on items of any project (by key)
    if (s.kind === 'assistant' && (method === 'get_item' || method === 'add_comment' || method === 'get_image')) return this.itemRpc(s, method, p, null);
    if (s.kind === 'assistant') {
      if (!this.assistantRpc) throw new Error('Assistant tools are not available');
      return this.assistantRpc(s, method, p);
    }
    if (method === 'cross_project') return this.crossProject(s, p);
    if (s.kind === 'discuss' && !['get_item', 'list_items', 'get_image', 'propose'].includes(method)) throw new Error('A discussion is read-only.');
    if (s.kind === 'discuss' && method === 'propose' && (p as { type?: string }).type !== 'item_update') throw new Error('A discussion can only suggest item changes.');
    if (s.kind === 'release' && !['get_item', 'list_items', 'get_image', 'add_comment', 'create_item', 'release_items'].includes(method)) throw new Error(`A release session cannot call ${method}.`);
    if (method === 'release_items' && (s.kind !== 'release' || !s.release)) throw new Error('Only a release session labels released items.');
    if (method === 'release_items' && s.release!.labels === false) throw new Error(`A ${s.release!.channel} release labels no items: they are released with the release that ships them.`);
    const project = this.store.project(s.project_id!)!;
    const byKey = (key: unknown) => this.itemByKey(key, project);
    switch (method) {
      case 'list_items':
        return this.listItems(project, p);
      case 'get_item':
      case 'get_image':
      case 'add_comment':
        return this.itemRpc(s, method, p, project);
      case 'add_to_batch': {
        if (s.kind !== 'work') throw new Error('Only a work session has a batch.');
        const keys = Array.isArray(p.keys) ? [...new Set((p.keys as unknown[]).map((k) => String(k).toUpperCase()))] : [];
        if (!keys.length) throw new Error('Give the item keys, e.g. ["HC-3"]');
        const items = keys.map(byKey);
        // true: the agent takes these by itself, for bugs it found (DISP-313)
        const found = p.found === true;
        // an item the owner unticked on the card stays out until the owner asks for it in a message
        const events = this.store.events(s.id);
        const mark = events.findLast((e) => e.body.kind === 'system' && e.body.text.startsWith(LEFT_OUT));
        if (mark?.body.kind === 'system' && (found || !events.some((e) => e.body.kind === 'user' && e.seq > mark.seq))) {
          const out = mark.body.text.slice(LEFT_OUT.length).split(', ');
          const refused = items.filter((i) => out.includes(i.key) && !s.item_ids.includes(i.id)).map((i) => i.key).join(', ');
          if (refused) throw new Error(`The owner left ${refused} out of this batch on the proposal card. Do not work on it; ask the owner if you think it is needed.`);
        }
        // all of them or none
        const blocked = found ? items.map((i) => this.foundBlock(s, i)).filter((x) => x !== null) : [];
        if (blocked.length) throw new Error(blocked.join(' '));
        this.store.addSessionItems(s.id, items.map((i) => i.id));
        for (const it of items) {
          // closed items stay closed; open ones are now being worked on here
          if (['triage', 'backlog', 'todo', 'hold'].includes(it.status)) this.bus.emit({ t: 'item', item: this.store.updateItem(it.id, { status: 'in_progress' }) });
        }
        this.addEvent(s.id, { kind: 'system', text: `${found ? 'Found and added' : 'Added'} to this batch: ${items.map((i) => i.key).join(', ')}` });
        this.emitSession(this.store.session(s.id)!);
        return { batch: this.store.itemsByIds(this.store.session(s.id)!.item_ids).map((i) => ({ key: i.key, title: i.title, status: i.status })) };
      }
      case 'release_from_batch':
        if (s.kind !== 'work') throw new Error('Only a work session has a batch.');
        return this.releaseFromBatch(s, byKey(p.key), String(p.reason ?? ''), s, p.status == null ? undefined : String(p.status) as ItemStatus);
      case 'end_session': {
        if (s.kind !== 'work') throw new Error('Only a work session ends itself.');
        if (s.orchestrator_id) throw new Error('A step\'s batch is ended by its orchestrator: say in your last message why you stop.');
        const outcome = p.outcome === 'done' || p.outcome === 'aborted' ? p.outcome : null;
        if (!outcome) throw new Error('Give the outcome: done or aborted.');
        const reason = String(p.reason ?? '').trim();
        if (!reason) throw new Error('Give the reason: what you found, or the blocker.');
        if (this.store.prs({ session_id: s.id }).length) throw new Error('This session has a pull request: it goes to review when your turn ends.');
        this.endWhenIdle.set(s.id, { outcome, reason });
        return { ending: outcome, note: 'The session ends when this turn ends, if the repos have no changes (no commits, no edited or new files); else it goes to review as usual. End your turn now.' };
      }
      case 'create_item': {
        if (p.project_key != null && String(p.project_key).trim().toUpperCase() !== project.key) return this.createNeighbourItem(s, project, p);
        const parsed = proposedItemSchema.parse(p);
        const item = this.store.createProposedItems(project.id, [parsed], this.agentSource(s).id)[0];
        this.bus.emit({ t: 'item', item });
        return { key: item.key, id: item.id };
      }
      case 'release_items': {
        // the version and the label come from the session, never from the agent
        const r = s.release!;
        const keys = Array.isArray(p.keys) ? [...new Set((p.keys as unknown[]).map((k) => String(k).toUpperCase()))] : [];
        if (!keys.length) throw new Error('Give the keys of the items in this release, e.g. ["HC-3"]');
        const items = keys.map(byKey);
        const open = items.filter((i) => i.status !== 'done');
        if (open.length) throw new Error(`Only done items can be released: ${open.map((i) => `${i.key} is ${i.status}`).join(', ')}`);
        const released = labelReleased(this.store, project.id, r.label_prefix, r.version, items, (it) => this.bus.emit({ t: 'item', item: it }));
        const label = `${r.label_prefix}${r.version}`;
        this.addEvent(s.id, { kind: 'system', text: `Labelled ${released.map((i) => i.key).join(', ')} with ${label}` });
        return { released: released.map((i) => i.key), label };
      }
      case 'update_item':
        return this.agentItemUpdate(s, project, byKey(p.key), p);
      case 'github_findings':
        if (!(s.github_check || s.run_kind) || !this.githubFindings) throw new Error('Only a GitHub check or a run reads GitHub findings.');
        return this.githubFindings(s, s.run_kind ? this.runRepoList(s) : this.store.repos(project.id));
      case 'merge_pr':
        return this.runMerge(s, project, p);
      case 'report_findings': {
        if (!s.run_kind) throw new Error('Only a run writes a report.');
        const r = reportInput.parse(p);
        return this.propose(s, {
          type: 'items', source_id: null,
          items: r.findings.map((f) => ({
            type: f.type, title: f.title, importance: f.importance, effort: f.effort, labels: [], modules: [],
            body_md: `Severity: **${f.severity}** · ${f.repo}\n\n## Evidence\n\n${f.evidence_md.trim()}\n\n## Suggested action\n\n${f.action_md.trim()}\n\nFrom the report "${r.title}" of session #${s.id}.`,
          })),
          report: { title: r.title, summary_md: r.summary_md, findings: r.findings.map((f) => ({ repo: f.repo, severity: f.severity, evidence_md: f.evidence_md, action_md: f.action_md })) },
        });
      }
      case 'propose':
        return this.propose(s, p);
      default:
        throw new Error(`Unknown method ${method}`);
    }
  }

  /** Why a session may not take an item for a bug it found by itself (DISP-313); null: it may. */
  private foundBlock(s: Session, it: Item): string | null {
    const leave = 'Leave it filed and name it in your last message.';
    if (it.status === 'hold') return `${it.key} is on hold: only the owner takes it off. ${leave}`;
    if (it.status === 'done' || it.status === 'canceled') return `${it.key} is ${it.status}: file a new item that names it.`;
    if (s.item_ids.includes(it.id)) return null;
    if (it.status === 'in_review') return `${it.key} is in review: its fix waits for a merge. ${leave}`;
    const other = this.store.sessionsForItem(it.id, 'work').find((x) => x.id !== s.id && !FINAL_STATUSES.includes(x.status));
    if (other) return `${it.key} is in session #${other.id}, which is not finished. ${leave}`;
    // no session holds it: the owner works on it by hand
    if (it.status === 'in_progress') return `${it.key} is being worked on elsewhere. ${leave}`;
    for (const o of this.store.liveOrchestrations()) {
      const open = (x: OrchestrationStep) => x.state !== 'done' && x.state !== 'skipped' && x.child_session_id !== s.id;
      const step = o.steps.find((x) => x.item_ids.includes(it.id) && open(x));
      if (step) return `${it.key} is planned in step ${step.position} ("${step.title}") of orchestration #${o.session_id}. ${leave}`;
      // a change of the plan that waits for the owner: its new steps, and items it adds to open ones
      const proposed = o.proposal?.steps.find((x) => x.item_keys.some((k) => k.toUpperCase() === it.key) && (x.id === undefined || o.steps.some((y) => y.id === x.id && open(y))));
      if (proposed) return `${it.key} is planned in the proposed step "${proposed.title}" of orchestration #${o.session_id}. ${leave}`;
    }
    return null;
  }

  /**
   * Give back an item a batch could not work on (DISP-275): out of `s`'s batch, back to the status it had
   * before (todo when it was already being worked on), with the reason as a comment for the next session.
   * `by`: the session that asks, `s` itself or its orchestrator.
   */
  releaseFromBatch(s: Session, it: Item, reason: string, by: Session, to?: ItemStatus) {
    reason = reason.trim();
    if (!reason) throw new Error('Give the reason: the blocker, and what you saw.');
    if (to !== undefined && !RELEASE_TO.includes(to)) throw new Error(`A released item goes to ${RELEASE_TO.join(', ')}, not ${to}.`);
    if (!s.item_ids.includes(it.id)) throw new Error(`${it.key} is not in the batch of session #${s.id}.`);
    if (it.status === 'done' || it.status === 'canceled') throw new Error(`${it.key} is ${it.status}: a closed item is not released.`);
    assertWritable(this.store, it.project_id);
    const prev = this.store.removeSessionItem(s.id, it.id);
    const status = to ?? (prev && ['triage', 'backlog', 'todo', 'hold'].includes(prev) ? prev : 'todo');
    this.store.addComment(it.id, 'claude', `Released from session #${s.id}${by.id === s.id ? '' : ` by orchestration #${by.id}`}: ${reason}`, by.id);
    const item = this.store.updateItem(it.id, { status });
    this.bus.emit({ t: 'item', item });
    this.addEvent(s.id, { kind: 'system', text: `Released ${it.key} from this batch: ${reason}` });
    this.emitSession(this.store.session(s.id)!);
    return { released: it.key, status, batch: this.store.itemsByIds(this.store.session(s.id)!.item_ids).map((i) => i.key) };
  }

  /** A project's open items, one line each (the agents' list_items). */
  listItems(project: Project, p: Record<string, unknown>) {
    const status = Array.isArray(p.status) ? (p.status as string[]) : OPEN_ITEM_STATUSES;
    return this.store.items(project.id, { type: p.type as string | undefined, status }).map((i) => ({
      key: i.key, id: i.id, type: i.type, title: i.title, status: i.status,
      importance: project.importance_scale[i.importance - 1], effort: i.effort === null ? null : project.effort_scale[i.effort],
      // comments hold decisions and open points: read the item with get_item when it has any
      comments: this.store.comments(i.id).length,
    }));
  }

  /**
   * A planner or discussion chat reaches another project (DISP-55). It runs only with the owner's
   * approval of exactly this request (`approval`: the local id of the answered input), once.
   */
  private crossProject(s: Session, p: Record<string, unknown>) {
    if (!((s.kind === 'planner' && !s.schedule_id) || s.kind === 'discuss')) throw new Error('Only planner and discussion chats reach other projects.');
    const input = this.store.inputs(s.id).find((i) => i.local_id === String(p.approval ?? ''));
    const asked = input?.payload.kind === 'cross_project' ? input.payload : null;
    if (!input || !asked) throw new Error('No approval for this request: ask the owner first.');
    if (input.answer?.kind !== 'cross_project' || !input.answer.approve) throw new Error('The owner did not approve this request.');
    const fields = ['action', 'project_key', 'query', 'key', 'body'] as const;
    if (fields.some((f) => (asked[f] ?? null) !== (p[f] ?? null))) throw new Error('The request is not the one the owner approved.');
    const own = this.store.project(s.project_id!)!;
    const project = this.store.projectByKey(asked.project_key);
    if (!project) throw new Error(`No project ${asked.project_key}`);
    if (project.id === own.id) throw new Error(`${own.key} is this chat's own project: use list_items and get_item.`);
    // stored: a restart does not make it valid again (DISP-179)
    if (!this.store.useInput(input.id)) throw new Error('This approval was already used: ask again.');
    const scaled = (i: Item) => ({
      key: i.key, type: i.type, title: i.title, status: i.status,
      importance: project.importance_scale[i.importance - 1], effort: i.effort === null ? null : project.effort_scale[i.effort],
      tags: i.labels, modules: i.modules,
    });
    switch (asked.action) {
      case 'search': {
        const terms = searchTerms(asked.query ?? '');
        if (!terms.length) throw new Error('Give words to search for.');
        const hits = this.store.items(project.id).filter((i) => {
          const text = [i.key, i.title, i.body_md, ...i.labels, ...i.modules].join(' ').toLowerCase();
          return terms.every((t) => text.includes(t));
        });
        this.addEvent(s.id, { kind: 'system', text: `Searched ${project.key} for "${asked.query}" (approved): ${hits.length} item${hits.length === 1 ? '' : 's'}` });
        return {
          project: project.key, query: asked.query, total: hits.length,
          items: hits.slice(0, CROSS_SEARCH_MAX).map((i) => ({ ...scaled(i), excerpt: snippetOf(i.body_md, terms) })),
        };
      }
      case 'read': {
        const it = this.itemByKey(asked.key, project);
        this.addEvent(s.id, { kind: 'system', text: `Read ${it.key} (approved)` });
        // images stay out: view_image reaches only the chat's own project
        return { ...scaled(it), body_md: it.body_md, comments: this.store.comments(it.id).map((c) => ({ author: c.author, created_at: c.created_at, body_md: c.body_md })) };
      }
      case 'comment': {
        const it = this.itemByKey(asked.key, project);
        assertWritable(this.store, project);
        const c = this.store.addComment(it.id, 'claude', asked.body ?? '', s.id);
        this.bus.emit({ t: 'item', item: this.store.item(it.id)! });
        this.addEvent(s.id, { kind: 'system', text: `Commented on ${it.key} (approved)` });
        return { commented: it.key, comment_id: c.id };
      }
    }
  }

  /**
   * A work session or a scheduled run files an item into a neighbour of its project (DISP-126): only
   * one the owner linked, never the other way round. It lands in triage there, for the owner to
   * review, linked to this session. The neighbour's own rules for agents come back first, once.
   */
  private async createNeighbourItem(s: Session, own: Project, p: Record<string, unknown>) {
    if (!(s.kind === 'work' || (s.kind === 'planner' && s.schedule_id))) throw new Error(`Only work sessions and scheduled runs file items into other projects.`);
    const key = String(p.project_key).trim().toUpperCase();
    const allowed = this.store.neighbours(own.id);
    const target = allowed.find((n) => n.key === key);
    if (!target) {
      throw new Error(`${key} is not a neighbour of ${own.key}: ${allowed.length ? `you may file into ${allowed.map((n) => n.key).join(', ')}` : 'it has none'}. File it here and say in the description which project it belongs to.`);
    }
    assertWritable(this.store, target);
    const seen = `${s.id}:${target.id}`;
    if (!this.neighbourRulesShown.has(seen)) {
      // a read that failed throws, and the rules are shown on the next try (DISP-239 #27)
      const rules = await this.rules(target);
      this.neighbourRulesShown.add(seen);
      if (rules) {
        throw new Error([
          `Nothing created yet. ${target.key} has its own instructions for agents (below). Apply what they say about items (type, required ids or fields, naming, language) and call create_item again.`,
          '',
          rules,
        ].join('\n'));
      }
    }
    const { project_key: _k, ...fields } = p;
    const parsed = proposedItemSchema.parse(fields);
    const item = this.store.createItem(target.id, {
      ...parsed, status: 'triage', source_id: this.agentSource(s, target.id).id, labels: parsed.labels ?? [], modules: parsed.modules ?? [],
    });
    this.bus.emit({ t: 'item', item });
    this.addEvent(s.id, { kind: 'system', text: `Filed ${item.key} in project ${target.key}` });
    return { key: item.key, id: item.id, project: target.key, status: item.status };
  }

  /** An item by key: in `project`, or (null: the assistant) in any project. */
  private itemByKey(key: unknown, project: Project | null) {
    const k = String(key ?? '').toUpperCase();
    const m = k.match(/^([A-Z][A-Z0-9]*)-(\d+)$/);
    // in its own project an agent may give the number alone ("42") or the key
    if (project && m && m[1] !== project.key) throw new Error(`${k} is not in project ${project.key}. Planner and discussion chats read other projects with read_other_item, after the owner approves.`);
    const it = project
      ? this.store.itemByNumber(project.id, Number(k.split('-').pop()))
      : m ? (() => { const p = this.store.projectByKey(m[1]); return p && this.store.itemByNumber(p.id, Number(m[2])); })() : undefined;
    if (!it) throw new Error(`No item ${k}${project ? ` in project ${project.key}` : ''}`);
    return it;
  }

  /** Reading items, their images, and commenting: for agents in their project, the assistant in any. */
  async itemRpc(s: Session, method: 'get_item' | 'get_image' | 'add_comment', p: Record<string, unknown>, project: Project | null) {
    switch (method) {
      case 'get_item': {
        const it = this.itemByKey(p.key, project);
        const images = this.store.itemImages(it.id).map((i) => ({ id: i.id, name: i.name, author: i.author, comment_id: i.comment_id }));
        return { ...it, comments: this.store.comments(it.id), source: it.source_id ? this.store.source(it.source_id) : null, images };
      }
      case 'get_image': {
        const img = this.store.itemImage(Number(p.id));
        if (!img || (project && this.store.item(img.item_id)?.project_id !== project.id)) throw new Error(`No image ${String(p.id)}${project ? ` in project ${project.key}` : ''}`);
        const data = await this.attachments?.readItemImage(img.item_id, img.file);
        if (!data) throw new Error('The image file is missing');
        return { name: img.name, mime: img.mime, data: data.toString('base64') };
      }
      case 'add_comment': {
        const it = this.itemByKey(p.key, project);
        assertWritable(this.store, it.project_id);
        const c = this.store.addComment(it.id, 'claude', String(p.body ?? ''), s.id);
        this.bus.emit({ t: 'item', item: this.store.item(it.id)! });
        return c;
      }
    }
  }

  /**
   * Put an image the owner pasted into this chat on an item (DISP-34), or an image file from the
   * session checkout (DISP-74: the worker checked the path and sends the bytes; the type and size
   * are checked again here). A work or planning session reaches the items of its project; the
   * assistant those of any project.
   */
  private async attachChatImage(s: Session, p: Record<string, unknown>) {
    if (s.kind === 'discuss' || s.kind === 'release') throw new Error(`A ${s.kind === 'discuss' ? 'discussion' : 'release session'} cannot attach images.`);
    const path = p.path === undefined ? null : String(p.path).trim();
    const file = path ?? String(p.image ?? '').replace(/^\[pasted image (.*)\]$/, '$1').trim();
    const img = path !== null ? checkoutImageData(path, p.data) : CHAT_IMAGE_FILE.test(file) ? await this.attachments?.read(s.id, file) : null;
    if (!img) throw new Error(`No pasted image ${file} in this chat. Use the name from its "[pasted image …]" marker.`);
    const item = this.itemByKey(p.key, s.kind === 'assistant' ? null : this.store.project(s.project_id!)!);
    assertWritable(this.store, item.project_id);
    const commentId = p.comment_id ? Number(p.comment_id) : null;
    if (commentId !== null && !this.store.comments(item.id).some((c) => c.id === commentId)) throw new Error(`Comment ${commentId} is not on ${item.key}`);
    const saved = this.attachments!.saveItemImage(item.id, img.data)!;
    const fallback = path !== null ? path.split('/').pop()! : `pasted.${file.split('.').pop()}`;
    const name = String(p.name ?? '').replace(/[/\\\0]/g, '').trim().slice(0, 120) || fallback.replace(/[\\\0]/g, '').slice(0, 120);
    const { file: _f, ...added } = this.store.addItemImage({ item_id: item.id, comment_id: commentId, name, file: saved.file, mime: saved.mime, size: img.data.length, author: 'claude' });
    // the item's activity says where a file came from, so the owner can find it (DISP-74)
    if (path !== null) this.store.addComment(item.id, 'claude', `Attached the image \`${name}\` from the file \`${path}\` in the session checkout.`, s.id);
    this.bus.emit({ t: 'item', item: this.store.item(item.id)! });
    this.addEvent(s.id, { kind: 'system', text: path !== null ? `Attached ${path} from the checkout to ${item.key}.` : `Attached a pasted image to ${item.key}.` });
    return { attached: added.id, item: item.key, name };
  }

  /** Show a proposal card in the session's transcript. */
  propose(s: Session, raw: unknown): string {
    const parsed = proposalSchema.parse(raw);
    if (parsed.type === 'item_update') return this.proposeItemUpdate(s, parsed);
    const proposal = parsed;
    const schedule = proposal.type === 'batch' && s.kind === 'planner' && s.schedule_id ? this.store.schedule(s.schedule_id) : undefined;
    if (proposal.type === 'batch' && schedule) return this.startScheduledBatch(s, schedule, proposal);
    if (proposal.type === 'items' && !proposal.source_id) proposal.source_id = s.source_id;
    const seq = this.addEvent(s.id, { kind: 'proposal', proposal })?.seq;
    if (seq) this.closeOlderProposals(s.id, seq, 'Replaced by a newer proposal below');
    const what = proposal.type === 'items' ? (proposal.report ? `report "${proposal.report.title}"` : `${proposal.items.length} items`) : proposal.type === 'planner' ? `planning chat for ${proposal.project_key}` : proposal.title;
    // the push goes out when the turn ends, with the explanation (one notice, not two)
    this.proposalNotice.set(s.id, what);
    if (s.schedule_id) return 'The report is shown to the owner as a card in this session, where they tick what becomes work. End with your summary.';
    return 'The proposal will be shown to the owner as a card below your reply, once your turn ends. Now explain it briefly: what is in it and why. Then stop and wait for their reply.';
  }

  /** Discuss: show a suggested change to an item as a card; nothing changes until the owner applies it. */
  private proposeItemUpdate(s: Session, p: ItemUpdateProposal): string {
    const project = this.store.project(s.project_id!)!;
    const it = this.itemByKey(p.key, project);
    const { changes, comment } = this.itemChanges(project, it, p);
    const before: ItemChanges = {};
    for (const k of Object.keys(changes) as (keyof ItemChanges)[]) {
      const field = k === 'type' ? it.type : it[k as keyof typeof it];
      (before as Record<string, unknown>)[k] = field;
    }
    this.addEvent(s.id, { kind: 'proposal', proposal: { type: 'item_update', item_id: it.id, item_key: it.key, changes, before, comment, reason: p.reason } });
    return 'The change is shown to the owner as a card with Apply and Dismiss, below your reply. Nothing has changed yet. Say in one or two sentences what you propose and why, then stop.';
  }

  /**
   * An agent changes an item itself. A scheduled run and an orchestrator triage (e.g. the scope
   * says so); they cannot take an item off hold, nor close one: SCHEDULED_SET. The title and the
   * description change only when the project allows it (agents_edit_items, DISP-93): then also
   * from a work session, which changes nothing else. `afterStep`: an orchestrator's line on the
   * done step of its plan that worked on the item; then it may also close it or put it in review,
   * and the line goes on the item with its comment (DISP-98).
   */
  agentItemUpdate(s: Session, project: Project, it: Item, raw: Record<string, unknown>, afterStep?: string) {
    const triages = (s.kind === 'planner' && !!s.schedule_id) || s.kind === 'orchestrator';
    const off = `Project ${project.key} does not let agents change the title or description of its items: the owner switches that on in the project's settings ("Agents may edit item titles and descriptions"). Add a comment with the text you propose instead.`;
    if (!triages) {
      if (s.kind !== 'work') throw new Error('Only a work session, a scheduled planner run or an orchestrator changes items directly.');
      if (!project.agents_edit_items) throw new Error(off);
      const other = Object.keys(raw).filter((k) => raw[k] !== undefined && !['key', 'title', 'body_md', 'comment'].includes(k));
      if (other.length) throw new Error(`A work session changes only the title and the description of an item (with a comment), not: ${other.join(', ')}.`);
    }
    const p = proposalSchema.parse({ ...raw, type: 'item_update', key: it.key }) as ItemUpdateProposal;
    if ((p.title !== undefined || p.body_md !== undefined) && !project.agents_edit_items) throw new Error(off);
    const { changes, comment: said } = this.itemChanges(project, it, p);
    const closes = afterStep !== undefined && changes.status !== undefined;
    if (changes.status !== undefined) {
      if (it.status === 'hold') throw new Error(`${it.key} is on hold: only the owner takes an item off hold.`);
      const may = closes ? [...SCHEDULED_SET, 'in_review', 'done'] : SCHEDULED_SET;
      if (!may.includes(changes.status)) throw new Error(`${s.kind === 'orchestrator' ? 'An orchestrator' : 'A scheduled run'} cannot set an item to ${changes.status} (it may set: ${may.join(', ')}).`);
    }
    const comment = closes ? [afterStep, said].filter(Boolean).join('\n\n') : said;
    const patch = itemPatch.parse(changes);
    const updated = Object.keys(patch).length ? this.store.updateItem(it.id, patch) : it;
    if (comment) this.store.addComment(it.id, 'claude', comment, s.id);
    this.bus.emit({ t: 'item', item: updated });
    const what = [...Object.keys(patch).map((k) => (k === 'labels' ? 'tags' : k)), comment ? 'comment' : ''].filter(Boolean);
    this.addEvent(s.id, { kind: 'system', text: `Updated ${it.key}: ${what.join(', ')}` });
    return { key: updated.key, title: updated.title, status: updated.status, importance: project.importance_scale[updated.importance - 1], effort: updated.effort === null ? null : project.effort_scale[updated.effort], tags: updated.labels, modules: updated.modules };
  }

  /** The changes an item_update asks for, checked against the project's scales. */
  private itemChanges(project: Project, it: Item, p: ItemUpdateProposal): { changes: ItemChanges; comment: string | null } {
    const scaleIndex = (scale: string[], v: number | string, offset: number) => {
      const byLabel = scale.findIndex((l) => l.toLowerCase() === String(v).toLowerCase());
      if (byLabel >= 0) return byLabel + offset;
      const n = Number(v);
      if (Number.isInteger(n) && n - offset >= 0 && n - offset < scale.length) return n;
      throw new Error(`"${v}" is not on the project's scale: ${scale.join(', ')}`);
    };
    const changes: ItemChanges = {};
    if (p.title !== undefined && p.title !== it.title) changes.title = p.title;
    if (p.body_md !== undefined && p.body_md !== it.body_md) changes.body_md = p.body_md;
    if (p.item_type !== undefined && p.item_type !== it.type) changes.type = p.item_type;
    if (p.status !== undefined && p.status !== it.status) changes.status = p.status;
    if (p.importance !== undefined) {
      const v = scaleIndex(project.importance_scale, p.importance, 1);
      if (v !== it.importance) changes.importance = v;
    }
    if (p.effort !== undefined) {
      const v = p.effort === null || p.effort === '' ? null : scaleIndex(project.effort_scale, p.effort, 0);
      if (v !== it.effort) changes.effort = v;
    }
    const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
    if (p.tags !== undefined && !same(p.tags, it.labels)) changes.labels = p.tags;
    if (p.modules !== undefined && !same(p.modules, it.modules)) changes.modules = p.modules;
    const comment = p.comment?.trim() || null;
    if (!Object.keys(changes).length && !comment) throw new Error('Nothing to change: every value is already as proposed.');
    return { changes, comment };
  }

  /** The owner applied a suggested item change from a Discuss chat. */
  applyItemUpdate(sessionId: number, eventId: number) {
    const ev = this.store.events(sessionId).find((e) => e.id === eventId);
    if (!ev || ev.body.kind !== 'proposal' || ev.body.proposal.type !== 'item_update') throw new SessionError('Unknown proposal', 404);
    const ref = { session_id: sessionId, event_id: eventId };
    this.assertProposalOpen(ref);
    const p = ev.body.proposal;
    const it = this.store.item(p.item_id);
    if (!it) throw new SessionError('The item was deleted.', 404);
    const patch = itemPatch.parse(p.changes);
    const updated = Object.keys(patch).length ? this.store.updateItem(it.id, patch) : it;
    if (p.comment) this.store.addComment(it.id, 'claude', p.comment, sessionId);
    this.bus.emit({ t: 'item', item: updated });
    const parts = [Object.keys(patch).length ? `${Object.keys(patch).length} change${Object.keys(patch).length === 1 ? '' : 's'}` : '', p.comment ? 'a comment' : ''].filter(Boolean);
    this.markProposalDone(ref, `Applied to ${it.key}: ${parts.join(' and ')}`);
    return updated;
  }

  // ---------- internals ----------

  private reposOf(s: Session) {
    if (s.kind === 'orchestrator') {
      // read-only checkouts of every project it spans; a local repo only where this worker has an ok copy
      return orchestratorCheckouts(this.store, this.orchestrationOf?.(s)?.repos ?? [], s.worker_id);
    }
    if (s.kind === 'plan') return this.plans?.repos(s) ?? [];
    const repos = s.project_id ? this.store.repos(s.project_id) : [];
    // a release works on its one repo
    const own = s.release ? repos.filter((r) => r.id === s.release!.repo_id) : repos;
    // same test as auto-merge's checksMayStart: a repo whose PRs had checks runs CI on this one too
    return own.map((r) => (this.store.prs({ repo_id: r.id }).some((p) => p.ci_state !== null && p.ci_state !== 'none') ? { ...r, ci: true } : r));
  }

  /**
   * Start queued sessions while their workers have free slots (each worker's MAX_CONCURRENT_SESSIONS). `now` runs alongside
   * whatever is running; `after` also waits until earlier work in the same project has stopped
   * working (finished its turn, or ended).
   */
  /** Work sessions whose turn just ended and whose branches are being checked and auto-merged. */
  private settling = new Set<number>();

  /** How many finished turns are being checked and merged now. */
  settlingCount() {
    return this.settling.size;
  }

  /**
   * Dispatch updates itself (DISP-112). `hold`: the server is about to stop for its update, so
   * nothing starts; the text is why each queued session waits. `updating`: workers that are about
   * to stop for theirs, still connected for a moment: as if they were away.
   */
  hold: string | null = null;
  private updating = new Set<number>();

  holdWorker(workerId: number, on: boolean) {
    if (on) this.updating.add(workerId);
    else this.updating.delete(workerId);
  }

  /**
   * A message to this session now would be cut off by an update, or go to a worker that cannot run a
   * planning session (it would take it for a work session): it waits, as for a worker that is away.
   */
  private held(s: Session) {
    return !!this.hold || !!this.unfit(s) || (s.worker_id != null && this.updating.has(s.worker_id));
  }

  /**
   * Why a queued "after" batch cannot start yet, or null. It waits until each earlier batch in its
   * project is settled: not working, and (with auto-merge) its branches merged, so it starts from
   * the main branch with that work in it. A batch whose auto-merge stopped holds the queue too.
   */
  waitingFor(next: Session): string | null {
    for (const e of this.store.earlierWork(next, [...this.settling])) {
      const name = `#${e.id} ${e.title.length > 40 ? `${e.title.slice(0, 40)}…` : e.title}`;
      if (['queued', 'running', 'waiting_input'].includes(e.status)) return `Waiting for ${name} to finish`;
      if (e.options.auto_merge === 'off') continue;
      if (this.settling.has(e.id)) return `Waiting for ${name} to merge`;
      const open = e.open_prs;
      if (!open.length) continue;
      const stuck = open.find((p) => p.blocked || p.mergeable === false);
      return stuck ? `Waiting for ${name} to merge: ${stuck.blocked ?? 'it has merge conflicts'}` : `Waiting for ${name} to merge`;
    }
    return null;
  }

  /** Sessions already told about (push) that they wait for their worker. */
  private toldWaiting = new Set<number>();
  /** Sessions already told (push) that they wait for their user to connect GitHub. */
  private toldGithub = new Set<number>();
  /** A worker away for less than this (a restart, a short sleep) is not worth a push. */
  workerGraceMs = 2 * 60_000;
  private timers = new Set<NodeJS.Timeout>();

  /** The server closes: no timer may touch the store after that. */
  stop() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
  /** When each worker went away (workers never seen since the server started count from then). */
  private awaySince = new Map<number, number>();
  private readonly startedAt = Date.now();

  /**
   * Start what can start. Each session waits for its own worker (connected, and with a free slot
   * as the worker reports it); one that cannot start never holds up the others. Chats take no slot.
   */
  dispatch() {
    for (const next of this.store.queued()) {
      const wait = (reason: string) => {
        if (next.waiting_reason !== reason) this.emitSession(this.store.updateSession(next.id, { waiting_reason: reason }));
      };
      // its starter was taken off AUTH_USERS (DISP-195): it may never start, so it fails with the reason instead of waiting
      const removed = this.removedStarter(next.started_by);
      if (removed) {
        this.addEvent(next.id, { kind: 'error', text: removed.message });
        this.setStatus(next.id, 'failed', { ended_at: new Date().toISOString(), waiting_reason: null, paused: false });
        this.notify(next, 'sessions.dispatch', `${next.project_key ?? 'Dispatch'}: session failed`, removed.message, `failed-${next.id}`, 'routine');
        continue;
      }
      if (next.paused) {
        wait('Paused');
        continue;
      }
      // a disabled project (DISP-59): its queued sessions wait until it is enabled
      const owner = next.project_id ? this.store.project(next.project_id) : undefined;
      if (owner?.disabled) {
        wait(disabledMessage(owner));
        continue;
      }
      if (this.hold) {
        wait(this.hold);
        continue;
      }
      // an "after" batch first waits for the earlier batch, wherever that runs
      if (next.kind === 'work' && next.options.start === 'after') {
        const reason = this.waitingFor(next);
        if (reason) {
          wait(reason);
          continue;
        }
      }
      const link = this.hub.link(next.worker_id);
      const name = this.workers.get(next.worker_id ?? -1)?.name ?? 'unknown';
      if (!link) {
        wait(`Waiting for worker ${name}`);
        const away = Date.now() - (this.awaySince.get(next.worker_id ?? -1) ?? this.startedAt);
        if (!this.toldWaiting.has(next.id) && away >= this.workerGraceMs) {
          this.toldWaiting.add(next.id);
          this.notify(next, 'sessions.workerWait', `${next.project_key ?? 'Dispatch'}: waiting for worker ${name}`, `"${next.title}" starts when ${name} connects.`, `worker-wait-${next.id}`);
        }
        continue;
      }
      // it restarts for its update (DISP-112): what starts now would be cut off
      if (this.updating.has(link.workerId)) {
        wait(`Waiting for worker ${name} (updating)`);
        continue;
      }
      // an older worker would run it as a plain work session, with GitHub access
      const unfit = this.unfit(next);
      if (unfit) {
        wait(unfit);
        continue;
      }
      const chat = CHAT_KINDS.includes(next.kind);
      if (!chat) {
        if (link.facts && link.facts.free_slots === 0) {
          wait(`Waiting for worker ${name} (busy)`);
          continue;
        }
      }
      // as whom it acts on GitHub, now: a user may have disconnected since, or not connected yet
      const identity = this.identityOf(next);
      if (isRefusal(identity)) {
        wait(`Needs GitHub: ${identity.message}`);
        if (!this.toldGithub.has(next.id)) {
          this.toldGithub.add(next.id);
          this.notify(next, 'sessions.githubWait', `${next.project_key ?? 'Dispatch'}: needs GitHub`, identity.message, `github-wait-${next.id}`);
        }
        continue;
      }
      this.toldGithub.delete(next.id);
      // a repo that requires signed commits (DISP-282): never on a worker that said it cannot sign there
      const signing = this.signingWait(next, `Worker ${name}`, link.facts);
      if (signing) {
        wait(signing.reason);
        if (signing.tell && !this.toldSigning.has(next.id)) {
          this.toldSigning.add(next.id);
          this.notify(next, 'sessions.signingWait', `${next.project_key ?? 'Dispatch'}: the worker cannot sign commits`, signing.reason, `signing-wait-${next.id}`);
        }
        continue;
      }
      this.toldSigning.delete(next.id);
      // a conversation that already exists continues: with the owner's waiting reply, or a note
      const note = next.sdk_session_id && !next.pending_prompt ? RESUME_NOTE : null;
      const prompt = next.pending_prompt ?? note ?? next.initial_prompt;
      this.sendTurn(next.worker_id, { t: 'start', spec: this.spec(next, prompt, next.sdk_session_id, note, identity) });
      // until the worker reports again, count the slot as taken
      if (!chat && link.facts && link.facts.free_slots > 0) link.facts.free_slots--;
      this.toldWaiting.delete(next.id);
      // a waiting reply (pending_prompt) is kept until the worker says it runs: a refused start keeps it
      this.setStatus(next.id, 'running', { waiting_reason: null });
    }
  }

  /** Hold a queued session: it does not start until resumed. */
  pause(sessionId: number) {
    const s = this.mustGet(sessionId);
    if (s.status !== 'queued') throw new SessionError('Only a waiting session can be paused.');
    this.setStatus(s.id, 'queued', { paused: true, waiting_reason: 'Paused' });
    return this.store.session(s.id)!;
  }

  resume(sessionId: number) {
    const s = this.mustGet(sessionId);
    if (!s.paused) throw new SessionError('This session is not paused.');
    this.setStatus(s.id, s.status, { paused: false, waiting_reason: null });
    this.dispatch();
    return this.store.session(s.id)!;
  }

  /** "Start anyway": a queued batch stops waiting for earlier ones. */
  startNow(sessionId: number) {
    const s = this.mustGet(sessionId);
    if (s.status !== 'queued') throw new SessionError('Only a queued session can be started.');
    this.store.updateSession(s.id, { options: { ...s.options, start: 'now' } });
    this.addEvent(s.id, { kind: 'system', text: 'Started without waiting for the earlier batches.' });
    this.dispatch();
    return this.store.session(s.id)!;
  }

  /**
   * Called when a work session finishes a turn (app.ts wires it to the GitHub sync). Resolves true
   * if the owner was already told something about this turn (auto-merge result).
   */
  onWorkIdle: ((s: Session) => Promise<boolean>) | null = null;

  /**
   * A batch whose turn ended with no pull request, and whose worker found nothing changed in its
   * checkouts (an investigation, a check): no merge will close its items, so they go to in review
   * with its result, and the owner sets them to done (DISP-274). Nothing is closed on the agent's word.
   */
  /**
   * A batch that ends with no changes to the repos (DISP-290): as the agent asked with end_session, or
   * done when a scheduled run's batch stops. Done: its items go to review with its result (DISP-274).
   * Aborted: they go back to the status they had, with the reason.
   */
  private endWithoutChanges(sessionId: number, end: { outcome: 'done' | 'aborted'; reason: string }) {
    const s = this.mustGet(sessionId);
    this.addEvent(s.id, { kind: 'system', text: `Ended as ${end.outcome} with no changes to the repos${end.reason ? `: ${end.reason}` : ''}` });
    if (end.outcome === 'done') this.reviewWithoutChanges(s.id);
    else for (const it of this.store.itemsByIds(s.item_ids)) if (it.status === 'in_progress') this.releaseFromBatch(s, it, end.reason, s);
    this.finish(s.id, end.outcome === 'done' ? 'completed' : 'stopped');
  }

  private reviewWithoutChanges(sessionId: number) {
    const s = this.store.session(sessionId);
    // a new turn started, or the session ended, while GitHub was asked
    if (!s || s.status !== 'idle' || this.store.prs({ session_id: s.id }).length) return;
    const result = this.store.events(s.id).findLast((e) => e.body.kind === 'assistant');
    const said = result?.body.kind === 'assistant' ? result.body.text.trim().slice(0, 8000) : '';
    const comment = `[Session #${s.id}](/s/${s.id}) ended with no changes to the repos, so there is nothing to merge. Set this item to done if the result is what you wanted.${said ? `\n\nIts result:\n\n${said}` : ''}`;
    for (const it of this.store.itemsByIds(s.item_ids)) {
      if (it.status !== 'in_progress' && it.status !== 'in_review') continue;
      this.store.addComment(it.id, 'claude', comment, s.id);
      this.bus.emit({ t: 'item', item: it.status === 'in_review' ? this.store.item(it.id)! : this.store.updateItem(it.id, { status: 'in_review' }) });
    }
  }

  /**
   * A step's batch asks something (app.ts wires it to the orchestration). True: its orchestrator
   * has the question now, and the owner is not told unless it comes back to them.
   */
  delegateInput: ((s: Session, input: PendingInput) => boolean) | null = null;

  /** The push that says a session asks its owner something. */
  tellOwnerInput(s: Session, input: PendingInput) {
    const p = input.payload;
    const what = p.kind === 'plan_approval' ? 'approve plan?' : p.kind === 'cross_project' ? (p.action === 'transcript' ? `read session #${p.session_id}?` : `approve access to ${p.project_key}?`) : 'question';
    this.notify(s, 'sessions.input', `${pushName(s)}: ${what}`, inputReason(p), `input-${input.id}`);
  }

  /** A question its orchestrator had is the owner's now: the session says what it waits for, and they are told. */
  inputBackToOwner(inputId: number) {
    const input = this.store.input(inputId);
    const s = input && this.store.session(input.session_id);
    if (!input || !s) return;
    this.bus.emit({ t: 'input', input });
    if (s.status === 'waiting_input') this.emitSession(this.store.updateSession(s.id, { waiting_reason: inputReason(input.payload) }));
    this.tellOwnerInput(s, input);
  }

  /** An orchestrator session's turn ended (app.ts wires it to the orchestration). */
  onOrchestratorIdle: ((s: Session) => void) | null = null;

  /**
   * A repo's deploy after a session's merge finished (app.ts wires it to the orchestration). True:
   * the session is a step's batch and its orchestration tells the result, so no notice goes out here.
   */
  onDeployed: ((s: Session, repo: Repo, ok: boolean) => boolean | void) | null = null;

  /** A work session's check before its turn is reported done (app.ts wires it to the check runs, DISP-15). */
  onTurnCheck: ((s: Session, repo: Repo, msg: Extract<WorkerEvent, { t: 'session_check' }>) => void) | null = null;

  /** A session ended (stopped, completed, failed): its turn checks are off the page, whatever the worker still says. */
  onTurnChecksEnded: ((sessionId: number) => void) | null = null;

  /**
   * What the worker needs to run the session. A session that acts as its user gets their GitHub
   * credential (`github`) and no env account; one that may not act on GitHub now is refused
   * (SessionError with the link to connect). `identity`: already resolved by the caller.
   */
  /** A session's source; its folder only for a session on the worker that folder is on (DISP-174). */
  private sourceFor(s: Session): Source | null {
    const source = s.source_id ? this.store.source(s.source_id) ?? null : null;
    return source && source.base_dir_worker_id !== s.worker_id ? { ...source, base_dir: null } : source;
  }

  spec(s: Session, prompt: string, resume: string | null, resumeNote: string | null, identity: GithubIdentity | IdentityRefusal | null = this.identityOf(s)): StartSpec {
    const project = s.project_id ? this.store.project(s.project_id) : undefined;
    const schedule = s.kind === 'planner' && s.schedule_id ? this.store.schedule(s.schedule_id) : undefined;
    const orchestration = s.kind === 'orchestrator' ? this.orchestrationOf?.(s) ?? null : null;
    const planFirst = s.kind === 'plan' ? this.store.planProjects(s.id)[0] : undefined;
    // the Assistant chat's model, as its owner picks it now (DISP-298): each message goes with the latest choice
    const chatModel = s.kind === 'assistant' ? getChatModel(this.store.db, s.started_by) : 'default';
    if (isRefusal(identity)) throw refusalError(identity);
    const user = identity?.source === 'user' ? identity : null;
    // the PR views say whose account it acted as (Phase 6)
    const login = user?.login ?? null;
    if (s.github_login !== login) this.store.updateSession(s.id, { github_login: login });
    return {
      session_id: s.id,
      kind: s.kind,
      project_key: project?.key ?? '',
      project_name: project?.name ?? '',
      importance_scale: project?.importance_scale ?? [],
      effort_scale: project?.effort_scale ?? [],
      title: s.title,
      branch: s.branch,
      repos: this.reposOf(s),
      items: this.store.itemsByIds(s.item_ids).map((i) => ({
        ...i,
        image_count: this.store.itemImages(i.id).length,
        comments: this.store.comments(i.id).map((c) => ({ author: c.author, body_md: c.body_md, created_at: c.created_at })),
      })),
      source: this.sourceFor(s),
      prompt: prompt || 'Work on the items in your instructions.',
      force_plan: s.force_plan,
      // 'default' is the server's default model and effort, so a worker always gets a named model
      // (DISP-117); an orchestrator stored with a model it may not run on (an old Haiku) runs on that too
      options: withModelDefaults(s.kind === 'orchestrator' || s.kind === 'plan' ? { ...s.options, model: orchestratorModel(s.options.model) } : s.options, getModelDefaults(this.store.db)),
      claude_account: s.claude_account,
      github_account: user ? null : (project ?? orchestration?.first ?? planFirst)?.github_account ?? null,
      ...(user ? { github: { token: user.token, login: user.login, git_name: user.git_name, git_email: user.git_email } } : {}),
      resume,
      resume_note: resumeNote,
      ...(s.kind === 'planner' ? { workers: this.plannerWorkers(s.started_by), placement_md: project?.placement_md ?? '' } : {}),
      ...(project && (s.kind === 'work' || schedule) && project.neighbours.length
        ? { neighbours: this.store.neighbours(project.id).filter((n) => !n.disabled).map((n) => ({ key: n.key, name: n.name, importance_scale: n.importance_scale, effort_scale: n.effort_scale })) }
        : {}),
      ...(project?.agents_edit_items || orchestration?.spec.projects.some((p) => p.agents_edit_items) ? { agents_edit_items: true } : {}),
      ...(schedule ? { schedule: { name: schedule.name, scope_md: schedule.scope_md, max_batches: schedule.max_batches } } : {}),
      ...(schedule && s.run_kind ? { run: this.runSpec(s, schedule) } : {}),
      ...(s.release ? { release: s.release } : {}),
      ...(chatModel !== 'default' ? { chat_model: chatModel } : {}),
      ...(s.github_check ? { github_check: true } : {}),
      ...(this.signedRepos(s)?.length ? { signed_repos: this.signedRepos(s) } : {}),
      ...(orchestration ? { orchestration: orchestration.spec } : {}),
      ...(s.kind === 'plan' && this.plans ? { plan: this.plans.spec(s) } : {}),
    };
  }

  /** A run's part of the spec (DISP-296): its kind's brief, as the file says now, and its repos. */
  private runSpec(s: Session, schedule: Schedule): NonNullable<StartSpec['run']> {
    const kind = runKind(s.run_kind!);
    return { kind: kind.id, title: kind.title, brief: kind.brief, repos: this.runRepoList(s).map((r) => `${r.github_owner}/${r.github_name}`), auto_merge: schedule.options.auto_merge !== 'off' };
  }

  /**
   * A run merges a dependency bot's PR (DISP-294), within its schedule's safety settings: only with
   * auto-merge on, in a repo of the run. The merge is filed as an item, done and auto-handled, so the owner sees it.
   */
  private async runMerge(s: Session, project: Project, p: Record<string, unknown>) {
    if (!s.run_kind || !this.mergeBotPr) throw new Error('Only a run merges pull requests.');
    const schedule = s.schedule_id ? this.store.schedule(s.schedule_id) : undefined;
    if (!schedule || schedule.options.auto_merge === 'off') throw new Error("This run's schedule has auto-merge off: it merges nothing. File the pull request for the owner instead.");
    const name = String(p.repo ?? '').toLowerCase();
    const repo = this.runRepoList(s).find((r) => `${r.github_owner}/${r.github_name}`.toLowerCase() === name || r.github_name.toLowerCase() === name);
    if (!repo) throw new Error(`${String(p.repo)} is not a repo of this run: ${this.runRepoList(s).map((r) => `${r.github_owner}/${r.github_name}`).join(', ')}.`);
    const number = Number(p.number);
    if (!Number.isInteger(number) || number <= 0) throw new Error('Give the pull request number.');
    const reason = String(p.reason ?? '').trim();
    if (!reason) throw new Error('Give the reason: why this is safe to merge.');
    const pr = await this.mergeBotPr(s, repo, number);
    const [item] = this.store.db.tx(() => {
      const made = this.store.createItem(project.id, {
        type: 'backlog', title: `Merged ${pr.repo_full_name}#${pr.number}: ${pr.title}`.slice(0, 200), status: 'done', importance: 1, effort: null,
        body_md: `${reason}\n\n${pr.url}\n\nMerged by the run "${schedule.name}" (session #${s.id}).`, source_id: this.agentSource(s).id, labels: [], modules: [],
      });
      this.store.markAutoHandled([made.id]);
      return [this.store.item(made.id)!];
    });
    this.bus.emit({ t: 'item', item });
    this.addEvent(s.id, { kind: 'system', text: `Merged ${pr.repo_full_name}#${pr.number} (${item.key})` });
    return { merged: true, item: item.key };
  }

  /** The GitHub repos ("owner/name") a work or release session commits to whose default branch requires signed commits (DISP-282). */
  private signedRepos(s: Session): string[] | undefined {
    if (s.kind !== 'work' && s.kind !== 'release') return [];
    const out: string[] = [];
    for (const r of this.reposOf(s).filter((x) => (x.kind ?? 'github') === 'github' && !x.local_path)) {
      const req = this.signingRequired?.(r, s);
      if (req === undefined) return undefined;
      if (req) out.push(`${r.github_owner}/${r.github_name}`);
    }
    return out;
  }

  /** Why a session waits for signing (DISP-282): its repos' rules are being read, or its worker cannot sign there (`tell`). */
  private signingWait(s: Session, worker: string, facts: WorkerFacts | null): { reason: string; tell: boolean } | null {
    const signed = this.signedRepos(s);
    if (!signed) return { reason: 'Reading the branch rules of its repos on GitHub', tell: false };
    for (const repo of signed) {
      const problem = signingProblem(worker, facts?.signing, repo);
      if (problem) return { reason: problem, tell: true };
    }
    return null;
  }

  /** What the planner knows about the workers of whoever started it, to place a batch. */
  private plannerWorkers(user: string | null) {
    return this.workers.list(this.workerOwner(user)).map((w) => {
      const facts = this.hub.facts(w.id) ?? w.facts;
      return {
        name: w.name,
        description: w.description,
        connected: this.hub.isConnected(w.id),
        local_repo_dirs: facts?.local_repo_dirs ?? [],
        claude_accounts: (facts?.claude_accounts ?? []).map((a) => a.name),
        github_accounts: facts?.github_accounts ?? [],
        repo_envs: facts?.repo_envs ?? [],
      };
    });
  }

  /**
   * Run a session on another worker. One that has not started just changes worker. A started one
   * stays where its worktree and conversation are: it stops, and a new session on the other worker
   * picks the work up from the pushed branch. A started session on local repos stays: its branch
   * lives in that worker's copy.
   */
  async move(sessionId: number, workerId: number): Promise<Session> {
    // a double tap, or phone and desktop, would make two continuation sessions (DISP-156)
    if (this.moving.has(sessionId)) throw new SessionError('This session is already moving.', 409);
    this.moving.add(sessionId);
    try {
      return await this.moveNow(sessionId, workerId);
    } finally {
      this.moving.delete(sessionId);
    }
  }

  private moving = new Set<number>();

  /**
   * After an await: stop, without writing, when the session changed meanwhile: its status, its
   * worker, or its chat (`seq`: its last event before the await). A short turn sent from another
   * tab can start and end idle again while Dispatch waits; only its events show it (DISP-198).
   * A running session writes events all the time: for it only the status counts (DISP-204).
   */
  private unchangedSince(s: Session, seq: number, action: 'move' | 'retry') {
    const now = this.mustGet(s.id);
    if (now.status !== s.status || now.worker_id !== s.worker_id || (s.status !== 'running' && this.store.unread(s.id).last_seq !== seq)) {
      throw new SessionError(`Session #${s.id} changed while Dispatch was waiting for its worker (it is ${now.status} now): press ${action === 'move' ? 'Move' : 'Retry'} again if it still applies.`, 409);
    }
  }

  private async moveNow(sessionId: number, workerId: number): Promise<Session> {
    const s = this.mustGet(sessionId);
    const target = this.workers.get(workerId);
    if (!target || target.revoked_at) throw new SessionError('Unknown worker');
    // only to a worker of whoever started it (DISP-63)
    this.ownWorker(workerId, s.started_by);
    if (FINAL_STATUSES.includes(s.status)) throw new SessionError('This session has ended; start a new batch instead.');
    if (s.worker_id === workerId) return s;
    const projects = s.kind === 'plan' ? this.store.planProjects(s.id) : s.project_id ? [this.store.project(s.project_id)].filter((p) => !!p) : [];
    const project = projects[0] ?? null;
    const unfit = s.kind === 'plan' ? this.planProblem(workerId) : null;
    if (unfit) throw new SessionError(unfit);
    const local = projects.flatMap((p) => this.store.repos(p.id)).filter((r) => r.kind === 'local');
    if (local.length) {
      if (s.status !== 'queued' || s.sdk_session_id) throw new SessionError("This session works on local repos and has started: its branch is in this worker's copy, so it cannot move.");
      const why = placementProblem(this.store, local, workerId);
      if (why) throw new SessionError(why);
    }
    const identity = this.preflight(s.started_by, project, workerId);
    this.checkAccounts(workerId, s.claude_account, project, identity);
    if (s.status === 'queued' && !s.sdk_session_id) {
      const moved = this.store.updateSession(s.id, { worker_id: workerId, options: { ...s.options, worker_id: workerId }, waiting_reason: null });
      this.emitSession(moved);
      this.dispatch();
      return this.store.session(s.id)!;
    }
    if (s.kind !== 'work' || !s.branch) throw new SessionError('Only a work session can move once it has started.');
    const from = this.workers.get(s.worker_id ?? -1)?.name ?? 'another worker';
    // the new worker starts from the pushed branch: push what the old one has, while it is there
    let pushed = this.hub.isConnected(s.worker_id);
    const seq = this.store.unread(s.id).last_seq;
    if (pushed) {
      for (const repo of this.reposOf(s)) {
        try {
          await this.hub.cmd(s.worker_id, { c: 'push_branch', repo, session_id: s.id, branch: s.branch, github: this.credOf(s) }, 120_000);
        } catch {
          pushed = false; // nothing to push in that repo, or it failed: say so below
        }
        this.unchangedSince(s, seq, 'move');
      }
    }
    const where = pushed ? 'and pushed' : `but ${from} was not reachable, so commits it had not pushed may be missing`;
    // as it is now: the agent may have added items during the push (DISP-248 #67)
    const now = this.mustGet(s.id);
    // the owner's reply that waited for the old worker goes along (DISP-239 #25)
    const reply = now.pending_prompt ? `\n\nThe owner's reply, which the session had not received yet:\n\n${now.pending_prompt}` : '';
    const next = this.store.createSession({
      project_id: s.project_id, kind: 'work', title: s.title, status: 'queued', force_plan: s.force_plan, branch: s.branch,
      initial_prompt: `Continue the work on branch ${s.branch}; it was started on worker ${from} ${where}. Fetch it, check what is done, and finish the batch.\n\n${s.initial_prompt}${reply}`.trim(),
      source_id: s.source_id, item_ids: now.item_ids, options: { ...s.options, worker_id: workerId }, claude_account: s.claude_account,
      worker_id: workerId, moved_from: s.id, started_by: s.started_by,
    });
    for (const pr of this.store.prs({ session_id: s.id })) this.store.db.run('UPDATE pull_requests SET session_id = ? WHERE id = ?', next.id, pr.id);
    this.takeTests(s.id, next.id);
    this.hub.send(s.worker_id, { t: 'close', session_id: s.id });
    for (const i of this.store.expireInputs(s.id)) this.bus.emit({ t: 'input', input: i });
    this.addEvent(s.id, { kind: 'system', text: `Moved to worker ${target.name}: continued in session #${next.id}.` });
    this.setStatus(s.id, 'stopped', { ended_at: new Date().toISOString(), waiting_reason: null });
    this.emitSession(next);
    this.dispatch();
    return this.store.session(next.id)!;
  }

  agentSource(s: Session, projectId = s.project_id!) {
    const existing = this.store.sources(projectId).find((src) => src.kind === 'agent_session' && src.session_id === s.id);
    return existing ?? this.store.createSource(projectId, {
      // filed in another project (DISP-126, an orchestrator): say which project the session is in
      kind: 'agent_session', title: `Found during session #${s.id}${projectId !== s.project_id && s.project_id ? ` (${this.store.project(s.project_id)?.key})` : ''}: ${s.title}`, body_md: '', reporter: 'claude',
      version_tag: null, skill_name: null, session_id: s.id,
    });
  }

  private mustGet(id: number) {
    const s = this.store.session(id);
    if (!s) throw new SessionError('Unknown session', 404);
    return s;
  }

  private setStatus(id: number, status: SessionStatus, patch: Partial<Session> = {}) {
    // a closed failure that runs again is open again: if it fails again, it needs the owner again (DISP-81)
    if (!FINAL_STATUSES.includes(status) && this.store.session(id)?.closed_at) patch = { ...patch, closed_at: null, closed_reason: null };
    // a wait for the usage limit ends with any other state; a session that works again has no unclean end yet (DISP-108)
    if (!('limit_wait' in patch)) patch = { ...patch, limit_wait: null };
    if (status === 'running' && !('unclean' in patch)) patch = { ...patch, unclean: null };
    this.emitSession(this.store.updateSession(id, { ...patch, status }));
    if (FINAL_STATUSES.includes(status)) this.onTurnChecksEnded?.(id);
  }

  private addEvent(sessionId: number, body: Parameters<Store['addEvent']>[1]) {
    let event: ReturnType<Store['addEvent']>;
    try {
      event = this.store.addEvent(sessionId, body);
    } catch (e) {
      this.chatNotSaved(sessionId, e as Error);
      throw e;
    }
    this.unsaved.delete(sessionId);
    this.bus.emit({ t: 'session_event', event });
    return event;
  }

  /** Sessions whose chat the server could not save, told to the owner already. */
  private unsaved = new Set<number>();

  /**
   * The server could not save a chat event (once: a damaged database, and a whole session ran with an
   * empty chat). Nobody can see what such a session does, so it must not go on as if all is well:
   * stop the turn, turn auto-merge off (nothing merges or deploys unseen) and tell the owner, once.
   */
  private chatNotSaved(sessionId: number, err: Error) {
    console.error('session %s: chat not saved: %s', sessionId, err.message);
    if (this.unsaved.has(sessionId)) return;
    this.unsaved.add(sessionId);
    const s = this.store.session(sessionId);
    if (!s) return;
    this.hub.send(s.worker_id, { t: 'interrupt', session_id: s.id });
    try {
      this.emitSession(this.store.updateSession(s.id, { options: { ...s.options, auto_merge: 'off' }, waiting_reason: UNSAVED }));
    } catch (e) {
      console.error(`session ${s.id}: could not turn auto-merge off:`, (e as Error).message);
    }
    this.notify(s, 'sessions.chatNotSaved', `${s.project_key ?? 'Dispatch'}: chat not saved`, `Turn stopped, auto-merge off. The server could not save the chat: ${err.message}`, `unsaved-${s.id}`);
  }

  private emitSession(s: Session) {
    this.bus.emit({ t: 'session', session: s });
  }

  /** A repo's deploy after a merge finished (DISP-37): told in the session and as a notice. */
  private onSessionCheck(s: Session, msg: Extract<WorkerEvent, { t: 'session_check' }>) {
    if (FINAL_STATUSES.includes(s.status) && msg.progress && !msg.done) return; // ended: no run comes back on the page
    const repo = this.store.repo(msg.repo_id);
    if (repo && repo.project_id === s.project_id) this.onTurnCheck?.(s, repo, msg);
  }

  private onDeployResult(s: Session, msg: Extract<WorkerEvent, { t: 'deploy_result' }>) {
    const repo = this.store.repo(msg.repo_id);
    if (!repo || repo.project_id !== s.project_id) return;
    const followed = this.onDeployed?.(s, repo, msg.ok) === true;
    const at = msg.sha ? ` (${msg.sha.slice(0, 7)})` : '';
    const took = msg.duration_ms ? ` in ${Math.max(1, Math.round(msg.duration_ms / 1000))} s` : '';
    const tail = msg.output.trim().split('\n').slice(-15).join('\n');
    this.addEvent(s.id, { kind: msg.ok ? 'system' : 'error', text: `${msg.ok ? 'Deployed' : 'Deploy failed for'} ${repo.github_name}${at}${took}.${tail ? `\n${tail}` : ''}` });
    // a step's batch: its orchestration tells the owner when the result needs them (DISP-103)
    if (followed) return;
    const key = s.project_key ?? 'Dispatch';
    // the one notice for an auto-merge with a deploy: none was sent at the merge (DISP-40)
    if (msg.ok) this.notify(s, 'sessions.deployResult', `${key}: done, merged and deployed`, s.last_text ? `${s.last_text}\n${repo.github_name}${at}` : `${repo.github_name}${at}`, `merged-${s.id}`);
    else this.notify(s, 'sessions.deployResult', `${key}: merged, but the deploy failed`, `${repo.github_name}${at}: ${msg.output.trim().split('\n').slice(-3).join(' ')}`, `deploy-${s.id}`);
  }

  /**
   * A step's batch tells its orchestration instead of the owner (app.ts wires it, DISP-122). True:
   * the orchestration took the notice. `kind`: see Orchestrator.childNotice.
   */
  childNotice: ((s: Session, n: Notice, kind: ChildNoticeKind) => boolean) | null = null;

  /** `kind`: what the notice means for a step's batch (its orchestration may take it). `source`: for the notice log (DISP-267). */
  private notify(s: Session, source: string, title: string, body: string, tag: string, kind: ChildNoticeKind = 'needs_owner') {
    const url = s.kind === 'assistant' ? '/assistant' : s.kind === 'discuss' && s.item_ids.length ? `/items/${s.item_ids[0]}/discuss` : `/s/${s.id}`;
    const notice: Notice = { title, body: body.slice(0, 180), url, tag, project_id: s.project_id ?? undefined, session_id: s.id, source };
    if (s.orchestrator_id && this.childNotice?.(s, notice, kind)) return;
    // to whoever started it (a schedule's run: the schedule's owner); nobody: the install owner
    void this.notifier.send(notice, s.started_by);
  }
}
