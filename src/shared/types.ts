import type { ClaudeAccountInfo, LoginHelp } from './accounts.ts';
import type { CheckRun } from './checkProgress.ts';
import { PROJECT_COLOR_NAMES, PROJECT_ICONS, type ProjectColor } from './projectLook.ts';
import { z } from 'zod';

// ---------- domain ----------

export const ITEM_TYPES = ['backlog', 'bug'] as const;
export const ITEM_STATUSES = ['triage', 'backlog', 'todo', 'in_progress', 'in_review', 'hold', 'done', 'canceled'] as const;
/** Items still to be done or under way: what agents and project counts list as open. */
export const OPEN_ITEM_STATUSES: ItemStatus[] = ['triage', 'backlog', 'todo', 'in_progress', 'in_review'];
export const SOURCE_KINDS = ['manual', 'retro', 'skill_run', 'user_report', 'agent_session'] as const;
export const SESSION_KINDS = ['work', 'planner', 'assistant', 'discuss', 'release', 'orchestrator', 'plan'] as const;
/** Light read-only chats: no worker slot, not listed as agent work, no push when a reply is ready. */
export const CHAT_KINDS: SessionKind[] = ['assistant', 'discuss'];
export const SESSION_STATUSES = ['queued', 'running', 'waiting_input', 'idle', 'completed', 'failed', 'stopped'] as const;

export type ItemType = (typeof ITEM_TYPES)[number];
export type ItemStatus = (typeof ITEM_STATUSES)[number];
export type SourceKind = (typeof SOURCE_KINDS)[number];
export type SessionKind = (typeof SESSION_KINDS)[number];
export type SessionStatus = (typeof SESSION_STATUSES)[number];

/** A session's status in plain words, for a line of text ("Waiting for #12 (needs you)"). */
export function sessionStatusWords(status: SessionStatus): string {
  return { queued: 'queued', running: 'working', waiting_input: 'needs you', idle: 'turn ended', completed: 'done', failed: 'failed', stopped: 'stopped' }[status];
}

/** Sessions in these states hold a worker slot. */
export const ACTIVE_STATUSES: SessionStatus[] = ['running', 'waiting_input'];
/** Sessions in these states are finished for good. */
export const FINAL_STATUSES: SessionStatus[] = ['completed', 'failed', 'stopped'];

export const DEFAULT_IMPORTANCE_SCALE = ['Low', 'Medium', 'High', 'Critical'];
export const DEFAULT_EFFORT_SCALE = ['XS', 'S', 'M', 'L', 'XL'];

export interface Project {
  id: number;
  key: string;
  name: string;
  description: string;
  default_force_plan: boolean;
  importance_scale: string[];
  effort_scale: string[];
  /** GitHub account its repos use (null = the first configured) */
  github_account: string | null;
  /** default Claude account for its sessions (null = the first configured) */
  claude_account: string | null;
  /** Claude accounts its sessions may use (null = any) */
  claude_allowed: string[] | null;
  /** look in lists (names from projectLook.ts); null = default colour from the key / its first letter */
  color: string | null;
  icon: string | null;
  /** default worker for its sessions (null = the global default) */
  worker_id: number | null;
  /** prose for the planner: when to use which worker */
  placement_md: string;
  /** agents may change the title and description of its items themselves (DISP-93); off: they comment */
  agents_edit_items: boolean;
  /** its sessions act as its GitHub account, never their starter's own (DISP-281) */
  github_project_only: boolean;
  /** keys of the projects its sessions may file items into (DISP-126); one way, set by the owner */
  neighbours: string[];
  /** read-only (DISP-59): writes are refused, schedules paused, queued sessions wait */
  disabled: boolean;
  disabled_at: string | null;
  /** who disabled it: a user, token or OAuth client name */
  disabled_by: string | null;
  created_at: string;
}

/** A GitHub repo name, and the name of a repo Dispatch keeps (DISP-240: never "." or ".."). */
export const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** A GitHub owner; also 'local' and 'hosted'. */
export const REPO_OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

/**
 * A repo's folder in a session: its name, or its `dir` when names collide (DISP-167); a `dir` that is not one plain name is not used.
 * A name that is not one folder (".." or a path, DISP-240) gives `repo-<id>`, so a tidy never removes more than the repo's folder.
 */
export function repoFolder(repo: Pick<Repo, 'id' | 'github_name' | 'dir'>): string {
  if (repo.dir && /^[\w.-]+$/.test(repo.dir) && !/^\.\.?$/.test(repo.dir)) return repo.dir;
  return !repo.github_name || /[/\\\0]/.test(repo.github_name) || /^\.\.?$/.test(repo.github_name) ? `repo-${repo.id}` : repo.github_name;
}

export interface Repo {
  id: number;
  project_id: number;
  github_owner: string;
  github_name: string;
  default_branch: string;
  check_command: string | null;
  /** DISP-260: a faster check (lint plus a smoke set) for a turn's end, where the full check waits for CI */
  quick_check_command?: string | null;
  /** DISP-268: runs after the quick check with the test files the changed paths map to (appended), e.g. `npx vitest run` */
  quick_test_command?: string | null;
  /** DISP-268: rules `<regex> => <test file>` from a changed path to its tests, `$1` for a group; see `mappedTests` */
  quick_test_map?: string[];
  /** set for a local-only repo: a git folder on the worker host (github_owner is then 'local') */
  local_path: string | null;
  /** local repos: make session worktrees in the repo itself (default) or in a separate clone */
  worktree_from: 'repo' | 'clone' | null;
  /** run in each new session worktree before the agent starts (venv, npm ci, ...) */
  setup_command: string | null;
  /** runs on the worker after Dispatch merges into the default branch, e.g. a deploy script (DISP-37) */
  deploy_command?: string | null;
  /**
   * runs in the merge checkout after the merge, before the check (DISP-56): DISPATCH_ITEMS is a
   * JSON file of the project's items (the batch's items done). Its changes to `generated_paths`
   * go into the merge commit; a failure blocks the merge.
   */
  generate_command?: string | null;
  /** files only the generate command writes: a branch that edits them is refused at merge */
  generated_paths?: string[];
  /** local repos: folders of the real checkout (relative, often not in git) that Discuss may read */
  read_dirs?: string[];
  /** its folder in the session when not its name: repos of an orchestrator whose names collide (DISP-167) */
  dir?: string;
  /** filled in by the server for a work session: the repo's PRs have had GitHub CI checks (DISP-261) */
  ci?: boolean;
  /** worker only: this session's worktree is a worktree of the owner's repo itself */
  attached?: boolean;
  /** the project's GitHub account (filled in by the server; tokens stay in env) */
  github_account?: string | null;
  /** github: any worker clones it; local: a folder on each worker that has a copy (`placements`, home: `worker_id`); hosted: kept by the server */
  kind?: 'github' | 'local' | 'hosted';
  /** hosted repos: a GitHub repo the merged default branch is pushed to (or PRs are opened on) */
  upstream_owner?: string | null;
  upstream_name?: string | null;
  /** local repos: the home copy's worker (used when no session says which worker) */
  worker_id?: number | null;
  /** local repos: its copy on each worker that has one, home included (DISP-45) */
  placements?: RepoPlacement[];
}

/** A local repo's copy on one worker (DISP-45). */
export interface RepoPlacement {
  worker_id: number;
  local_path: string;
  root_sha: string | null;
  /** as the worker last saw it: ok, missing (no git repo there, or not allowed) or mismatch (another repo) */
  status: 'ok' | 'missing' | 'mismatch';
  detail: string | null;
  checked_at: string | null;
}

export interface Source {
  id: number;
  project_id: number;
  kind: SourceKind;
  title: string;
  body_md: string;
  reporter: string | null;
  version_tag: string | null;
  skill_name: string | null;
  session_id: number | null;
  /** Folder linked files are read from; set only by the Assistant's markdown import (DISP-131). */
  base_dir: string | null;
  /** The worker base_dir is on: the one whose session imported it. Read nowhere else (DISP-174). */
  base_dir_worker_id: number | null;
  created_at: string;
}

export interface Item {
  id: number;
  project_id: number;
  number: number;
  key: string; // e.g. "HC-42"
  type: ItemType;
  title: string;
  body_md: string;
  status: ItemStatus;
  importance: number; // 1..4
  effort: number | null; // index into project effort_scale
  source_id: number | null;
  /** tags */
  labels: string[];
  modules: string[];
  marked: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
  /** when it became done; null while it is not done */
  done_at: string | null;
  /** a run acted on it by itself (DISP-294): a PR it merged, a fix it started; shown with its own icon */
  auto_handled?: boolean;
  /** set where an item is handed to an agent: how many images it has */
  image_count?: number;
  /** set where an item is handed to an agent: its comments, oldest first */
  comments?: { author: string; body_md: string; created_at: string }[];
}

/** What some sessions cost and how long their agents worked (DISP-16). `items`: how many items the sum covers. */
export interface CostTotals {
  cost_usd: number;
  /** agent working time: the sum of the turns, without queue time or time waiting for an answer */
  duration_ms: number;
  sessions: number;
  items: number;
}
/** One item's share: a session with several items gives each an equal share. */
export interface ItemCost extends CostTotals {
  id: number;
  key: string;
  title: string;
  type: ItemType;
  labels: string[];
}
/** The items of one type or with one tag. `name` null: the items with no tag. */
export interface CostGroup extends CostTotals {
  name: string | null;
}
/**
 * A project's cost and time. `total` is all its sessions, unsplit, so it is the item shares plus
 * `unlinked` (sessions with no item, e.g. planning chats). An item with several tags counts in
 * full under each, so `by_tag` can add up to more than the total.
 */
export interface ProjectCosts {
  total: CostTotals;
  unlinked: CostTotals;
  items: ItemCost[];
  by_type: CostGroup[];
  by_tag: CostGroup[];
}
/** Cost and time of all projects. `unlinked`: sessions with no project (Assistant chats, orchestrators). */
export interface AllCosts {
  total: CostTotals;
  projects: (CostTotals & { id: number; key: string; name: string; color: string | null; icon: string | null })[];
  unlinked: CostTotals;
}

/** what a batch may run on, in the order the pickers show them: Fable took Haiku's place (DISP-297) */
export const MODELS = ['default', 'opus', 'sonnet', 'fable'] as const;
/** what the Assistant chat may answer on (DISP-298): 'default' is the worker's own chat model (Haiku) */
export const CHAT_MODELS = MODELS;
export type ChatModel = (typeof CHAT_MODELS)[number];
/** what the orchestrator itself may run on, in the order the pickers show them: never Haiku */
export const ORCHESTRATOR_MODELS = ['default', 'fable', 'opus', 'sonnet'] as const;
export type OrchestratorModel = (typeof ORCHESTRATOR_MODELS)[number];
/** A stored or sent model as one the orchestrator may run on: anything else (an old Haiku) is 'default'. */
export const orchestratorModel = (model: unknown): OrchestratorModel =>
  (ORCHESTRATOR_MODELS as readonly unknown[]).includes(model) ? (model as OrchestratorModel) : 'default';
export const EFFORTS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
/**
 * The server's default model and effort (DISP-117): what a session on 'default' runs on, on every
 * worker. A model family, not a version, so a new release is picked up; never Claude Code's own default.
 */
export const DEFAULT_MODELS = ['opus', 'sonnet', 'fable'] as const;
export const modelDefaults = z.object({ model: z.enum(DEFAULT_MODELS), effort: z.enum(EFFORTS).exclude(['default']) });
export type ModelDefaults = z.infer<typeof modelDefaults>;
export const MODEL_DEFAULTS: ModelDefaults = { model: 'opus', effort: 'medium' };
export const SUBAGENT_MODES = ['auto', 'prefer', 'none'] as const;
export const START_MODES = ['now', 'after'] as const;
export const AUTO_MERGE = ['off', 'github', 'local'] as const;
/** How much a batch's turn check tests (DISP-262): the repo's check command, its quick check, or nothing */
export const CHECK_LEVELS = ['full', 'quick', 'none'] as const;
export type CheckLevel = (typeof CHECK_LEVELS)[number];

export const runOptions = z.object({
  /** Claude Code model alias; 'default' = the server's default model (`ModelDefaults`) */
  // a model saved before it stopped being a choice (Haiku: a schedule, the sheet's last choice) is 'default'
  model: z.preprocess((m) => (m === 'haiku' ? 'default' : m), z.enum(MODELS)).default('default'),
  effort: z.enum(EFFORTS).default('default'),
  /** how superpowers should run the implementation plan: Claude decides, subagent-driven, or inline */
  subagents: z.enum(SUBAGENT_MODES).default('auto'),
  /** now = start at once, in parallel with anything running; after = wait for this project's running agents */
  start: z.enum(START_MODES).default('now'),
  /** merge the PR when the agent is done and checks pass */
  auto_merge: z.enum(AUTO_MERGE).default('off'),
  /** before auto-merge: if the branch is behind the default branch, ask the agent to update it first */
  base_check: z.boolean().default(true),
  /** before a turn is reported done: run the repo's check command, and send failures back to the agent (DISP-15) */
  turn_check: z.boolean().default(true),
  /** the level of that check (DISP-262); unset: full only where no GitHub CI runs it, else quick (DISP-260) */
  check_level: z.enum(CHECK_LEVELS).optional(),
  /** Claude account for this batch; null = the project's default */
  claude_account: z.string().nullable().default(null),
  /** worker to run on; null = the project's (or the global) default */
  worker_id: z.number().int().nullable().default(null),
  /** the worker's optional plugins (AGENT_OPTIONAL_PLUGINS) this batch turns on, by short name, e.g. 'ponytail' (DISP-222) */
  plugins: z.array(z.string()).default([]),
  /** after a merge: run the repo's deploy command, if it has one (DISP-307: a prompt schedule may merge without deploying) */
  deploy: z.boolean().default(true),
});
export type RunOptions = z.infer<typeof runOptions>;
export const DEFAULT_RUN_OPTIONS: RunOptions = runOptions.parse({});
/** The options a session runs with: run options, where an orchestrator session has one of its own models. */
export type SessionOptions = Omit<RunOptions, 'model'> & { model: RunOptions['model'] | OrchestratorModel };

export interface Session {
  id: number;
  /** null for assistant chats, which span all projects */
  project_id: number | null;
  project_key: string | null;
  kind: SessionKind;
  title: string;
  status: SessionStatus;
  force_plan: boolean;
  branch: string | null;
  sdk_session_id: string | null;
  /** the model Claude reports the session runs on (e.g. claude-opus-5-5); null until it has started */
  run_model: string | null;
  initial_prompt: string;
  source_id: number | null;
  waiting_reason: string | null;
  last_text: string | null;
  /** `cost_run` and `cost_run_usd`: the Claude process that reported last, and its last total (see `countCost`) */
  usage: { cost_usd?: number; turns?: number; input_tokens?: number; output_tokens?: number; cost_run?: string; cost_run_usd?: number } | null;
  options: SessionOptions;
  /** Claude account this session runs on; fixed once started (null = legacy default) */
  claude_account: string | null;
  /** the worker it runs on, for its whole life */
  worker_id: number | null;
  /** a queued session the owner paused: it does not start until resumed */
  paused: boolean;
  /** a reply sent while the worker was away; delivered when it starts */
  pending_prompt: string | null;
  /** the session this one was moved from (Move to another worker) */
  moved_from: number | null;
  item_ids: number[];
  /** release sessions: what is being released, fixed at creation */
  release: ReleaseInfo | null;
  /** planner sessions a schedule started (null: started by hand, or the schedule was deleted) */
  schedule_id: number | null;
  /** it stopped because its Claude account is not signed in; cleared when it runs again (DISP-60) */
  login_needed: LoginHelp | null;
  /** it stopped on its Claude account's usage limit and goes on by itself after the reset (DISP-108); `resets_at` null: not known, it tries again later */
  limit_wait: { resets_at: string | null } | null;
  /** why its last turn did not end cleanly (an error, an interrupted wait): auto-merge waits for the owner then (DISP-108) */
  unclean: string | null;
  /** the user who started it (a schedule's run: the schedule's owner); null: no user (the legacy API token) */
  started_by: string | null;
  /** the GitHub login it acts as: the starter's own account (null: the env accounts) */
  github_login: string | null;
  /** a failed session the owner closed (DISP-81): it stays failed in history, but no longer needs them */
  closed_at: string | null;
  closed_reason: SessionClosedReason | null;
  /** the failed session this one retries (DISP-81) */
  retry_of: number | null;
  /** a discussion of why this session failed (DISP-81) */
  about_session: number | null;
  /** a planner that checks what GitHub reports for the project's repos (DISP-258) */
  github_check: boolean;
  /** the orchestrator session this work session is a step of */
  orchestrator_id: number | null;
  /** a run (DISP-296): the run kind it carries out (a planner with a schedule) */
  run_kind?: string | null;
  /** a run's repos, of its project (DISP-296) */
  run_repo_ids?: number[] | null;
  /** a run session, or a batch a run started by itself (DISP-294): shown with its own icon */
  auto_handled?: boolean;
  created_at: string;
  updated_at: string;
  ended_at: string | null;
}

/** Why a failed session left Needs you: the owner set it aside, or a new session retries it (DISP-81). */
export type SessionClosedReason = 'ignored' | 'retried';

/** A failed session that still needs its owner (DISP-81), with a short reason. */
export type FailedSession = Session & { reason: string };

/** A chat found by Activity's search (DISP-54): the session, and a piece of the message that matched. */
export type SessionHit = Session & { snippet: string | null };
export interface SessionSearch { sessions: SessionHit[]; has_more: boolean }

/** A planner run at set times on a project, which starts the work it picks (DISP-13). */
export interface Schedule {
  id: number;
  project_id: number;
  name: string;
  /** HH:MM, the server's local time */
  at_time: string;
  /** weekdays it runs on, 0 = Sunday … 6 = Saturday */
  days: number[];
  /** what the planner may pick, in prose (modules, tags, "triage new bugs", …) */
  scope_md: string;
  /** the most batches one run may start */
  max_batches: number;
  /** run options for the batches it starts */
  options: RunOptions;
  enabled: boolean;
  /** switched off because its project is disabled; enabling the project switches it back on */
  paused_by_disable: boolean;
  /** the last slot (ISO time) that ran or was passed over: each slot runs once */
  last_slot: string | null;
  last_session_id: number | null;
  /** why the last run could not start */
  last_error: string | null;
  /** who made it: its runs are theirs, on their workers */
  owner: string | null;
  /** a run kind (DISP-296) instead of the batch planner; null: the batch planner */
  run_kind: string | null;
  /** a run kind's repos, also of other projects; null: this project's repos */
  repo_ids: number[] | null;
  /** run kind 'prompt' (DISP-307): the goal an unattended orchestration runs, in the owner's words */
  prompt_md: string | null;
  /** run kind 'prompt': the projects it may work in, this one and its neighbours */
  project_ids: number[] | null;
  /** run kind 'prompt': how its batches finish */
  finish: ScheduleFinish | null;
  created_at: string;
  updated_at: string;
}

/** The run kind that starts an orchestration of the schedule's prompt (DISP-307), not a brief file. */
export const PROMPT_RUN_KIND = 'prompt';
/** How a prompt run's batches finish: left for review (PR open), merged, or merged and deployed. */
export const SCHEDULE_FINISH = ['review', 'merge', 'deploy'] as const;
export type ScheduleFinish = (typeof SCHEDULE_FINISH)[number];

/** A kind of run (DISP-296): a brief in src/server/runKinds/<id>.md. */
export interface RunKind { id: string; title: string; brief: string }

/** A release a worker offers, from its own config: `repo` is owner/name, a repo name, or a local path. */
export interface ReleaseCapability {
  repo: string;
  /** the label the released items get, before the version: rel:, convert: */
  label_prefix: string;
  /** the repo's release step; {version}, {channel} and {commit} are replaced. null: the agent follows the repo's own docs */
  command: string | null;
  notes: string | null;
  /** this line's tags are <tag_prefix>X.Y.Z, e.g. skill-v (DISP-309); missing: vX.Y.Z or X.Y.Z */
  tag_prefix?: string;
  /** its version file, from the repo root; missing: VERSION */
  version_file?: string;
  /** release channels on the one history of the default branch (DISP-279); none: one release line, as before. Missing from older workers */
  channels?: ReleaseChannel[];
}

/**
 * A release channel (DISP-279). `pre`: its versions are X.Y.Z-<pre>.N (Bleeding edge, `edge`) and it
 * packages the tip; none: plain X.Y.Z (Beta), at a chosen commit. `labels: false`: it labels no items.
 */
export interface ReleaseChannel {
  name: string;
  default: boolean;
  pre: string | null;
  labels: boolean;
  /** this channel's own release step, over the release's */
  command: string | null;
  /** the changelog file this channel writes */
  changelog: string | null;
}

/** A release session's release: the repo, the agreed version and the capability it runs under. */
export interface ReleaseInfo {
  repo_id: number;
  /** the capability's `repo`, as the worker's config names it */
  cap_repo: string;
  version: string;
  label_prefix: string;
  command: string | null;
  notes: string | null;
  last_version: string | null;
  /** the release line's tag prefix and version file (DISP-309); none: vX.Y.Z tags and VERSION */
  tag_prefix?: string | null;
  version_file?: string | null;
  /** a release on a channel (DISP-279): its name, the commit it packages, whether it labels items, its changelog */
  channel?: string | null;
  commit?: string | null;
  labels?: boolean;
  changelog?: string | null;
}

/** What a worker reported about itself at hello (names only, never credentials). */
export interface WorkerFacts {
  os: string;
  hostname: string;
  slots: number;
  free_slots: number;
  claude_accounts: ClaudeAccountInfo[];
  github_accounts: string[];
  local_repo_dirs: string[];
  /** releases it can run (missing from workers older than releases) */
  releases?: ReleaseCapability[];
  /** repos with env files on this worker, as <owner>/<name> (DISP-44; missing from older workers) */
  repo_envs?: string[];
  /** the short names of its optional plugins, which a batch can turn on (DISP-222; missing from older workers) */
  optional_plugins?: string[];
  /**
   * what it can do; 'github_cred': runs a session as its user's own GitHub account (DISP-63);
   * 'self_update': knows the update messages (DISP-112); 'plan': runs planning sessions, 'browser': has
   * a Chrome or Chromium for them (DISP-317). Missing from older workers.
   */
  caps?: string[];
  /** the commit of Dispatch it runs, and whether it can update itself (DISP-112; missing from older workers) */
  version?: WorkerVersion;
  /** can it sign commits: per GitHub repo it has a clone of, and '*' outside any repo (DISP-282) */
  signing?: SigningStatus[];
}

/** Whether a worker's git signs commits in a repo ("owner/name", or '*': its global config). */
export interface SigningStatus {
  repo: string;
  ok: boolean;
  detail: string;
}

export interface WorkerVersion {
  sha: string | null;
  /** it can move its own checkout to a new commit and restart */
  updatable: boolean;
  /** why not, when it cannot */
  why?: string;
  /** it has a command that updates this server (a server that runs as an image) */
  server_update?: boolean;
}

export interface WorkerRecord {
  id: number;
  name: string;
  description: string;
  prefix: string;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  facts: WorkerFacts | null;
  /** the legacy worker connects with the server's WORKER_TOKEN */
  legacy: boolean;
  /** the user it belongs to: only they start work on it */
  owner: string | null;
  connected?: boolean;
}

/** Compact, UI-ready transcript event. */
export type SessionEventBody =
  /**
   * images: pasted into the chat with the message (DISP-34); client_id: the web app's id for the
   * message, so a retry is not stored twice (DISP-83); project_keys: the projects tagged with @ (DISP-82)
   */
  | { kind: 'user'; text: string; images?: { url: string; media_type: string }[]; client_id?: string; project_keys?: string[] }
  | { kind: 'assistant'; text: string }
  | { kind: 'tool_use'; tool_use_id: string; name: string; summary: string; input: unknown }
  | { kind: 'tool_result'; tool_use_id: string; is_error: boolean; text: string; images?: { url: string; media_type: string }[] }
  /** `cost_usd` is the running total of the Claude process `run`, not of the turn */
  | { kind: 'result'; subtype: string; cost_usd?: number; turns?: number; duration_ms?: number; run?: string }
  | { kind: 'system'; text: string }
  | { kind: 'error'; text: string }
  | { kind: 'input_request'; input_id: number }
  | { kind: 'proposal'; proposal: Proposal }
  | { kind: 'proposal_done'; event_id: number; note: string };

export interface SessionEvent {
  id: number;
  session_id: number;
  seq: number;
  body: SessionEventBody;
  created_at: string;
}

export interface QuestionOption { label: string; description: string; preview?: string }
export interface Question { question: string; header: string; options: QuestionOption[]; multiSelect: boolean }

/**
 * A planner or discussion chat asks to reach into another project (DISP-55): search it, read one
 * of its items, or comment on one (e.g. to link it). Each request is approved on its own.
 */
/** transcript: the assistant reads one session's transcript (DISP-257), with project_key '' */
export type CrossProjectAction = 'search' | 'read' | 'comment' | 'transcript';
export interface CrossProjectRequest {
  action: CrossProjectAction;
  project_key: string;
  /** search: the words to look for */
  query?: string;
  /** read, comment: the item */
  key?: string;
  /** comment: the exact text that will be added */
  body?: string;
  /** transcript: the session */
  session_id?: number;
}

export type PendingInputPayload =
  | { kind: 'question'; questions: Question[] }
  | { kind: 'plan_approval'; plan: string }
  | ({ kind: 'cross_project'; reason?: string } & CrossProjectRequest);

export type InputAnswer =
  | { kind: 'question'; answers: Record<string, string> }
  | { kind: 'plan_approval'; approve: boolean; feedback?: string }
  | { kind: 'cross_project'; approve: boolean };

/** One line for a cross-project request: what the chat wants to do, for the card and the push. */
export function crossProjectSummary(r: CrossProjectRequest): string {
  if (r.action === 'search') return `Search ${r.project_key} for "${r.query ?? ''}"`;
  if (r.action === 'read') return `Read ${r.key} (project ${r.project_key})`;
  if (r.action === 'transcript') return `Read the transcript of session #${r.session_id}`;
  return `Comment on ${r.key} (project ${r.project_key})`;
}

export interface PendingInput {
  id: number;
  session_id: number;
  payload: PendingInputPayload;
  answer: InputAnswer | null;
  answered_at: string | null;
  expired: boolean;
  created_at: string;
  /** the orchestration that has this question of its step's batch; the owner is not told while it is set */
  delegated_to: number | null;
  /** who answered, when not the owner: the orchestrator, or the orchestrator and then overruled by the owner */
  answered_by: 'orchestrator' | 'overruled' | null;
}

/** Tags/modules: trimmed, no empties, no case-insensitive duplicates. */
export const tagList = z.array(z.string()).transform((xs) => {
  const seen = new Set<string>();
  return xs.map((x) => x.trim().slice(0, 40)).filter((x) => x && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase()));
});

export const proposedItemSchema = z.object({
  type: z.enum(ITEM_TYPES).default('backlog'),
  title: z.string().min(1).max(200),
  body_md: z.string().default(''),
  importance: z.number().int().min(1).max(4).default(2),
  effort: z.number().int().min(0).nullable().default(null),
  labels: tagList.default([]),
  modules: tagList.default([]),
});
export type ProposedItem = z.infer<typeof proposedItemSchema>;

export type Proposal =
  /** project_key is set when the proposal comes from the assistant (not tied to one project) */
  | { type: 'batch'; project_key?: string; title: string; item_ids: number[]; new_items: ProposedItem[]; prompt: string; force_plan: boolean; worker?: string; worker_reason?: string }
  | { type: 'planner'; project_key: string; prompt: string }
  /** from the Assistant: an orchestration over these projects, which the owner starts */
  | { type: 'orchestration'; title: string; goal: string; project_keys: string[] }
  /** `report`: an audit's findings (DISP-295), one per item, in the same order */
  | { type: 'items'; source_id: number | null; items: ProposedItem[]; report?: Report }
  /** Discuss: a change to one item that the owner applies (or not). `before` holds the old values. */
  | { type: 'item_update'; item_id: number; item_key: string; changes: ItemChanges; before: ItemChanges; comment: string | null; reason: string };

/** A run's report (DISP-295): the owner ticks the findings that become items. */
export interface Report { title: string; summary_md: string; findings: ReportFinding[] }
export const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export interface ReportFinding { repo: string; severity: (typeof SEVERITIES)[number]; evidence_md: string; action_md: string }

export interface ItemChanges {
  title?: string;
  body_md?: string;
  type?: ItemType;
  status?: ItemStatus;
  importance?: number;
  effort?: number | null;
  labels?: string[];
  modules?: string[];
}

/** A PR on a project's list of open pull requests (DISP-111). */
export interface ProjectPr extends PullRequest {
  /** the session it belongs to, with its items' keys; null: no session of Dispatch opened it */
  linked: { session_id: number; title: string; item_keys: string[] } | null;
}

/** The open pull requests of a project's GitHub repos, and how the last sync with GitHub went. */
export interface ProjectPrList {
  prs: ProjectPr[];
  /** null: not synced since the server started */
  synced_at: string | null;
  /** what went wrong in the last sync (the first repo's error), or null */
  error: string | null;
  /** how many of the project's repos are on GitHub (0: there is nothing to list) */
  github_repos: number;
}

/** A PR's checks, as one word: none (no checks), or the worst of what they say. */
export type CiState = 'pending' | 'success' | 'failure' | 'none';

/** The latest approval of a PR in Dispatch, and how its review went on GitHub. */
export interface PrApproval {
  at: string;
  /** the Dispatch user (or token name) who approved */
  by: string;
  /** the head commit that was approved */
  sha: string | null;
  /** sent: GitHub has the review. own_pr: GitHub takes no approval of one's own PR. failed: see note. null: not tried yet */
  review: 'sent' | 'own_pr' | 'failed' | null;
  note: string | null;
}

export interface PullRequest {
  id: number;
  /** null: no session of Dispatch opened it (found by the project's PR sync) */
  session_id: number | null;
  repo_id: number;
  repo_full_name: string;
  number: number;
  url: string;
  title: string;
  state: 'open' | 'closed' | 'merged';
  mergeable: boolean | null;
  mergeable_state: string | null;
  head_ref: string;
  head_sha: string | null;
  last_synced: string | null;
  /** a local repo's session branch (no GitHub PR): number is -session id, url is empty */
  local: boolean;
  /** why auto-merge stopped, while that still holds (open, same head commit) */
  blocked: string | null;
  /** commits the default branch had that the branch lacked, when it was merged */
  behind_at_merge: number | null;
  /** who started its session (null: no user) */
  started_by: string | null;
  /** the GitHub login its session acts as (null: the env accounts) */
  github_login: string | null;
  /** GitHub login of who opened it (null: not known, or a deleted user) */
  author: string | null;
  base_ref: string | null;
  /** a local or hosted review: where its branch left the default branch, while it was open (shows a fast-forward's diff) */
  fork_sha: string | null;
  draft: boolean;
  changed_files: number | null;
  /** null: not known */
  ci_state: CiState | null;
  /** GitHub's updated_at at the last project sync */
  gh_updated_at: string | null;
  approval: PrApproval | null;
}

/** A GitHub permission on a repo, from strongest to weakest; null: could not be checked. */
export type GithubPermission = 'admin' | 'write' | 'read' | 'none';

/** One account that can act on GitHub in a project (never its token). */
export interface GithubAccessAccount {
  /** the Dispatch user it acts for (owner-env: the install owner) */
  user: string | null;
  /** the GitHub login (null: not known) */
  login: string | null;
  /** `user`: their own connection; `owner-env`: the server's env account the install owner uses */
  source: 'user' | 'owner-env';
  /** owner-env: the env account's name */
  account?: string;
  /** with ?verify=1: the weakest permission over the project's GitHub repos (null: could not be checked) */
  permission?: GithubPermission | null;
  /** with ?verify=1: the permission on each GitHub repo ("owner/name") */
  repos?: { repo: string; permission: GithubPermission | null }[];
}

/** GET /api/projects/:key/github-access: who can act on GitHub in a project (DISP-63). */
export interface GithubAccess {
  /** work in this project reaches GitHub */
  needs_github: boolean;
  /** can the caller start work here; else why, and where to connect */
  you: { ok: boolean; message?: string; connect_url?: string };
  accounts: GithubAccessAccount[];
}

/** A time the owner's hands were needed to get work merged. */
export interface MergeEvent {
  id: number;
  session_id: number;
  pr_id: number | null;
  /** `merged`: how a PR was merged, in words (DISP-334); not among the times the owner's hands were needed */
  kind: 'asked_update' | 'resolve_conflicts' | 'manual_merge' | 'merged';
  detail: string | null;
  created_at: string;
}

/** An image on an item (or on one of its comments). `url` serves it; `file` stays on the server. */
export interface ItemImage {
  id: number;
  item_id: number;
  comment_id: number | null;
  name: string;
  mime: string;
  size: number;
  author: string;
  created_at: string;
  url: string;
}

export type ManualTestState = 'open' | 'passed' | 'failed';
/** Something the owner still has to test by hand after a session's work is merged (DISP-314). */
export interface ManualTest {
  id: number;
  session_id: number;
  /** the message it quotes; null: written by hand */
  event_id: number | null;
  quote: string;
  note: string;
  state: ManualTestState;
  /** the bug a failed test was filed as */
  item: { id: number; key: string } | null;
  created_at: string;
  closed_at: string | null;
}
/** An ended session with open tests, on the Finalize page. */
export interface FinalizeGroup {
  session: Pick<Session, 'id' | 'title' | 'kind' | 'project_key' | 'status' | 'ended_at'>;
  /** where a bug can go */
  project_keys: string[];
  /** all its tests, closed ones too */
  tests: ManualTest[];
}

/** What an idle session in the inbox needs from you. */
export type Attention =
  | { kind: 'merge_blocked'; text: string; pr_id: number }
  | { kind: 'review'; text: string; pr_id: number }
  /** auto-merge waits for the checks, then merges: nothing to do yet (room for live test progress later) */
  | { kind: 'checking'; text: string; pr_id: number }
  /** a merge runs now (the repo's check command, then the merge): nothing to do yet (DISP-31) */
  | { kind: 'merging'; text: string; pr_id: number }
  | { kind: 'merged'; text: string }
  /** a planning chat with a batch or items card you have not acted on yet */
  | { kind: 'proposal'; text: string; proposals: OpenProposal[] }
  | { kind: 'turn'; text: string }
  /** an orchestrator that plans and needs you: its plan waits for your approval, or it asked you something */
  | { kind: 'plan'; text: string }
  /** an orchestrator with a failed step: retry or skip it there */
  | { kind: 'step_failed'; text: string; step_id: number }
  /** an orchestrator that called finish: read its summary, then mark it complete, or re-plan when `met` is false (DISP-121) */
  | { kind: 'finished'; text: string; met: boolean }
  /** its Claude account must be signed in again on the worker, then Retry (DISP-60) */
  | { kind: 'login'; text: string; login: LoginHelp };

/** A batch or items card that is still on offer in a planning chat. */
export interface OpenProposal { event_id: number; proposal: Extract<Proposal, { type: 'batch' } | { type: 'items' }> }

// ---------- API inputs ----------

const scale = (n?: number) => (n ? z.array(z.string().min(1)).length(n) : z.array(z.string().min(1)).min(2).max(10));

export const projectInput = z.object({
  key: z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/, 'Key: 2–10 capitals/digits, starting with a letter'),
  name: z.string().min(1),
  description: z.string().default(''),
  default_force_plan: z.boolean().default(false),
  importance_scale: scale(4).default(DEFAULT_IMPORTANCE_SCALE),
  effort_scale: scale().default(DEFAULT_EFFORT_SCALE),
});
// PATCH schemas are written out on purpose: every field optional, no defaults. Zod 4 applies
// .default() even inside .partial(), so a partial of a create schema would reset every field a
// request leaves out (marking an item wiped its description, scales, tags and source).
export const projectPatch = z.object({
  github_account: z.string().nullable().optional(),
  claude_account: z.string().nullable().optional(),
  claude_allowed: z.array(z.string()).nullable().optional(),
  color: z.enum(PROJECT_COLOR_NAMES as [ProjectColor, ...ProjectColor[]]).nullable().optional(),
  icon: z.enum(PROJECT_ICONS).nullable().optional(),
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  default_force_plan: z.boolean().optional(),
  importance_scale: scale(4).optional(),
  effort_scale: scale().optional(),
  worker_id: z.number().int().nullable().optional(),
  placement_md: z.string().max(20_000).optional(),
  agents_edit_items: z.boolean().optional(),
  github_project_only: z.boolean().optional(),
  neighbours: z.array(z.string()).max(100).optional(),
});

const weekdays = z.array(z.number().int().min(0).max(6)).min(1).max(7).transform((d) => [...new Set(d)].sort());
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time: HH:MM, 24-hour');

export const scheduleInput = z.object({
  name: z.string().trim().min(1).max(100),
  at_time: hhmm,
  days: weekdays.default([0, 1, 2, 3, 4, 5, 6]),
  scope_md: z.string().max(20_000).default(''),
  max_batches: z.number().int().min(1).max(10).default(1),
  options: runOptions.default(DEFAULT_RUN_OPTIONS),
  enabled: z.boolean().default(true),
  run_kind: z.string().nullable().default(null),
  repo_ids: z.array(z.number().int()).min(1).max(100).nullable().default(null),
  prompt_md: z.string().max(20_000).nullable().default(null),
  project_keys: z.array(z.string()).min(1).max(50).nullable().default(null),
  finish: z.enum(SCHEDULE_FINISH).nullable().default(null),
});
export const schedulePatch = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  at_time: hhmm.optional(),
  days: weekdays.optional(),
  scope_md: z.string().max(20_000).optional(),
  max_batches: z.number().int().min(1).max(10).optional(),
  options: runOptions.optional(),
  enabled: z.boolean().optional(),
  run_kind: z.string().nullable().optional(),
  repo_ids: z.array(z.number().int()).min(1).max(100).nullable().optional(),
  prompt_md: z.string().max(20_000).nullable().optional(),
  project_keys: z.array(z.string()).min(1).max(50).nullable().optional(),
  finish: z.enum(SCHEDULE_FINISH).nullable().optional(),
});

export const repoInput = z.object({
  github_owner: z.string().regex(REPO_OWNER, 'Not a GitHub owner name.'),
  github_name: z.string().regex(REPO_NAME, 'A repo name is letters, digits, dots, dashes and underscores.'),
  local_path: z.string().nullable().default(null),
  worktree_from: z.enum(['repo', 'clone']).nullable().default(null),
  setup_command: z.string().nullable().default(null),
  default_branch: z.string().min(1).default('main'),
  check_command: z.string().nullable().default(null),
  deploy_command: z.string().nullable().default(null),
});

export const itemInput = z.object({
  type: z.enum(ITEM_TYPES).default('backlog'),
  title: z.string().min(1).max(200),
  body_md: z.string().default(''),
  status: z.enum(ITEM_STATUSES).default('backlog'),
  importance: z.number().int().min(1).max(4).default(2),
  effort: z.number().int().min(0).nullable().default(null),
  source_id: z.number().int().nullable().default(null),
  labels: tagList.default([]),
  modules: tagList.default([]),
});
export const itemPatch = z.object({
  type: z.enum(ITEM_TYPES).optional(),
  title: z.string().min(1).max(200).optional(),
  body_md: z.string().optional(),
  status: z.enum(ITEM_STATUSES).optional(),
  importance: z.number().int().min(1).max(4).optional(),
  effort: z.number().int().min(0).nullable().optional(),
  source_id: z.number().int().nullable().optional(),
  labels: tagList.optional(),
  modules: tagList.optional(),
  marked: z.boolean().optional(),
  sort_order: z.number().optional(),
});

export const manualTestInput = z.object({
  event_id: z.number().int().nullable().default(null),
  quote: z.string().trim().max(2000).default(''),
  note: z.string().trim().max(4000).default(''),
}).refine((t) => t.quote || t.note, 'Quote a message or write what to test.');

/** A quick-test rule (DISP-268): `<regex> => <test file>`, and the regex compiles. */
function testRuleOk(rule: string) {
  const [re, to] = rule.split(' => ');
  try {
    return !!re?.trim() && !!to?.trim() && !!new RegExp(re.trim());
  } catch {
    return false;
  }
}

export const repoPatch = z.object({
  github_owner: z.string().regex(REPO_OWNER, 'Not a GitHub owner name.').optional(),
  github_name: z.string().regex(REPO_NAME, 'A repo name is letters, digits, dots, dashes and underscores.').optional(),
  default_branch: z.string().min(1).optional(),
  check_command: z.string().nullable().optional(),
  quick_check_command: z.string().nullable().optional(),
  quick_test_command: z.string().nullable().optional(),
  quick_test_map: z.array(z.string().trim().min(1).max(300).refine(testRuleOk, 'A rule is `<regex> => <test file>`, with a valid regex.')).max(50).optional(),
  worktree_from: z.enum(['repo', 'clone']).nullable().optional(),
  setup_command: z.string().nullable().optional(),
  deploy_command: z.string().nullable().optional(),
  generate_command: z.string().nullable().optional(),
  generated_paths: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  read_dirs: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
});

/** A folder inside the repo: relative, no "..", no leading "/" or "~". */
export const isRepoSubdir = (d: string) => !/^[/~]/.test(d) && !d.split(/[/\\]/).includes('..') && !/^[A-Za-z]:/.test(d);

export const sourcePatch = z.object({
  kind: z.enum(SOURCE_KINDS).optional(),
  title: z.string().min(1).optional(),
  body_md: z.string().optional(),
  reporter: z.string().nullable().optional(),
  version_tag: z.string().nullable().optional(),
  skill_name: z.string().nullable().optional(),
});

export interface BranchFile { filename: string; status: string; additions: number; deletions: number; patch: string | null }
/** State of a session branch in a local repo (the stand-in for a PR). */
/** `differs`: the branch's tree is not the default branch's (false when only the commits differ, e.g. main was rewritten). */
/** `merged` of a branch that is gone: its last known commit is in the default branch. `fork_sha`: where an unmerged branch left the default branch. */
export interface BranchStatus { exists: boolean; ahead: number; behind: number; merged: boolean; conflicts: boolean; differs: boolean; head_sha: string | null; fork_sha?: string | null }

export const sourceInput = z.object({
  kind: z.enum(SOURCE_KINDS).default('retro'),
  title: z.string().min(1),
  body_md: z.string().default(''),
  reporter: z.string().nullable().default(null),
  version_tag: z.string().nullable().default(null),
  skill_name: z.string().nullable().default(null),
  /** Optional: items split from this source, created in the same call. */
  items: z.array(proposedItemSchema).default([]),
});

export const batchInput = z.object({
  title: z.string().min(1).max(200).optional(),
  item_ids: z.array(z.number().int()).default([]),
  new_items: z.array(proposedItemSchema).default([]),
  prompt: z.string().default(''),
  force_plan: z.boolean().optional(),
  options: runOptions.optional(),
  /** a worker by name (a planner's proposal names one); options.worker_id wins */
  worker: z.string().optional(),
  /** Set when the batch comes from a planner proposal card. */
  proposal: z.object({ session_id: z.number().int(), event_id: z.number().int() }).optional(),
});

export const plannerInput = z.object({
  prompt: z.string().default(''),
  source_id: z.number().int().nullable().default(null),
  proposal: z.object({ session_id: z.number().int(), event_id: z.number().int() }).optional(),
});

export const answerInput = z.union([
  z.object({ kind: z.literal('question'), answers: z.record(z.string(), z.string()) }),
  z.object({ kind: z.literal('plan_approval'), approve: z.boolean(), feedback: z.string().optional() }),
  z.object({ kind: z.literal('cross_project'), approve: z.boolean() }),
]);

export const mergeInput = z.object({
  how: z.enum(['github', 'local']),
  method: z.enum(['squash', 'merge', 'rebase']).default('squash'),
  /** the head commit the page showed: a branch that moved on since is not merged (DISP-111) */
  sha: z.string().min(1).optional(),
});

/** `sha`: the head commit the page showed; a branch that moved on since is not approved. */
export const approveInput = z.object({ sha: z.string().min(1).optional() });

// ---------- live events (server → browser over SSE) ----------

// ---------- orchestrations ----------

export const ORCH_PHASES = ['plan', 'run', 'paused', 'done', 'stopped'] as const;
export const STEP_STATES = ['pending', 'running', 'review', 'done', 'failed', 'skipped'] as const;
export type OrchPhase = (typeof ORCH_PHASES)[number];
export type StepState = (typeof STEP_STATES)[number];
export type DeployState = 'running' | 'ok' | 'failed';

/** What a step's orchestrator was offered to deal with before the owner is told (DISP-165). */
export type StepOffer = 'fix_merge' | 'deploy' | 'no_pr';

/** One step of an orchestration's plan: one batch (one work session, one branch, one PR per changed repo). */
export interface OrchestrationStep {
  id: number;
  orchestration_id: number;
  /** its place in the plan, from 1 */
  position: number;
  title: string;
  project_id: number;
  project_key: string;
  /** what the batch's agent is told, beyond its items */
  prompt_md: string;
  item_ids: number[];
  item_keys: string[];
  /** the worker its batch runs on, by name; null: the project's or the owner's default (DISP-251) */
  worker: string | null;
  /** how much its batch's turn check tests (DISP-262); null: the repo's default level */
  check_level: CheckLevel | null;
  /** ids of the steps that must be done or skipped first */
  depends_on: number[];
  /** files it needs from earlier steps (DISP-270): a repo path, and the step whose merge brings it */
  needs: { path: string; step_id: number }[];
  state: StepState;
  note: string | null;
  child_session_id: number | null;
  /** the child's last seen "status|state|note", to tell a change from a repeat */
  seen: string | null;
  /** deploys after its merges, by repo id */
  deploys: Record<string, DeployState>;
  /**
   * when each deploy started (ISO time), by repo id; dropped when its result comes, so a failed
   * deploy with an entry got no result in time (DISP-166)
   */
  deploys_started: Record<string, string>;
  /** messages the orchestrator sent to this step's batch */
  messages_sent: number;
  /**
   * what the orchestrator was offered to deal with before the owner is told (DISP-165): a stopped
   * merge, a failed deploy, or a turn that ended with no pull request; null: nothing
   */
  offer: StepOffer | null;
  /** the messages it had sent to the batch when the offer was made */
  offer_messages: number | null;
  /** when the offer was made (ISO time) */
  offered_at: string | null;
  /** the plan marks it optional: the orchestrator may skip it without asking (DISP-119) */
  optional: boolean;
  /** the batch it runs as (API views) */
  child?: { id: number; status: SessionStatus; title: string; waiting_reason: string | null } | null;
}

/** A long-running plan over one or more projects, held by an orchestrator session. */
export interface Orchestration {
  /** the orchestrator session: also the orchestration's id */
  session_id: number;
  title: string;
  goal: string;
  /** the only projects it may read and start work in */
  project_ids: number[];
  project_keys: string[];
  phase: OrchPhase;
  paused_from: 'plan' | 'run' | null;
  plan_md: string;
  /** the stored plan has the owner's yes */
  plan_approved: boolean;
  /** counts the plans proposed: an approval names the one the owner read */
  plan_version: number;
  /** the plan version the owner was last told about, "plan ready" or "plan change to approve" (DISP-165) */
  plan_notified_version: number;
  /** the "finished" push went out (DISP-165); cleared when the owner writes to it again */
  finish_notified: boolean;
  max_children: number;
  /** the model and effort the orchestrator itself runs on ('default': the server's default model); its batches have `options` */
  model: OrchestratorModel;
  effort: (typeof EFFORTS)[number];
  /** it answers its batches' questions and plan approvals when it can; off: they all come to the owner */
  answer_children: boolean;
  /** who tells the owner about its batches (DISP-122): see NOTIFY_OWNER */
  notify_owner: NotifyOwner;
  /** what it handled without a push: batches it completed, notices it did not send; newest first */
  quiet_log: QuietLogEntry[];
  /** run options of the batches it starts */
  options: RunOptions;
  /** started by a schedule, with nobody to approve its first plan (DISP-307); cleared when the owner writes to it */
  unattended?: boolean;
  steps: OrchestrationStep[];
  /** a change of the running plan that waits for the owner's approval; the rest of the plan runs on (DISP-119) */
  proposal: PlanProposal | null;
  /** the plan's history: every change after the first approval, newest last */
  changes: PlanChange[];
  /** one line for lists: what it waits for now */
  waiting: string | null;
  /** what it and its batches cost so far */
  cost_usd: number;
  /** at this cost it is paused; null: no limit */
  cost_limit_usd: number | null;
  /** why Dispatch paused it (the cost limit) */
  paused_reason: string | null;
  /** when its next own timer wakes it (ISO time) */
  next_wake: string | null;
  /** the user who started it */
  started_by: string | null;
  status: SessionStatus;
  created_at: string;
  updated_at: string;
}

/**
 * How an orchestration tells the owner about its batches (DISP-122). needs_you: the batches send
 * nothing themselves; the orchestrator tells the owner only what needs them, several at once in one
 * push. all: every batch notifies the owner itself, as a session without an orchestrator does.
 */
export const NOTIFY_OWNER = ['needs_you', 'all'] as const;
export type NotifyOwner = (typeof NOTIFY_OWNER)[number];

export const orchestrationInput = z.object({
  goal: z.string().trim().min(1, 'Say what it should reach.'),
  title: z.string().trim().max(80).optional(),
  project_keys: z.array(z.string()).min(1, 'Pick at least one project.'),
  max_children: z.number().int().min(1).max(5).default(2),
  answer_children: z.boolean().default(true),
  notify_owner: z.enum(NOTIFY_OWNER).default('needs_you'),
  cost_limit_usd: z.number().positive().max(10_000).nullable().default(null),
  /** the orchestrator's own model and effort; left out: the starter's default (Settings) */
  model: z.enum(ORCHESTRATOR_MODELS).optional(),
  effort: z.enum(EFFORTS).optional(),
  options: runOptions.default(DEFAULT_RUN_OPTIONS),
  /** the phase of a plan that it works on (DISP-317) */
  phase_id: z.number().int().optional(),
});

/** Starts a planning session (kind 'plan', DISP-317) over these projects. */
export const planSessionInput = z.object({
  topic: z.string().trim().min(1, 'Say what you want to plan.').max(10_000),
  project_keys: z.array(z.string()).min(1, 'Pick at least one project.'),
  /** left out: the starter's default for orchestrators (Settings) */
  model: z.enum(ORCHESTRATOR_MODELS).optional(),
  effort: z.enum(EFFORTS).optional(),
});

/** A person's default model and effort for the orchestrators they start. */
export const orchestratorDefaults = z.object({ model: z.enum(ORCHESTRATOR_MODELS), effort: z.enum(EFFORTS) });
export type OrchestratorDefaults = z.infer<typeof orchestratorDefaults>;

/** What the owner can change on an orchestration while it runs. */
export const orchestrationPatch = z.object({
  max_children: z.number().int().min(1).max(5).optional(),
  cost_limit_usd: z.number().positive().max(10_000).nullable().optional(),
  answer_children: z.boolean().optional(),
  notify_owner: z.enum(NOTIFY_OWNER).optional(),
  project_keys: z.array(z.string()).min(1, 'Pick at least one project.').optional(),
  /** its title, as the owner wants it (DISP-110) */
  title: z.string().trim().min(1, 'Give it a title.').max(80).optional(),
  /** what happens when a step's batch is done: from the next merge on (DISP-109) */
  auto_merge: z.enum(AUTO_MERGE).optional(),
});
export type OrchestrationPatch = z.infer<typeof orchestrationPatch>;

export const planInput = z.object({
  plan_md: z.string().default(''),
  steps: z.array(z.object({
    /** an existing step that stays (its id from the plan status) */
    id: z.number().int().optional(),
    title: z.string().trim().min(1),
    project_key: z.string(),
    prompt: z.string().default(''),
    item_keys: z.array(z.string()).default([]),
    /** places in this list (from 1) of the steps that must finish first */
    after: z.array(z.number().int().min(1)).default([]),
    /** the orchestrator may skip it without asking (DISP-119) */
    optional: z.boolean().default(false),
    /** the worker its batch runs on, by name; unset: the project's or the owner's default (DISP-251) */
    worker: z.string().trim().min(1).optional(),
    /** how much its batch's turn check tests; unset: the repo's default level (DISP-262) */
    check_level: z.enum(CHECK_LEVELS).optional(),
    /** files it needs from earlier steps (DISP-270): a repo path, and the place of the step that commits it */
    needs: z.array(z.object({ path: z.string().trim().min(1), step: z.number().int().min(1) })).default([]),
  })).min(1, 'A plan needs at least one step.'),
});
export type PlanInput = z.infer<typeof planInput>;

/**
 * The changes an orchestrator may make to its approved plan without asking (DISP-119). Anything else
 * (architecture, usage or cost, credentials, scope, a step that holds independent work) is proposed
 * with set_plan and waits for the owner.
 */
export const MINOR_CHANGES = ['fix_blocker', 'reorder', 'reword', 'split', 'checks'] as const;
/** What a step that fixes a diagnosed blocker may touch, and nothing else. */
export const FIX_TOUCHES = ['dependency_pins', 'lockfiles', 'ci_config', 'test_config'] as const;
export const minorChangeInput = z.object({
  kind: z.enum(MINOR_CHANGES),
  /** why the change: the blocker it fixes, or what was wrong */
  reason: z.string().trim().min(1, 'Say why you change the plan.'),
  /** fix_blocker: the check that proves the fix (it runs in the new step's batch and must pass) */
  verification: z.string().trim().optional(),
  /** fix_blocker: what the new step changes */
  touches: z.array(z.enum(FIX_TOUCHES)).optional(),
  /** fix_blocker: the step_id of the step it unblocks; only the steps that wait for that one may wait for the fix */
  unblocks: z.number().int().optional(),
});
export type MinorChange = z.infer<typeof minorChangeInput>;

/** A change of the running plan that waits for the owner. */
export interface PlanProposal {
  plan_md: string;
  /** the whole plan it proposes, as set_plan got it */
  steps: PlanInput['steps'];
  /** what changes, in words */
  summary: string;
  /** pending steps that do not start until the owner answers; the others go on */
  held: number[];
  created_at: string;
}

/** One line of an orchestration's quiet log. */
export interface QuietLogEntry {
  id: number;
  session_id: number | null;
  step_id: number | null;
  text: string;
  created_at: string;
}

/**
 * One notice Dispatch sent or held back (DISP-267). outcome: pushed (to at least one device),
 * app_only (shown in open apps only: no device took a push), held (not sent; `reason` says why).
 */
export interface NoticeLogEntry {
  id: number;
  created_at: string;
  users: string[];
  title: string;
  body: string;
  url: string;
  tag: string | null;
  project_id: number | null;
  session_id: number | null;
  orchestration_id: number | null;
  /** the code path that sent it, e.g. `orchestrator.needsOwner` */
  source: string;
  outcome: 'pushed' | 'app_only' | 'held';
  reason: string | null;
  /** per device: its push service and what happened (`201`, `in focus: no push`, an error) */
  devices: { service: string; result: string }[];
  /** a newer notice with the same tag, which took its place on the devices */
  replaced_by: number | null;
}

/** One entry of the plan's history. */
export interface PlanChange {
  id: number;
  kind: (typeof MINOR_CHANGES)[number] | 'retry' | 'skip' | 'approved' | 'declined';
  decided_by: 'orchestrator' | 'owner';
  summary: string;
  reason: string;
  /** the check that proves it; its step's state says whether it passed */
  verification: string | null;
  step_id: number | null;
  created_at: string;
}

/** A page of a planning session (DISP-317): an HTML file or an image, with every version, newest first. */
export interface PlanPage { id: number; session_id: number; name: string; kind: 'html' | 'image'; versions: PageVersion[] }
export interface PageVersion { id: number; page_id: number; version: number; note: string; size: number; created_at: string }

/** What a page says about itself goes to the owner and the agent as one short line: no line breaks, no hidden characters. */
const pinText = (max: number) => z.string().transform((s) => s.replace(/[\s\p{C}]+/gu, ' ').trim().slice(0, max));
const share = z.number().transform((n) => Math.min(1, Math.max(0, n)));
/**
 * Where a comment is pinned. `selector`: the element (null on an image), `text`: what it is, e.g. `button "Continue"`,
 * `view`: the screen of the page, `x`, `y`: 0 to 1 in the element (on an image: in the image), `width`: the page's, in CSS pixels.
 */
export const pagePin = z.object({
  selector: pinText(200).nullable(), text: pinText(200), view: pinText(100),
  x: share, y: share, width: z.number().transform((n) => Math.round(Math.min(10_000, Math.max(1, n)))),
});
export type PagePin = z.infer<typeof pagePin>;
const pageCommentText = z.string().trim().min(1, 'Write a comment first.').max(4000);
export const pageCommentInput = z.object({ pin: pagePin, text: pageCommentText });
export const pageCommentPatch = z.object({ text: pageCommentText });
/** A comment on one version of a page. A draft is its writer's (the session's starter) until they send it. */
export interface PageComment {
  id: number; version_id: number; pin: PagePin; text: string;
  state: 'draft' | 'sent' | 'handled' | 'declined';
  reply: string | null; handled_version_id: number | null; created_at: string;
}

// ---------- plans and their phases (DISP-317) ----------

export const PHASE_STATUSES = ['outline', 'ready', 'running', 'done', 'dropped'] as const;
export type PhaseStatus = (typeof PHASE_STATUSES)[number];
export interface PhaseNote { id: number; text: string; author: 'agent' | 'owner'; done: boolean; created_at: string }
export interface PlanPhase {
  id: number; plan_id: number; position: number; title: string; goal: string; outline_md: string; done_when: string;
  status: PhaseStatus; dropped_reason: string | null; notes: PhaseNote[]; item_ids: number[];
  items: { key: string; title: string; status: ItemStatus }[];
  orchestration_id: number | null;
  /** "Create and start": it starts by itself once the documents are merged */
  start_when_merged: boolean;
  /** why it did not start by itself, though it was to */
  start_note: string | null;
  /** it became ready after another phase ended, and the owner has not said Later */
  next_up: boolean;
  /** its work ended: whether the goal is met, and that in words. `choose`: it is not, and the owner says what happens */
  ended: { met: boolean; text: string; choose: boolean } | null;
  /** what its orchestrator left for whoever goes on; null: it gave none */
  handover: Handover | null;
  /** what its orchestrator said of each later phase */
  looked: PhaseLook[];
}
/** What a phase's orchestrator leaves for whoever goes on: what was built, what differs from the plan, what the next phase must know, and what is left of this one. */
export interface Handover { built: string; differs: string; next: string; left: string }
/** A later phase it looked at, and why it stays (`kept`) or should change; then what became of that change. `lapsed`: the phase was dropped, merged or done before the owner answered. */
export interface PhaseLook { phase_id: number; why: string; state: 'kept' | 'open' | 'accepted' | 'declined' | 'replaced' | 'lapsed' }
/** A change of a later phase that an orchestrator proposes; null: that part stays. */
export interface PhaseChange {
  id: number; phase_id: number; from_phase_id: number; why: string;
  title: string | null; goal: string | null; outline_md: string | null; done_when: string | null;
  close_notes: number[];
  /** the parts it changes that say something else now than when it was proposed */
  moved: ('title' | 'goal' | 'outline_md' | 'done_when')[];
}
/** The plan of a planning session: the record that Dispatch keeps; the documents in the repos are its copy. */
export interface Plan {
  id: number; session_id: number; title: string; summary_md: string;
  project_keys: string[]; main_repo_id: number | null;
  /** draft: not finished yet; open: finished at least once; closed: every phase done or dropped */
  state: 'draft' | 'open' | 'closed';
  /** goes up with every change; the owner's actions name the one they saw */
  version: number;
  phases: PlanPhase[];
  documents: PlanDocuments[];
  /** what the agent proposes to make, until the owner made all of it or put it away */
  proposal: PlanFinish | null;
  removal: PhaseRemoval | null;
  /** those that wait for the owner */
  changes: PhaseChange[];
  can_edit: boolean;
  /** what the start of the ready phase says; `documents_behind`: the repos whose documents do not say what the plan says now; `cost_limit_usd`: of a start without the form */
  start: { phase_id: number; goal: string; documents_behind: string[]; input: StartInput | null; cost_limit_usd: number | null } | null;
  /** the same repos, also of a plan that is closed, or that has a proposal */
  documents_behind: string[];
}
/** What the owner picked for the start of a phase that waits for its documents. `goal` null: as Dispatch makes it when it starts; so too once the phase says something else than when they typed theirs. */
export type StartInput = Omit<z.infer<typeof orchestrationInput>, 'goal'> & { goal: string | null };
/**
 * A phase in Needs you. `next`: it is ready, and the one before it ended; `choose`: its orchestration is
 * closed with something left, and the owner says what happens with that. `changes`: how many changes of
 * the plan's phases wait for the owner.
 */
export interface InboxPhase { kind: 'next' | 'choose'; plan_id: number; phase_id: number; plan_title: string; position: number; title: string; note: string | null; changes: number; project_keys: string[] }
/** A phase the agent asks the owner to drop, or to merge into another one. */
export interface PhaseRemoval { id: number; phase_id: number; into_phase_id: number | null; reason: string }
/** The batch that holds a project's documents, and their reviews. `note`: what the owner has to know about the files. */
export interface PlanDocuments { project_key: string; session_id: number; prs: { id: number; repo: string; state: PullRequest['state']; blocked: string | null; note?: string }[] }

/** What Finish would make: only what is not there yet. Older than the plan when its `plan_version` is. */
export interface PlanFinish {
  id: number; plan_version: number;
  /** the phase that the items are for */
  phase_id: number | null;
  /** it is being made now */
  running: boolean;
  /** Dispatch's own: the documents again, as the plan is now. Claude did not propose it */
  again: boolean;
  documents: { repo_id: number; repo: string; main: boolean; folder: string; body_md: string; pages: { name: string; version: number; path: string }[] }[];
  items: { project_key: string; item: ProposedItem; page?: string }[];
  /** `ref`: `doc:<repo id>`, `item:<index in items>` or `start` */
  steps: PlanFinishStep[];
}
export interface PlanFinishStep { ref: string; kind: 'documents' | 'item' | 'start'; label: string; state: 'left_out' | 'waiting' | 'made' | 'failed'; error: string | null; url: string | null; /** it stopped on these changes by hand: the owner chooses (DISP-328) */ edits: DocsEdit[] | null }
/** What somebody changed by hand in a plan's document. `blob`: what it is now (git); `diff`: from what Dispatch wrote to that. */
export interface DocsEdit { path: string; blob: string; diff: string }
/** `over`: the documents steps whose changes by hand are written over, with the blobs that the owner was shown (DISP-328) */
export const finishCreateInput = z.object({ version: z.number().int(), leave_out: z.array(z.string()).max(500), start: z.boolean(), over: z.array(z.object({ ref: z.string(), blobs: z.array(z.string()).max(500) })).max(100).default([]) });

const planText = (max: number) => z.string().trim().max(max);
const phaseTitle = z.string().trim().min(1, 'Give the phase a title.').max(200);
/** A new phase, and with `partial()` a change of one. */
export const phaseInput = z.object({ title: phaseTitle, goal: planText(4000).default(''), outline_md: planText(20_000).default(''), done_when: planText(4000).default('') });
export const phasePatch = z.object({ title: phaseTitle.optional(), goal: planText(4000).optional(), outline_md: planText(20_000).optional(), done_when: planText(4000).optional() });
export const planPatch = z.object({ title: z.string().trim().min(1, 'Give the plan a title.').max(200).optional(), summary_md: planText(20_000).optional(), main_repo_id: z.number().int().nullable().optional() });
export const phaseNoteText = z.string().trim().min(1, 'Write a note first.').max(4000);
/** How a phase ends whose orchestration did. `into`: what is left goes to this phase; null: to a new one right after it. */
export const phaseEndInput = z.discriminatedUnion('how', [
  z.object({ how: z.literal('done') }), z.object({ how: z.literal('go_on') }),
  z.object({ how: z.literal('move'), into: z.number({ error: 'Say which phase it goes to.' }).int().nullable() }),
]);
export type PhaseEnd = z.infer<typeof phaseEndInput>;
export type PhaseInput = z.input<typeof phaseInput>;
export type PhasePatch = z.infer<typeof phasePatch>;
export type PlanPatch = z.infer<typeof planPatch>;

export type LiveEvent =
  | { t: 'hello' }
  | { t: 'session'; session: Session }
  | { t: 'session_event'; event: SessionEvent }
  | { t: 'input'; input: PendingInput }
  | { t: 'item'; item: Item }
  /** an item was deleted (DISP-246): other devices drop it from their lists and its open page */
  | { t: 'item_deleted'; id: number; project_id: number }
  | { t: 'pr'; pr: PullRequest }
  /** a project, or its repos, changed (lists and the project page refresh) */
  | { t: 'project'; key: string }
  /** finished sessions' leftovers were cleaned up */
  | { t: 'cleanup' }
  /** a notification: open apps show it in the page (devices with the app in focus get no system notification) */
  /** `to`: the users it is for (DISP-65); the server's stream sends it to their tabs only and leaves `to` out */
  | { t: 'notice'; notice: { title: string; body: string; url: string; tag?: string }; to?: string[] }
  /** the check commands running now for a session's merges, with their progress (empty: none, DISP-5) */
  | { t: 'check'; session_id: number; checks: CheckRun[] }
  /** an orchestration, its plan or one of its steps changed */
  | { t: 'orchestration'; orchestration: Orchestration }
  /** a session's manual tests changed (DISP-314); the id only: this goes to everyone, the tests are its driver's */
  | { t: 'manual_tests'; session_id: number }
  /** a planning session's pages, or the comments on them, changed (DISP-317); only the id, as drafts are the starter's */
  | { t: 'pages'; session_id: number }
  /** a plan, its phases or its documents changed (DISP-317); only the id, as what one may do with it differs by person */
  | { t: 'plan'; plan_id: number }
  /** Dispatch's own updates changed (DISP-112): the Updates section reads again */
  | { t: 'update' };

// ---------- Dispatch's own updates (DISP-112) ----------

/** What the last look at the release branch found. */
export interface UpdateState {
  checked_at: string | null;
  /** the server's commit the numbers below were worked out for */
  for_sha: string | null;
  /** the newest commit of the release branch */
  commit: { sha: string; date: string } | null;
  /** the highest version tag on the release branch; `ahead`: it is newer than what the server runs */
  tag: { name: string; sha: string; ahead: boolean } | null;
  /** commits between the server's and the newest (null: not known, e.g. the server does not know its own) */
  behind_by: number | null;
  /** the server's commit is on the release branch */
  on_branch: boolean;
  /** the first lines of those commits, newest first (at most 20) */
  commits: { sha: string; subject: string }[];
  /** the commits past the server's on the release branch, as far as one look at GitHub reads them, and the workers' commits past it when far behind (DISP-194, DISP-220): a worker on one of them is newer than the server */
  ahead_shas: string[];
  error: string | null;
}

/** `auto`: update without a person, in wait mode; `follow`: every commit of the branch, or version tags only. */
export const updateSettings = z.object({ auto: z.boolean(), follow: z.enum(['commits', 'tags']) });
export type UpdateSettings = z.infer<typeof updateSettings>;

export const UPDATE_STATES = ['running', 'ok', 'failed', 'rolled_back'] as const;
export type UpdateRunState = (typeof UPDATE_STATES)[number];

/** One update of the server or of a worker: the log on the admin page. */
export interface UpdateRow {
  id: number;
  target: 'server' | 'worker';
  worker_id: number | null;
  worker_name: string | null;
  /** 'auto', or the user who pressed "Update now" */
  triggered_by: string;
  from_sha: string | null;
  to_sha: string;
  to_tag: string | null;
  state: UpdateRunState;
  detail: string | null;
  created_at: string;
  ended_at: string | null;
}

export interface UpdateWorker {
  id: number;
  name: string;
  connected: boolean;
  sha: string | null;
  updatable: boolean;
  /** why it cannot update */
  why: string | null;
  /** against the server's commit; `newest`: on the release branch's newest commit, which the server is not (DISP-194) */
  status: 'current' | 'behind' | 'updating' | 'failed' | 'newer' | 'newest' | 'unknown';
}

/** GET /api/update: all the Updates section shows. */
export interface UpdateInfo {
  /** owner/name on GitHub, or null: not set */
  repo: string | null;
  branch: string;
  version: { sha: string | null; tag: string | null };
  /** how the server updates: itself (the launcher), by a worker's command (an image), or not */
  mode: 'self' | 'worker' | 'none';
  mode_why: string | null;
  state: UpdateState;
  settings: UpdateSettings;
  /** what the server would update to now */
  target: { sha: string; tag: string | null } | null;
  /** an update started by hand that is not finished */
  rollout: { sha: string; tag: string | null; by: string; /** the commit the server ran when it was started */ from?: string | null } | null;
  /** why the next step has not started */
  waiting: string[];
  workers: UpdateWorker[];
  log: UpdateRow[];
}

export function itemKey(projectKey: string, n: number) {
  return `${projectKey}-${n}`;
}
