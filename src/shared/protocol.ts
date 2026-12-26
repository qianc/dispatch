// Messages on the internal WebSocket between server and worker.
import type { ClaudeAccountInfo, LoginHelp } from './accounts.ts';
import type { CheckProgress } from './checkProgress.ts';
import type { GeneratorItem } from './generatorItems.ts';
import type { OrchPhase, ReleaseInfo, WorkerFacts } from './types.ts';
import type { DocsEdit, InputAnswer, Item, PendingInputPayload, Repo, SessionEventBody, SessionOptions, SessionKind, SessionStatus, Source } from './types.ts';

export interface StartSpec {
  session_id: number;
  kind: SessionKind;
  project_key: string;
  project_name: string;
  importance_scale: string[];
  effort_scale: string[];
  title: string;
  branch: string | null; // null for planner sessions
  repos: Repo[];
  items: Item[];
  source: Source | null;
  prompt: string; // first user message
  force_plan: boolean;
  options: SessionOptions;
  /** Claude account to run on (null = legacy default); the worker holds the credentials */
  claude_account: string | null;
  /** the project's GitHub account: token for git/gh and the commit identity */
  github_account: string | null;
  /** the starter's own GitHub account (DISP-63): when set, the worker uses it instead of its env accounts (memory only) */
  github?: GithubCred | null;
  resume: string | null; // sdk session id
  /** Text sent right after resume, when a session is restarted rather than continued by the user. */
  resume_note: string | null;
  /** planner sessions: the workers it can place work on, and the project's text on where work runs */
  workers?: PlannerWorker[];
  placement_md?: string;
  /** the project lets agents change the title and description of its items (DISP-93; an orchestrator: one of its projects does) */
  agents_edit_items?: boolean;
  /** work sessions and scheduled runs: the projects they may also file items into (DISP-126) */
  neighbours?: { key: string; name: string; importance_scale: string[]; effort_scale: string[] }[];
  /** a scheduled planner run (DISP-13): it starts what it picks, within this scope, unwatched */
  schedule?: { name: string; scope_md: string; max_batches: number };
  /** a run (DISP-296): a scheduled planner that carries out a run kind's brief on these repos (of its project) */
  run?: { kind: string; title: string; brief: string; repos: string[]; auto_merge: boolean };
  /** a GitHub check (DISP-258): a planner that reads GitHub's findings, files items and proposes fixes */
  github_check?: boolean;
  /** its GitHub repos ("owner/name") whose default branch requires signed commits (DISP-282): the worker refuses them if it cannot sign */
  signed_repos?: string[];
  /** the Assistant chat: the model its owner picked for it (DISP-298); none: the worker's own chat model */
  chat_model?: string;
  /** release sessions: what to release (the worker takes command and notes from its own config) */
  release?: ReleaseInfo;
  /** orchestrator sessions: the goal, the projects it spans, and the plan as it stands */
  orchestration?: {
    goal: string;
    phase: OrchPhase;
    projects: { key: string; name: string; importance_scale: string[]; effort_scale: string[]; repos: string[]; agents_edit_items?: boolean }[];
    max_children: number;
    /** it gets its batches' questions first */
    answer_children?: boolean;
    /** the plan with each step's state, and which steps can start now */
    status_md: string;
    /** a scheduled run nobody watches (DISP-307): its first plan approves itself */
    unattended?: boolean;
    /** it builds this phase of a plan (DISP-317): it gets the plan before each message, notes on later phases, and hands over at the end */
    plan_phase?: { plan_title: string; position: number; count: number };
  };
  /** a planning session's projects, and the folder and setup command of each of their repos (DISP-317) */
  plan?: { projects: { key: string; name: string; description: string; repos: { dir: string; setup_command: string | null }[] }[] };
}

/** A user's own GitHub credential, sent for the sessions they started (DISP-63). */
export interface GithubCred {
  token: string;
  login: string;
  git_name: string;
  git_email: string;
}

export interface PlannerWorker {
  name: string;
  description: string;
  connected: boolean;
  local_repo_dirs: string[];
  claude_accounts: string[];
  github_accounts: string[];
  /** repos with env files on it, <owner>/<name> (DISP-44) */
  repo_envs?: string[];
}

export type ServerToWorker =
  /**
   * `turn_id` (start, send): names this write. The worker repeats the last one it got per session
   * in its statuses (`ack`) and hello (`acks`): the server sees which turn a status speaks for, and
   * whether a write was lost (DISP-202, DISP-203). An older server sends none.
   */
  | { t: 'start'; spec: StartSpec; turn_id?: string }
  | { t: 'send'; session_id: number; text: string; spec: StartSpec; turn_id?: string }
  | { t: 'answer'; session_id: number; local_id: string; answer: InputAnswer }
  | { t: 'interrupt'; session_id: number }
  | { t: 'close'; session_id: number }
  | { t: 'rpc_result'; req_id: string; ok: boolean; data?: unknown; error?: string }
  | { t: 'cmd'; req_id: string; cmd: WorkerCommand }
  /**
   * run the repo's deploy command on its merged default branch (DISP-37). No reply: a deploy often
   * restarts the server, so the result comes as `deploy_result`, kept until the server is back.
   * `github`: the starter's credential (DISP-63; the session may be closed by now), null: the
   * worker's env accounts; absent (an older server): the session's, while it lives.
   */
  | { t: 'deploy'; session_id: number; repo: Repo; github?: GithubCred | null }
  /** the answer to each hello: the commit the server runs (DISP-112). An older worker ignores it. */
  | { t: 'welcome'; version: string | null }
  /**
   * update the server (an image has no checkout to update itself): run your own
   * `server_update_command` for this commit (DISP-112). No reply: the server restarts, so the result
   * comes as `update_result`. `prev`: the commit to go back to when the new one does not come up.
   */
  | { t: 'server_update'; update_id: number; sha: string; prev: string | null };

export type WorkerCommand =
  | { c: 'push_branch'; repo: Repo; session_id: number; branch: string; github?: GithubCred | null }
  /**
   * write a plan's documents to the branch of its documents batch, as one commit, and push it
   * (DISP-317; capability `docs`). `replaces`: the paths in `folder` that Dispatch is known to have
   * written; those that are not in `files` go. What else is in the folder is somebody's: it stays, and is
   * not written over. `fixed`: the documents stay in this folder, so a refusal
   * offers no other one. `wrote` (capability `docs_edits`, DISP-328): for each path that Dispatch wrote, also those that
   * another call is for, and for each of `files`: the git blobs it may write over (what it wrote there or is about to, and
   * what the owner gave up). When a file that it wrote holds something else, nothing is written and the answer has
   * `edited`. `wrote_at`: the last commit that Dispatch wrote; what it has may go too (written before the blobs were kept).
   * `message` starts with DOCS_COMMIT. `signed`: the repo's default branch requires signed commits. Answers a DocsAnswer
   */
  | { c: 'commit_docs'; spec: DocsSpec; repo: Repo; folder: string; files: DocFile[]; replaces?: string[]; wrote?: Record<string, string[]>; wrote_at?: string | null; fixed?: boolean; message: string; github?: GithubCred | null; signed?: boolean }
  /** `items`: the export for the repo's generate command (DISP-56), when it has one */
  /** sha: the branch commit the caller looked at; the worker refuses (moved) when the branch is elsewhere (DISP-232) */
  /** `squash`: one squashed commit instead of a merge commit; `signed`: the default branch requires signed commits (DISP-282) */
  | { c: 'merge_local'; repo: Repo; branch: string; message: string; items?: GeneratorItem[]; github?: GithubCred | null; sha?: string; ci_green?: boolean; squash?: boolean; signed?: boolean }
  /** last_sha: the branch's last known commit (merged or not, once the branch is deleted) */
  | { c: 'branch_status'; repo: Repo; branch: string; last_sha?: string | null }
  /** a file from a repo's default branch, or from a host folder (must be in ASSISTANT_READ_DIRS) */
  | { c: 'read_file'; repo?: Repo; base_dir?: string; path: string }
  /** check a folder is a git repo we may use (LOCAL_REPO_DIRS) and read its default branch */
  | { c: 'inspect_local_repo'; path: string }
  /** a local repo's session branch: diff against the default branch */
  | { c: 'branch_diff'; repo: Repo; branch: string; merged_sha?: string; fork_sha?: string | null }
  /** what a finished session left on disk (worktrees, its branch, merged or not) */
  | { c: 'leftovers'; session_id: number; repos: Repo[]; branch: string | null; merged_repo_ids: number[]; merged_heads?: MergedHead[] }
  /** remove a finished session's worktrees, and its branch where merged */
  /** the newest version tag on a repo's default branch, and its VERSION file; or those of one release line (DISP-309) */
  | { c: 'release_version'; repo: Repo; tag_prefix?: string; version_file?: string }
  /**
   * A channel release's commits (DISP-280): the default branch's commits in from..list_to (first
   * parent), and which items have work in from..to (by their PR commits, else by their key in a message)
   */
  | { c: 'release_range'; repo: Repo; from: string | null; to: string; list_to: string; items: { key: string; shas: string[] }[] }
  /** is this Claude account signed in on the worker (DISP-60)? Answers a ClaudeAccountInfo */
  | { c: 'check_login'; account: string | null }
  /** a short title for an orchestration from its goal, by a small model (DISP-110). Answers { title } */
  | { c: 'make_title'; goal: string; projects: string[]; account: string | null }
  | { c: 'tidy'; session_id: number; repos: Repo[]; branch: string | null; merged_repo_ids: number[]; merged_heads?: MergedHead[]; delete_merged: boolean; force: boolean }
  /**
   * update yourself to this commit of your own release branch, if nothing is working (DISP-112).
   * Answers a SelfUpdateAnswer at once; how the update went comes later as `update_result`.
   */
  | { c: 'self_update'; sha: string; update_id: number };

/** The documents batch that a plan's documents belong to. */
export interface DocsSpec { session_id: number; branch: string; project_key: string }
/** `path`: in the plan's folder; `data`: base64 */
export interface DocFile { path: string; data: string }
/** How the message of each commit with a plan's documents starts: the worker knows its own commits by it. */
export const DOCS_COMMIT = 'Plan: ';
/** `sha` null: the branch has these files already. `head`: the branch's commit, with the files. `ignored`: the repo ignores them; they are committed anyway. */
export interface DocsAnswer {
  sha: string | null;
  head: string;
  ignored?: true;
  /** the git blob of each file that was written, or that may be written over, by its path in the folder */
  blobs?: Record<string, string>;
  /** these were changed by hand since Dispatch wrote them, so nothing was written (DISP-328) */
  edited?: DocsEdit[];
}


/**
 * The head commit of a merged PR of the session (DISP-318): its branch is merged up to there, and
 * what came later is not. `merged_repo_ids` is for workers from before it, which take a repo with
 * one merged PR as merged.
 */
export interface MergedHead { repo_id: number; sha: string }

/** A worker's answer to `self_update`. */
export type SelfUpdateAnswer =
  /** it stops now and updates */
  | { state: 'started' }
  /** something is working: ask again later */
  | { state: 'busy'; reasons: string[] }
  /** it runs this commit already, or a newer one */
  | { state: 'ahead' }
  /** it cannot, or the commit is not one of its release branch */
  | { state: 'refused'; reason: string };

/**
 * `ack`: the `turn_id` of the last start or send the worker had handed to the session when it wrote this.
 * `queued` (only in a hello): this status waits in the worker's outbox and comes right after the hello.
 * `changes` (a work session's idle): whether a checkout has commits or files its default branch lacks; absent: not known (DISP-274).
 */
export type StatusMsg = { t: 'status'; session_id: number; status: SessionStatus; sdk_session_id?: string; model?: string; error?: string; limit?: { resets_at: string | null }; unclean?: string; ack?: string; queued?: boolean; changes?: boolean };

export type WorkerToServer =
  /**
   * `statuses`: per live session, the last status this worker wrote to a link (with the newest
   * sdk_session_id it reported). A write on a half-open link is lost: the server corrects what it
   * missed from these (DISP-197). An older worker sends none; an older server ignores them.
   * Also per session closed since the last hello, its last status (DISP-248).
   * `acks`: per live session (by id), the `turn_id` of the last start or send it got (DISP-203).
   * `waiting`: the `local_id`s of the questions its sessions still wait on: an answer lost on the
   * link is sent again (DISP-239 #26).
   * `deploys`: the repos (by id) whose deploy it runs, or whose result waits in its outbox. A deploy
   * the server sent that is not here was cut off, by a restart of the worker (DISP-221).
   */
  | { t: 'hello'; live: number[]; claude_accounts?: ClaudeAccountInfo[]; facts?: WorkerFacts; statuses?: StatusMsg[]; acks?: Record<string, string>; waiting?: string[]; deploys?: number[] }
  /** the worker's free session slots changed (it can serve several servers) */
  | { t: 'slots'; free: number }
  /** the worker did not start a session: 'busy' (no free slot) or why it is not allowed */
  | { t: 'refused'; session_id: number; reason: string }
  /**
   * something the owner should know now (login needed, rate limit): shown in the session and pushed.
   * `login`: the session stopped because its account is not signed in (DISP-60)
   */
  | { t: 'notice'; session_id: number; title: string; body: string; login?: LoginHelp }
  /**
   * `limit` (with running): the turn stopped on the account's usage limit; the runner waits and goes on
   * after the reset (DISP-108). `unclean` (with idle): why the turn did not end cleanly. `model`
   * (with running): the model Claude says the session runs on (DISP-117).
   */
  | StatusMsg
  /** images: base64 images from a tool result (e.g. Read of a png); the server stores them as files */
  | { t: 'event'; session_id: number; body: SessionEventBody; images?: { media_type: string; data: string }[] }
  | { t: 'input_request'; session_id: number; local_id: string; payload: PendingInputPayload }
  /**
   * the repo's check command, run in the session's worktree before a turn is reported done (DISP-15):
   * its progress while it runs, then `done` (no `done` and no progress: it was stopped)
   */
  | { t: 'session_check'; session_id: number; repo_id: number; command?: string; progress?: CheckProgress; done?: { ok: boolean; duration_ms: number; units: number } }
  | { t: 'rpc'; req_id: string; session_id: number; method: RpcMethod; params: unknown }
  | { t: 'cmd_result'; req_id: string; ok: boolean; data?: unknown; error?: string }
  /** a long command's progress so far (merge_local: its check command's test progress, DISP-5) */
  | { t: 'cmd_progress'; req_id: string; data: unknown }
  /** a deploy command finished (DISP-37): `output` is the end of what it printed */
  | { t: 'deploy_result'; session_id: number; repo_id: number; ok: boolean; sha: string | null; output: string; duration_ms: number }
  /**
   * how an update ended (DISP-112): the worker's own (after `self_update`), or the server's (after
   * `server_update`). Kept in the worker's outbox until the server is there. `not_now`: the worker
   * said it would stop, and then work came in before it did: nothing happened, ask again later.
   */
  | { t: 'update_result'; update_id: number; target: 'worker' | 'server'; ok: boolean; rolled_back: boolean; from: string | null; to: string; error?: string; log_tail?: string; not_now?: boolean };

/** Calls the agent's `dispatch` MCP tools make back into the server. */
export type RpcMethod = 'list_items' | 'get_item' | 'get_image' | 'add_to_batch' | 'release_from_batch' | 'create_item' | 'add_comment' | 'propose' | 'release_items'
  /** a work session ends itself when its turn changed nothing (DISP-290) */
  | 'end_session'
  /** images pasted into the chat (DISP-34): read one, or attach one to an item */
  | 'get_chat_image' | 'attach_image'
  /** planner and discussion chats reach another project, each call approved by the owner (DISP-55) */
  | 'cross_project' | AssistantMethod
  /** a GitHub check reads what GitHub reports for its project's repos (DISP-258) */
  | 'github_findings'
  /** a run merges a dependency bot's PR, or writes its report (DISP-294, DISP-295) */
  | 'merge_pr' | 'report_findings'
  /** an orchestrator's plan and its steps */
  /** a planning session's pages (DISP-317) */
  /** and its plan: the agent writes phases and notes, and proposes to drop one */
  | 'set_plan_info' | 'set_phases' | 'note_phase' | 'close_note' | 'propose_phase_removal' | 'propose_finish'
  | 'publish_page' | 'page_content' | 'page_comments' | 'answer_comment'
  | 'set_plan' | 'start_step' | 'update_step' | 'get_session' | 'finish' | 'cannot_run'
  /** an orchestrator changes its approved plan by itself when the change is minor, or retries a failed step once (DISP-119) */
  | 'amend_plan' | 'retry_step'
  /** an orchestrator and its batches: answer a batch's question, hand it to the owner, write to a batch */
  | 'answer_session' | 'hand_to_owner' | 'send_to_session'
  /** an orchestrator's own timer */
  | 'wake_me_in';

export type AssistantMethod =
  | 'inspect_github_repo' | 'list_projects' | 'create_project' | 'update_project' | 'set_project_state' | 'add_repo' | 'edit_repo' | 'remove_repo'
  | 'list_schedules' | 'create_schedule' | 'update_schedule' | 'delete_schedule'
  | 'list_items' | 'create_items' | 'update_item' | 'create_source' | 'list_sessions' | 'propose_session' | 'import_sections' | 'read_session' | 'list_notices';
