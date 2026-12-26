// One server this worker serves: its connection, its sessions (ids are per server), its workspaces
// and what it may use. The worker's slots are shared by all its links (see Slots).
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import WebSocket from 'ws';
import type { ClaudeAccountInfo } from '../shared/accounts.ts';
import type { DocsAnswer, GithubCred, RpcMethod, SelfUpdateAnswer, ServerToWorker, StartSpec, StatusMsg, WorkerCommand, WorkerToServer } from '../shared/protocol.ts';
import { CHAT_KINDS, repoFolder, type Repo, type WorkerFacts, type WorkerVersion } from '../shared/types.ts';
import { serverAppUrl, serverGithubAccount, type ServerEntry } from './config.ts';
import { FakeRunner } from './fakeRunner.ts';
import { findBrowser } from './browser.ts';
import { serverRoot } from './layout.ts';
import { Secrets } from './secrets.ts';
import { ClaudeRunner, insideDirs, type AgentRunner, type RunnerDeps, type RunnerOptions } from './runner.ts';
import { runServerUpdate, type ServerUpdateOptions } from './serverUpdate.ts';
import { agentCheck, checkRetries, mappedTests, quickWithTests, TurnCheck, turnChecks } from './turnCheck.ts';
import { checkTimeoutMs, PLAN_DIR, run, Workspaces } from './workspace.ts';
import { signingStatus, workerSigning } from './signing.ts';
import { signingRefusal } from '../shared/signing.ts';

/** CLAUDE.md / AGENTS.md of these folders, as prompt context. */
async function ruleFiles(dirs: string[], names = ['CLAUDE.md', 'AGENTS.md']) {
  const out: { label: string; text: string }[] = [];
  for (const d of dirs) {
    for (const name of names) {
      const f = resolve(d, name);
      if (existsSync(f)) out.push({ label: `${name} from ${d}`, text: (await readFile(f, 'utf8')).slice(0, 30_000) });
    }
  }
  return out;
}

/** Agent sessions running on this worker, over all servers. Chats take no slot (as on the server). */
/** An orchestrator's turn text, after what came into its checkouts since its last turn (DISP-259). */
export function movedNote(moved: string[], text: string) {
  return moved.length ? `Note from Dispatch: your checkouts are on the newest default branches now. What came in since your last turn:\n${moved.join('\n')}\n\n${text}` : text;
}

/** A planning session that goes on without the folder it had (DISP-317). */
const EMPTY_PLAN_NOTE = 'Note from Dispatch: your folder `_plan` is empty: its files were deleted when this session ended. What you published is kept: `restore_page` brings a page back into it.';

/** What an orchestrator's checkouts, prompt and tools are made of: its projects and their repos' folders (DISP-167), and whether it builds a phase (DISP-317). */
function scopeOf(spec: StartSpec) {
  return JSON.stringify([spec.orchestration?.projects.map((p) => [p.key, p.name, p.repos, p.importance_scale, p.effort_scale]), spec.repos.map((r) => [r.id, repoFolder(r)]), !!spec.orchestration?.plan_phase]);
}

export class Slots {
  readonly max: number;
  private busy = new Set<string>();
  /** the worker is about to update itself: no slot is free, for any server (DISP-112) */
  private draining = false;
  links: ServerLink[] = [];

  constructor(max: number) {
    this.max = max;
  }

  get free() {
    return this.draining ? 0 : Math.max(0, this.max - this.busy.size);
  }

  /** Take no new agent session (true), or take them again (false). */
  drain(on: boolean) {
    if (this.draining === on) return;
    this.draining = on;
    for (const l of this.links) l.sendSlots();
  }

  has(key: string) {
    return this.busy.has(key);
  }

  set(key: string, busy: boolean) {
    const before = this.busy.size;
    if (busy) this.busy.add(key);
    else this.busy.delete(key);
    if (this.busy.size !== before) for (const l of this.links) l.sendSlots();
  }
}

export interface LinkShared {
  fake: boolean;
  /** runner options; the link sets its own read dirs */
  opts: RunnerOptions;
  /** each server's folders are WORKSPACES_DIR/servers/<name>, whatever its place in worker.json (DISP-62) */
  workspacesDir: string;
  slots: Slots;
  claudeAccounts: () => ClaudeAccountInfo[];
  /** whether a Claude account is signed in now (DISP-60) */
  checkLogin?: (name: string | null) => ClaudeAccountInfo;
  /** a short title for an orchestration's goal, on a Claude account (DISP-110) */
  makeTitle?: (goal: string, projects: string[], account: string | null) => Promise<string>;
  githubAccounts: string[];
  gitEnv: ConstructorParameters<typeof Workspaces>[2];
  remoteBase: string;
  /** every secret the worker knows: scrubbed from all it sends (DISP-63) */
  secrets?: Secrets;
  /** the commit this worker runs, and whether it can update itself (DISP-112) */
  version?: WorkerVersion;
  /** a server asks the worker to update itself (see updateGate.ts) */
  selfUpdate?: (from: ServerLink, sha: string, updateId: number) => Promise<SelfUpdateAnswer>;
  /** how a server's update command runs here (see serverUpdate.ts) */
  serverUpdate?: ServerUpdateOptions;
}

export class ServerLink {
  readonly entry: ServerEntry;
  private shared: LinkShared;
  private opts: RunnerOptions;
  readonly workspaces: Workspaces;
  private runners = new Map<number, AgentRunner>();
  /** sessions whose workspace is still being prepared; messages for them (and their `turn_id`) wait here */
  private starting = new Map<number, { text: string; turn?: string }[]>();
  /** Stops a starting session's setup command when it is closed (DISP-186). */
  private startAborts = new Map<number, AbortController>();
  private kinds = new Map<number, StartSpec['kind']>();
  /** work sessions' checks before a turn is reported done (DISP-15); kept across runner restarts */
  private turnChecks = new Map<number, TurnCheck>();
  /** sessions that act as their starter's own GitHub account (DISP-63): memory only, until the session closes */
  private creds = new Map<number, GithubCred>();
  /** orchestrators: the scope their runner started with, and its checkouts (DISP-167) */
  private scopes = new Map<number, string>();
  private launched = new Map<number, Repo[]>();
  private secrets: Secrets;
  /** messages produced while the server connection is down; flushed on reconnect so nothing is lost */
  private outbox: WorkerToServer[] = [];
  /**
   * Per session, the last status written to a link (not to the outbox): the next hello repeats it,
   * as a write on a half-open link is lost (DISP-197).
   */
  private lastStatus = new Map<number, StatusMsg>();
  /**
   * Per session, the `turn_id` of the last start or send from the server, set when its text is handed
   * to the runner (not when it arrives: a hosted fetch comes first, DISP-234): each status names it
   * (`ack`), and the hello repeats it, so the server knows which turn a status ends and which of
   * its writes were lost (DISP-202, DISP-203).
   */
  private received = new Map<number, string>();
  /** runners the server closed: a message that waited for a fetch is not started again for them */
  private dropped = new WeakSet<AgentRunner>();
  private rpcWaiting = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  /** what runs now for the server besides sessions (commands, deploys, pushes), by what it is (DISP-112) */
  private jobs = new Map<string, number>();
  private ws: WebSocket | null = null;
  private stopped = false;
  /** the worker stops for its own update: the link is down until it is back (DISP-112) */
  private paused = false;
  /** counts the pauses: a connection from before one is not used after it */
  private epoch = 0;
  /** the commit the server said it runs, in its answer to our last hello (DISP-112) */
  serverVersion: string | null = null;
  /** The server pings every 20 s (workerHub). Hearing nothing for this long means the connection
   * is dead but not closed (laptop slept, NAT entry gone): drop it and reconnect. */
  silenceMs = 60_000;
  /**
   * A link up this long was fine: the next reconnect starts at 1 s again. One closed sooner backs off,
   * and one the server replaced (close 4000: another worker uses this token) waits `replacedMs`, so
   * two of them do not kick each other off once a second (DISP-248 #87).
   */
  stableMs = 30_000;
  replacedMs = 5 * 60_000;

  constructor(entry: ServerEntry, shared: LinkShared) {
    this.entry = entry;
    this.shared = shared;
    this.secrets = shared.secrets ?? new Secrets();
    const root = serverRoot(shared.workspacesDir, entry.name);
    // this server's hosted repos are at its own address, with this worker's token for it
    // git for a repo of this server: the project's GitHub account, else the first this server is allowed here
    const gitEnv = (repo: Repo) => shared.gitEnv?.({ ...repo, github_account: serverGithubAccount(entry, repo.github_account) }) ?? {};
    this.workspaces = new Workspaces(root, shared.remoteBase, gitEnv, { base: `${serverAppUrl(entry.url)}/git`, token: entry.token }, entry.repo_env_dir);
    // agents get no git access to hosted repos: they commit, and the worker pushes hosted branches
    // (pushHostedBranches). Their env is the worker's own, so a WORKER_TOKEN set there reaches them
    // too; the README accepts that (an agent can read what the worker process can).
    // agents report to the server that started them (DISPATCH_URL beats a repo's or machine's default)
    const appUrl = serverAppUrl(entry.url);
    const sessionEnv = shared.opts.sessionEnv;
    this.opts = {
      ...shared.opts,
      assistantReadDirs: entry.read_dirs,
      sessionEnv: (spec) => ({ ...(sessionEnv ? sessionEnv(spec) : process.env), DISPATCH_URL: appUrl }),
    };
  }

  private slotKey(id: number) {
    return `${this.entry.name}:${id}`;
  }

  /** Count `fn` as work that a restart of the worker would cut off. */
  private async job<T>(what: string, fn: () => Promise<T>): Promise<T> {
    this.jobs.set(what, (this.jobs.get(what) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const n = (this.jobs.get(what) ?? 1) - 1;
      if (n > 0) this.jobs.set(what, n);
      else this.jobs.delete(what);
    }
  }

  /**
   * What this worker does for this server now that a restart would cut off; empty: it is in wait
   * mode for it (DISP-112). A session at the end of its turn, or waiting for the usage limit, is not
   * in the list: it goes on after a restart.
   */
  busyReasons(): string[] {
    const out: string[] = [];
    for (const id of this.starting.keys()) out.push(`session ${id} is starting`);
    for (const [id, r] of this.runners) {
      const a = r.activity();
      if (a) out.push(`session ${id} ${a}`);
    }
    for (const [id, tc] of this.turnChecks) if (tc.running) out.push(`session ${id} runs its check`);
    out.push(...this.jobs.keys());
    // results that wait for the server (a deploy's, a turn's end) are only in memory
    if (this.outbox.length) out.push(`${this.outbox.length} message${this.outbox.length === 1 ? ' for the server waits' : 's for the server wait'} to be sent`);
    return out;
  }

  /** What this server is told about the worker: only the accounts and folders it may use. */
  async facts(): Promise<WorkerFacts> {
    const claude = this.shared.claudeAccounts().filter((a) => this.allowedClaude(a.name));
    return {
      os: `${process.platform}${process.env.WSL_DISTRO_NAME ? ' (WSL)' : ''}`,
      hostname: hostname(),
      slots: this.shared.slots.max,
      free_slots: this.shared.slots.free,
      claude_accounts: claude,
      github_accounts: this.shared.githubAccounts.filter((a) => this.allowedGithub(a)),
      local_repo_dirs: this.entry.local_repo_dirs,
      releases: this.entry.releases,
      repo_envs: await this.workspaces.overlays().catch(() => []),
      optional_plugins: (this.shared.opts.optionalPlugins ?? []).map((p) => p.name),
      // runs a session as its user's own GitHub account (DISP-63); knows the update messages (DISP-112);
      // runs planning sessions, writes plan documents, and has a browser for pages (DISP-317; the fake runner needs none)
      caps: ['github_cred', 'self_update', 'plan', 'docs', 'docs_edits', 'phases', ...(this.shared.fake || findBrowser(process.env) ? ['browser'] : [])],
      signing: await workerSigning(this.workspaces.root).catch(() => []),
      ...(this.version() ? { version: this.version() } : {}),
    };
  }

  /** The worker's version, and whether it has a command that updates this server. */
  private version(): WorkerVersion | undefined {
    const v = this.shared.version;
    if (!this.entry.server_update_command) return v;
    return { ...(v ?? { sha: null, updatable: false }), server_update: true };
  }

  private allowedClaude(name: string | null) {
    return !this.entry.claude_accounts || this.entry.claude_accounts.includes(name ?? 'default');
  }

  private allowedGithub(name: string | null) {
    return !this.entry.github_accounts || (name !== null && this.entry.github_accounts.includes(name));
  }

  send(msg: WorkerToServer) {
    if (msg.t === 'status' && !CHAT_KINDS.includes(this.kinds.get(msg.session_id) ?? 'work')) {
      // a session holds a slot while it works; a finished turn frees it
      if (msg.status === 'running') this.shared.slots.set(this.slotKey(msg.session_id), true);
      if (['idle', 'failed', 'completed', 'stopped'].includes(msg.status)) this.shared.slots.set(this.slotKey(msg.session_id), false);
    }
    if (msg.t === 'status' && msg.ack === undefined && this.received.has(msg.session_id)) msg = { ...msg, ack: this.received.get(msg.session_id) };
    msg = this.secrets.scrub(msg);
    if (msg.t === 'status') {
      // one in the outbox goes out after the hello: the hello does not repeat an older one
      const sdk = msg.sdk_session_id ?? this.lastStatus.get(msg.session_id)?.sdk_session_id;
      if (this.ws?.readyState === WebSocket.OPEN) this.lastStatus.set(msg.session_id, sdk ? { ...msg, sdk_session_id: sdk } : msg);
      else this.lastStatus.delete(msg.session_id);
    }
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
    // a tool result's screenshots stay out of memory while the server is away: hours of them add up (DISP-248 #88)
    else if (msg.t === 'event' && msg.images) this.outbox.push({ t: 'event', session_id: msg.session_id, body: msg.body });
    // rpc calls time out on their own and are retried by the agent; old progress is of no use
    else if (msg.t !== 'rpc' && msg.t !== 'slots' && msg.t !== 'cmd_progress' && !(msg.t === 'session_check' && msg.progress)) this.outbox.push(msg);
  }

  sendSlots() {
    if (this.ws?.readyState === WebSocket.OPEN) this.write(this.ws, { t: 'slots', free: this.shared.slots.free });
  }

  /** Every message to the server goes out scrubbed of the secrets this worker knows (DISP-63). */
  private write(sock: WebSocket, msg: WorkerToServer) {
    sock.send(JSON.stringify(this.secrets.scrub(msg)));
  }

  /** A user's GitHub credential for a session (DISP-63): remembered while it lives, its token never sent back. */
  private remember(sessionId: number, cred: GithubCred | null | undefined) {
    if (!cred) return void this.creds.delete(sessionId);
    this.secrets.add(cred.token);
    this.creds.set(sessionId, cred);
  }

  private rpcFor(sessionId: number) {
    return (method: RpcMethod, params: unknown) =>
      new Promise<unknown>((resolve, reject) => {
        const req_id = randomUUID();
        this.rpcWaiting.set(req_id, { resolve, reject });
        this.send({ t: 'rpc', req_id, session_id: sessionId, method, params });
        setTimeout(() => {
          if (this.rpcWaiting.delete(req_id)) reject(new Error('Dispatch server did not answer in time'));
        }, 60_000);
      });
  }

  /** Folders an item's discussion may read: repo checkouts, plus the folder its imported source came from. */
  private async discussContext(spec: StartSpec) {
    const dirs: string[] = [];
    if (spec.repos.length) {
      await this.workspaces.prepare(spec); // read-only detached checkouts (branch is null)
      dirs.push(...spec.repos.map((r) => this.workspaces.repoDir(spec.session_id, r)));
    }
    // only the folder the Assistant's markdown import recorded; a title is caller-set text (DISP-152)
    const base = spec.source?.base_dir;
    if (base && isAbsolute(base) && insideDirs(base, this.opts.assistantReadDirs, '/')) dirs.push(base);
    // folders of the owner's real checkout that git does not carry into a session (repo setting)
    const extra: string[] = [];
    for (const r of spec.repos) {
      if (!r.local_path) continue;
      for (const d of r.read_dirs ?? []) {
        const abs = resolve(r.local_path, d);
        if (existsSync(abs) && insideDirs(abs, [r.local_path], '/')) extra.push(abs);
      }
    }
    const context: { label: string; text: string }[] = [];
    if (extra.length) {
      context.push({
        label: 'More folders you may read',
        text: [
          "These folders are in the owner's own checkout and are not in git, so they are NOT in your checkout above. You may Read, Glob and Grep them, with these absolute paths:",
          ...extra.map((d) => `- ${d}`),
          '',
          '- When the owner names a file or folder (often a path relative to one of these folders, like `cvdd/renders/x.png`) and it is not in your checkout, look in these folders: Glob with `path` set to the folder. Do not say you cannot find a file before you have searched them.',
          '- Images you Read are shown to the owner in the chat, so Read an image when they ask to see it.',
          '- These folders can hold material the owner keeps out of git on purpose. Quote from it only what the question needs.',
        ].join('\n'),
      });
    }
    context.push(...(await ruleFiles(dirs)));
    const cwd = dirs[0] ?? join(this.workspaces.root, 'assistant');
    await mkdir(cwd, { recursive: true });
    return { dirs: [...dirs, ...extra], context, cwd };
  }

  /** Whether a work session changed anything (DISP-274); undefined when it cannot tell. */
  private async changesOf(spec: StartSpec): Promise<boolean | undefined> {
    return this.workspaces.changes(spec.session_id, spec.repos, spec.branch).catch((e) => {
      console.warn('could not tell whether session %s changed anything: %s', spec.session_id, (e as Error).message);
      return undefined;
    });
  }

  /** A work session's branches of hosted repos, pushed to the server (the agent has no access itself). */
  async pushHostedBranches(spec: StartSpec) {
    if (!spec.branch) return;
    for (const repo of spec.repos.filter((r) => r.kind === 'hosted')) {
      try {
        await this.workspaces.pushBranch(repo, spec.session_id, spec.branch, spec.github);
      } catch (e) {
        this.send({ t: 'event', session_id: spec.session_id, body: { kind: 'error', text: `Could not push ${spec.branch} of ${repo.github_name} to Dispatch: ${(e as Error).message}` } });
      }
    }
  }

  /** An orchestrator's checkouts that its new scope no longer has, or has in another folder: removed (they are detached, read-only). */
  private async dropCheckouts(id: number, before: Repo[], now: Repo[]) {
    const kept = new Set(now.map((r) => `${r.id}:${repoFolder(r)}`));
    const gone = before.filter((r) => !kept.has(`${r.id}:${repoFolder(r)}`));
    if (!gone.length) return;
    await this.workspaces.tidy(id, gone, null, { deleteMerged: false, force: true, keepDir: true }).catch((e) => console.warn('removing old checkouts of session %s failed: %s', id, (e as Error).message));
  }

  /** Checkouts on disk: always, except in fake mode, where only an orchestrator or a planning session over offline repos has them. */
  private realCheckouts(spec: StartSpec) {
    return !this.shared.fake || ((spec.kind === 'orchestrator' || spec.kind === 'plan') && spec.repos.every((r) => this.workspaces.offline(r)));
  }

  /** planning sessions: their messages to a live runner, one after the other */
  private planSends = new Map<number, Promise<void>>();

  /**
   * Wait for the messages before this one, and hold the later ones until the returned function is
   * called: a message must see the turn that the one before it started, and leave its checkouts alone.
   */
  private async planTurn(id: number): Promise<() => void> {
    const before = this.planSends.get(id);
    let done!: () => void;
    const mine = new Promise<void>((r) => (done = r));
    this.planSends.set(id, mine);
    await before;
    return () => {
      if (this.planSends.get(id) === mine) this.planSends.delete(id);
      done();
    };
  }

  /**
   * Before an orchestrator's or a planning session's turn: its checkouts moved to the newest default branches, also after a
   * merge on GitHub, and the text says what came in (DISP-259). A failed fetch keeps them as they were.
   */
  private async freshCheckouts(spec: StartSpec, text: string): Promise<string> {
    try {
      const before = await this.workspaces.heads(spec);
      await this.workspaces.prepare(spec);
      return movedNote(await this.workspaces.moved(spec, before), text);
    } catch (e) {
      console.warn('refreshing the checkouts of session %s failed: %s', spec.session_id, (e as Error).message);
      return text;
    }
  }

  /** Before a turn: fetch hosted repos, so the agent can merge origin/<base> without network access. */
  private async fetchHosted(spec: StartSpec) {
    for (const repo of spec.repos.filter((r) => r.kind === 'hosted')) {
      await this.workspaces.refresh(repo).catch((e) => console.warn('fetch of %s failed: %s', repo.github_name, (e as Error).message));
    }
  }

  /** Why this server may not run this spec here, or null. */
  private refusal(spec: StartSpec): string | null {
    // the server names the model; 'default' would leave it to Claude Code, which can change it any day (DISP-117)
    if (!CHAT_KINDS.includes(spec.kind) && spec.options.model === 'default') return `No model set for this session: server ${this.entry.name} sent none. Set the default model in the server's Settings, or update the server.`;
    if (!this.allowedClaude(spec.claude_account)) return `This worker does not allow the Claude account "${spec.claude_account ?? 'default'}" for server ${this.entry.name}.`;
    // a session as its user's own GitHub account uses none of this worker's (DISP-63)
    if (!spec.github && spec.github_account && !this.allowedGithub(spec.github_account)) return `This worker does not allow the GitHub account "${spec.github_account}" for server ${this.entry.name}.`;
    // each repo is cloned as its own project's account (an orchestrator's span has several, DISP-167)
    const account = spec.github ? null : spec.repos.find((r) => r.github_account && !this.allowedGithub(r.github_account));
    if (account) return `This worker does not allow the GitHub account "${account.github_account}" (of ${account.github_name}) for server ${this.entry.name}.`;
    const outside = spec.repos.find((r) => r.local_path && !insideDirs(r.local_path, this.entry.local_repo_dirs, '/'));
    if (outside) return `${outside.local_path} is outside the folders this worker allows for server ${this.entry.name}.`;
    if (spec.kind === 'release' && !this.releaseCapability(spec)) return `This worker does not offer releases of ${spec.release?.cap_repo ?? 'this repo'} (${spec.release?.label_prefix ?? '?'}) for server ${this.entry.name}.`;
    const r = spec.release;
    if (spec.kind === 'release' && r?.channel && !this.releaseChannel(spec)) return `This worker has no release channel "${r.channel}" for ${r.cap_repo}.`;
    // the commit goes into the release command
    if (spec.kind === 'release' && r?.commit && !/^[0-9a-f]{7,40}$/.test(r.commit)) return `"${r.commit}" is not a commit.`;
    return null;
  }

  /** The release in this worker's own config that a release spec runs under. */
  private releaseCapability(spec: StartSpec) {
    const r = spec.release;
    return r ? this.entry.releases.find((c) => c.repo === r.cap_repo && c.label_prefix === r.label_prefix) : undefined;
  }

  /** The channel in this worker's own config that a release spec runs on (DISP-279). */
  private releaseChannel(spec: StartSpec) {
    return this.releaseCapability(spec)?.channels?.find((c) => c.name === spec.release?.channel);
  }

  async launch(spec: StartSpec, text: string, isStart: boolean, turnId?: string): Promise<void> {
    // spec and text may be adjusted below (attached worktrees, setup notes)
    const id = spec.session_id;
    // from here the statuses speak for this message's turn
    const take = (turn: string | undefined) => (turn ? this.received.set(id, turn) : this.received.delete(id));
    this.kinds.set(id, spec.kind);
    this.remember(id, spec.github);
    const live = this.runners.get(id);
    // an orchestrator whose scope changed (DISP-167): between turns it starts again on its sdk
    // session, with the checkouts and the prompt of the new scope; mid-turn the text waits as usual
    if (live && spec.kind === 'orchestrator' && spec.resume && this.scopes.get(id) !== scopeOf(spec) && !live.activity()) {
      const slot = this.shared.slots.has(this.slotKey(id));
      live.close();
      if (slot) this.shared.slots.set(this.slotKey(id), true);
      // messages that come during the tidy wait for this one, in order (DISP-220)
      const held: { text: string; turn?: string }[] = [];
      this.starting.set(id, held);
      await this.dropCheckouts(id, this.launched.get(id) ?? [], spec.repos);
      // closed during the tidy (DISP-193), maybe started again since (DISP-220): close found no
      // runner to stop, so this text starts nothing, in the old session or the new one
      if (this.starting.get(id) !== held) return;
      this.starting.delete(id);
      // not a new start: with all slots taken it would be refused, and the owner's text lost (DISP-175).
      // The launch takes its queue before its first await: the held messages go into it
      const started = this.launch(spec, text, false, turnId);
      this.starting.get(id)?.push(...held);
      return started;
    }
    if (live && spec.kind === 'plan') {
      const next = await this.planTurn(id);
      try {
        // a turn runs: its commands use the checkouts, so they stay as they are (DISP-317)
        if (this.runners.get(id) === live && !live.activity() && this.realCheckouts(spec)) text = await this.job(`session ${id} gets a message`, () => this.freshCheckouts(spec, text));
        if (this.runners.get(id) !== live) return this.dropped.has(live) ? undefined : this.launch(spec, text, false, turnId);
        take(turnId);
        return live.push(text);
      } finally {
        next();
      }
    }
    if (live) {
      this.turnCheck(spec)?.ownerTurn();
      // counted as work: a restart during the fetch would lose the message
      if (spec.kind === 'orchestrator' && this.realCheckouts(spec)) text = await this.job(`session ${id} gets a message`, () => this.freshCheckouts(spec, text));
      else if (!this.shared.fake) await this.job(`session ${id} gets a message`, () => this.fetchHosted(spec));
      // it closed during the fetch (idle close, crash): the message starts it again, unless the server closed it
      if (this.runners.get(id) !== live) return this.dropped.has(live) ? undefined : this.launch(spec, text, false, turnId);
      take(turnId);
      live.setChatModel?.(spec.chat_model);
      return live.push(text);
    }
    const waiting = this.starting.get(id);
    if (waiting) {
      take(turnId); // no runner yet that could speak for an older turn
      return void waiting.push({ text, turn: turnId }); // still preparing: deliver after start
    }
    const refused = this.refusal(spec);
    take(turnId);
    if (refused) return this.send({ t: 'status', session_id: id, status: 'failed', error: refused });
    // a release runs the command and notes of this worker's own config, never what a server sends
    const cap = spec.kind === 'release' ? this.releaseCapability(spec) : undefined;
    const channel = cap && spec.release?.channel ? this.releaseChannel(spec) : undefined;
    if (cap && spec.release) spec = { ...spec, release: { ...spec.release, command: channel?.command ?? cap.command, notes: cap.notes, ...(channel ? { labels: channel.labels, changelog: channel.changelog } : {}) } };
    // the agent's gh and git: the project's GitHub account, else the first this server is allowed
    // here; a user's own account (DISP-63) instead of any
    if (!spec.github) spec = { ...spec, github_account: serverGithubAccount(this.entry, spec.github_account) };
    // the worker owns its slots: a new agent session waits when they are all taken (by any server)
    if (isStart && !CHAT_KINDS.includes(spec.kind) && !this.shared.slots.has(this.slotKey(id)) && this.shared.slots.free <= 0) {
      if (this.ws?.readyState === WebSocket.OPEN) this.write(this.ws, { t: 'refused', session_id: id, reason: 'busy' });
      return;
    }
    const queued: { text: string; turn?: string }[] = [];
    this.starting.set(id, queued);
    const abort = new AbortController();
    this.startAborts.set(id, abort);
    // a close while the workspace is prepared ends the start: nothing more runs for it (DISP-146)
    const stopped = new Error('closed while starting');
    const goOn = <T>(v: T) => {
      if (this.starting.get(id) !== queued) throw stopped;
      return v;
    };
    // the slot is taken from the moment the start is accepted: setup (clone, npm ci) can take minutes
    const holdsSlot = isStart && !CHAT_KINDS.includes(spec.kind);
    if (holdsSlot) this.shared.slots.set(this.slotKey(id), true);
    try {
      let cwd: string;
      let extra: Pick<RunnerDeps, 'readDirs' | 'context'> = {};
      // the fake runner cannot clone GitHub repos, but local ones are real git (as for work sessions)
      if (spec.kind === 'discuss' && (!this.shared.fake || spec.repos.every((r) => r.local_path))) {
        const c = goOn(await this.discussContext(spec));
        cwd = c.cwd;
        extra = { readDirs: c.dirs, context: c.context };
      } else if (spec.kind === 'release' && (!this.shared.fake || spec.repos.every((r) => r.local_path))) {
        cwd = goOn(await this.workspaces.prepareRelease(spec));
        extra = { context: goOn(await ruleFiles([cwd], ['AGENTS.md', '.dispatch.md'])) };
      } else if (!this.realCheckouts(spec)) cwd = process.cwd();
      else if (spec.kind === 'assistant') {
        // the assistant reads only allow-listed folders; give it an empty working dir
        cwd = join(this.workspaces.root, 'assistant');
        goOn(await mkdir(cwd, { recursive: true }));
      } else {
        const created: { repo: StartSpec['repos'][number]; wt: string }[] = [];
        const before = spec.kind === 'orchestrator' || spec.kind === 'plan' ? goOn(await this.workspaces.heads(spec)) : null;
        const lost = spec.kind === 'plan' && !!spec.resume && !existsSync(join(this.workspaces.sessionDir(id), PLAN_DIR));
        cwd = goOn(await this.workspaces.prepare(spec, created));
        if (lost) text = `${EMPTY_PLAN_NOTE}\n\n${text}`;
        if (before) text = movedNote(goOn(await this.workspaces.moved(spec, before)), text);
        // a repo that requires signed commits (DISP-282): checked in its worktree, where its own git config applies
        for (const r of spec.repos.filter((x) => spec.signed_repos?.includes(`${x.github_owner}/${x.github_name}`))) {
          const st = goOn(await signingStatus(this.workspaces.repoDir(spec.session_id, r), `${r.github_owner}/${r.github_name}`));
          if (!st.ok) throw new Error(signingRefusal(`Worker ${hostname()}`, st.repo, st.detail));
        }
        // a planner files items: it gets the project's own rules for them (CLAUDE.md of every repo, not only the cwd's)
        if (spec.kind === 'planner' || spec.kind === 'orchestrator' || spec.kind === 'plan') extra = { context: goOn(await ruleFiles(spec.repos.map((r) => this.workspaces.repoDir(spec.session_id, r)))) };
        // the prompt needs to know which worktrees live in the owner's repo (no push needed there)
        spec = { ...spec, repos: spec.repos.map((r) => ({ ...r, attached: Workspaces.isAttached(this.workspaces.repoDir(spec.session_id, r), r) })) };
        // per-repo setup for new worktrees, before the agent starts: this machine's env files
        // (DISP-44), then the setup command (venv, npm ci, ...). Not for a planning session: it gets no
        // env files, and runs the setup of a repo itself when it needs that repo to run (DISP-317)
        for (const { repo, wt } of created.filter((c) => spec.kind !== 'plan' && (c.repo.setup_command || this.workspaces.overlayDir(c.repo)))) {
          if (repo.setup_command) this.send({ t: 'event', session_id: id, body: { kind: 'system', text: `Setting up ${repo.github_name}: ${repo.setup_command}` } });
          const res = goOn(await this.workspaces.prepareTree(repo, wt, spec.github, abort.signal));
          const files = res.copied.length ? ` Env files from this worker: ${res.copied.join(', ')}.` : '';
          this.send({ t: 'event', session_id: id, body: { kind: res.ok ? 'system' : 'error', text: res.ok ? `Setup of ${repo.github_name} done.${files}` : `Setup of ${repo.github_name} failed:\n${res.output}` } });
          if (!res.ok) text = `Note from Dispatch: setting up the worktree of ${repo.github_name} failed:\n\n${res.output}\n\nFix the environment first if your work needs it.\n\n${text}`;
        }
      }
      const work = spec.kind === 'work' && !!spec.branch && !this.shared.fake;
      const hostedWork = work && spec.repos.some((r) => r.kind === 'hosted');
      // an idle that waits for its branch push: statuses after it wait too, so they reach the server in order (DISP-202)
      let pushing: Promise<void> | null = null;
      const deps: RunnerDeps = {
        // a finished turn of work: push its branch first on a hosted repo, so the server sees it, and
        // say whether it changed anything (DISP-274)
        emit: (m) => {
          this.watchAgentCheck(spec, m);
          // the turn a status speaks for is the one at its writing, not after the push
          if (m.t === 'status' && m.ack === undefined && this.received.has(id)) m = { ...m, ack: this.received.get(id) };
          if (work && m.t === 'status' && m.status === 'idle') {
            const idle = m;
            let changes: boolean | undefined;
            const p: Promise<void> = (pushing ?? Promise.resolve())
              .then(() => (hostedWork ? this.job(`session ${id} pushes its branch`, () => this.pushHostedBranches(spec)) : undefined))
              .then(async () => { changes = await this.changesOf(spec); })
              .finally(() => this.send(changes === undefined ? idle : { ...idle, changes }));
            pushing = p;
            void p.finally(() => { if (pushing === p) pushing = null; });
          } else if (pushing && m.t === 'status') {
            const p: Promise<void> = pushing.finally(() => this.send(m));
            pushing = p;
            void p.finally(() => { if (pushing === p) pushing = null; });
          } else this.send(m);
        },
        rpc: this.rpcFor(id),
        cwd,
        // the session's TurnCheck, not this spec's: a later message may have changed its levels
        ...(this.turnCheck(spec) ? { beforeIdle: () => this.turnChecks.get(id)?.gate() ?? Promise.resolve(null) } : {}),
        onClosed: () => {
          if (this.runners.get(id) === runner) this.runners.delete(id);
          this.shared.slots.set(this.slotKey(id), false);
        },
        ...extra,
      };
      const runner: AgentRunner = this.shared.fake ? new FakeRunner(spec, deps, this.opts) : new ClaudeRunner(spec, deps, this.opts);
      goOn(null);
      this.starting.delete(id);
      this.runners.set(id, runner);
      if (spec.kind === 'orchestrator') {
        this.scopes.set(id, scopeOf(spec));
        this.launched.set(id, spec.repos);
      }
      runner.start(text);
      for (const q of queued) {
        take(q.turn);
        runner.push(q.text);
      }
    } catch (e) {
      // closed meanwhile: close has freed the slot and tidied; a new start of the session owns what is left
      if (this.starting.get(id) !== queued) {
        if (holdsSlot && !this.starting.has(id) && !this.runners.has(id)) this.shared.slots.set(this.slotKey(id), false);
        return;
      }
      this.starting.delete(id);
      if (holdsSlot) this.shared.slots.set(this.slotKey(id), false);
      if (queued.length) take(queued[queued.length - 1].turn); // the failure answers the last message too
      console.error('[%s] session %s failed to start', this.entry.name, id, e);
      this.send({ t: 'status', session_id: id, status: 'failed', error: `Could not start: ${(e as Error).message}` });
    } finally {
      if (this.startAborts.get(id) === abort) this.startAborts.delete(id);
    }
  }

  /**
   * A work session's check before its turn is reported done (DISP-15), with the repos and levels of
   * this spec's options: each message brings the newest, so a changed level applies from the next
   * turn (DISP-262). Not in fake mode: there are no worktrees to check.
   */
  private turnCheck(spec: StartSpec): TurnCheck | null {
    const id = spec.session_id;
    const repos = turnChecks(spec.repos, spec.options);
    if (spec.kind !== 'work' || !spec.branch || this.shared.fake) return null;
    let tc = this.turnChecks.get(id);
    if (tc) tc.use(repos);
    else {
      tc = new TurnCheck({
        sessionId: id, repos, retries: checkRetries(), timeoutMin: Math.round(checkTimeoutMs() / 60_000),
        state: (repo) => this.workspaces.turnState(repo, id),
        // the agent's own check runs are remembered first (watchAgentCheck)
        check: async (repo, command, onProgress, signal) => {
          await this.agentChecks.get(id);
          return this.workspaces.sessionCheck(repo, id, onProgress, signal, this.creds.get(id), command);
        },
        send: (m) => this.send(m),
        // the quick check runs the tests the changed paths map to as well (DISP-268)
        command: async ({ repo, level, command }) => {
          if (level !== 'quick' || !repo.quick_test_command || !repo.quick_test_map?.length) return command;
          const wt = this.workspaces.repoDir(id, repo);
          return quickWithTests(repo, command, mappedTests(repo.quick_test_map, await this.workspaces.changedPaths(repo, id), (f) => existsSync(join(wt, f))));
        },
      });
      this.turnChecks.set(id, tc);
    }
    return tc;
  }

  /** DISP-260: the agent's Bash calls that run a check command, by tool use id: the tree they started on */
  private agentRuns = new Map<string, Promise<{ repo: Repo; command: string; tree: string | null }>>();
  /** per session: the agent's finished check runs still being remembered */
  private agentChecks = new Map<number, Promise<void>>();

  /**
   * The agent ran a repo's check command itself (DISP-260): a pass on files that did not change
   * while it ran is remembered by their tree, so the turn's check does not run it again on them.
   */
  private watchAgentCheck(spec: StartSpec, m: WorkerToServer) {
    if (m.t !== 'event' || spec.kind !== 'work' || !spec.branch || this.shared.fake) return;
    const b = m.body;
    if (b.kind === 'tool_use' && b.name === 'Bash') {
      const input = (b.input ?? {}) as { command?: unknown; run_in_background?: unknown };
      // a background run answers before the command ends
      const hit = input.run_in_background ? null : agentCheck(spec.repos, String(input.command ?? ''));
      if (hit) this.agentRuns.set(b.tool_use_id, this.workspaces.sessionTree(hit.repo, spec.session_id).then((tree) => ({ ...hit, tree })));
    } else if (b.kind === 'tool_result') {
      const started = this.agentRuns.get(b.tool_use_id);
      if (!started) return;
      this.agentRuns.delete(b.tool_use_id);
      if (b.is_error) return;
      const id = spec.session_id;
      const done = (this.agentChecks.get(id) ?? Promise.resolve()).then(async () => {
        const { repo, command, tree } = await started;
        if (tree && (await this.workspaces.sessionTree(repo, id)) === tree) this.workspaces.rememberPass(repo, command, tree);
      }).catch(() => {});
      this.agentChecks.set(id, done);
    }
  }

  /** `onProgress`: a long command's progress, sent to the server as it runs */
  async command(cmd: WorkerCommand, onProgress?: (data: unknown) => void): Promise<unknown> {
    const ws = this.workspaces;
    // the fake runner still does real git for files and local repos; it only skips GitHub pushes/merges
    const local = 'repo' in cmd && !!cmd.repo?.local_path;
    // every local folder a command touches must be on this server's list (tidy and leftovers carry several)
    const folders = [...('repo' in cmd && cmd.repo ? [cmd.repo] : []), ...('repos' in cmd ? cmd.repos : [])].flatMap((r) => (r.local_path ? [r.local_path] : []));
    const outside = folders.find((f) => !insideDirs(f, this.entry.local_repo_dirs, '/'));
    if (outside) throw new Error(`${outside} is outside the folders this worker allows for server ${this.entry.name}`);
    // leftovers / tidy only look at real folders, so they run in fake mode too
    if (this.shared.fake && !local && cmd.c === 'commit_docs') return { sha: 'fa4e'.repeat(10), head: 'fa4e'.repeat(10) } satisfies DocsAnswer;
    if (this.shared.fake && !local && !['read_file', 'inspect_local_repo', 'leftovers', 'tidy', 'check_login', 'make_title', 'self_update'].includes(cmd.c)) return { ok: true };
    switch (cmd.c) {
      case 'self_update':
        if (!this.shared.selfUpdate) return { state: 'refused', reason: 'This worker cannot update itself.' } satisfies SelfUpdateAnswer;
        return this.shared.selfUpdate(this, cmd.sha, cmd.update_id);
      case 'check_login':
        if (!this.allowedClaude(cmd.account)) throw new Error(`Claude account ${cmd.account ?? 'default'} is not one this worker uses for server ${this.entry.name}`);
        if (!this.shared.checkLogin) throw new Error('This worker cannot check logins');
        return this.shared.checkLogin(cmd.account);
      case 'make_title':
        if (!this.allowedClaude(cmd.account)) throw new Error(`Claude account ${cmd.account ?? 'default'} is not one this worker uses for server ${this.entry.name}`);
        if (!this.shared.makeTitle) throw new Error('This worker cannot write titles');
        return { title: await this.shared.makeTitle(cmd.goal, cmd.projects, cmd.account) };
      case 'release_version':
        return ws.releaseVersion(cmd.repo, cmd);
      case 'release_range':
        return ws.releaseRange(cmd.repo, cmd);
      case 'leftovers':
        return ws.leftovers(cmd.session_id, cmd.repos, cmd.branch, cmd.merged_repo_ids, cmd.merged_heads);
      case 'tidy':
        return ws.tidy(cmd.session_id, cmd.repos, cmd.branch, { deleteMerged: cmd.delete_merged, force: cmd.force, mergedHint: cmd.merged_repo_ids, mergedHeads: cmd.merged_heads });
      case 'push_branch':
        // github null: the server chose the env accounts on purpose; absent (an older server): the session's
        await ws.pushBranch(cmd.repo, cmd.session_id, cmd.branch, 'github' in cmd ? cmd.github : this.creds.get(cmd.session_id));
        return { ok: true };
      case 'commit_docs':
        return ws.commitDocs({ ...cmd, cred: cmd.github });
      case 'merge_local':
        return ws.mergeLocal(cmd.repo, cmd.branch, cmd.message, onProgress, cmd.items, cmd.github, cmd.sha, cmd.ci_green, { squash: cmd.squash, signed: cmd.signed });
      case 'branch_status':
        return ws.branchStatus(cmd.repo, cmd.branch, cmd.last_sha);
      case 'branch_diff':
        return ws.branchDiff(cmd.repo, cmd.branch, cmd.merged_sha, cmd.fork_sha);
      case 'inspect_local_repo': {
        const path = resolve(cmd.path.replace(/^~(?=$|\/)/, process.env.HOME ?? '~'));
        const allowed = this.entry.local_repo_dirs;
        if (!allowed.length) throw new Error('Local repos are turned off. Set LOCAL_REPO_DIRS (or local_repo_dirs in WORKER_CONFIG) on the worker to the folders that may hold them.');
        if (!insideDirs(path, allowed, '/')) throw new Error(`${path} is outside ${this.entry.name === 'default' ? 'LOCAL_REPO_DIRS' : `local_repo_dirs of server ${this.entry.name}`} (${allowed.join(', ')})`);
        const top = await run('git', ['rev-parse', '--show-toplevel'], path);
        if (top.code !== 0) throw new Error(`${path} is not a git repository`);
        // run() merges stdout and stderr, so only trust output from commands that succeeded
        const ok = async (args: string[]) => {
          const r = await run('git', args, path);
          return r.code === 0 ? r.out.trim() : '';
        };
        const branch = (await ok(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).replace(/^origin\//, '')
          || (await ok(['branch', '--show-current'])) || 'main';
        const deny = (await ok(['config', '--get', 'receive.denyCurrentBranch'])) || 'refuse';
        // the first commit names the repo: the same repo on another machine has the same one (DISP-45)
        const root_sha = (await ok(['rev-list', '--max-parents=0', 'HEAD'])).split('\n').filter(Boolean).sort()[0] ?? null;
        return { path: top.out.trim(), name: top.out.trim().split('/').pop(), default_branch: branch.trim(), receive_deny_current_branch: deny, root_sha };
      }
      case 'read_file': {
        if (cmd.repo) return { base64: (await ws.readRepoFile(cmd.repo, cmd.path)).toString('base64') };
        if (!cmd.base_dir) throw new Error('read_file needs a repo or a base_dir');
        const full = resolve(cmd.base_dir, cmd.path);
        if (!insideDirs(full, this.opts.assistantReadDirs, '/')) throw new Error(`${full} is outside the folders this worker allows reading`);
        const buf = await readFile(full);
        if (buf.length > 10 * 1024 * 1024) throw new Error('File is larger than 10 MB');
        return { base64: buf.toString('base64') };
      }
    }
  }

  private async onMessage(msg: ServerToWorker) {
    // a user's token that comes with a command is a secret from now on (DISP-63)
    if (msg.t === 'cmd' && 'github' in msg.cmd) this.secrets.add(msg.cmd.github?.token);
    if (msg.t === 'deploy') this.secrets.add(msg.github?.token);
    if ((msg.t === 'start' || msg.t === 'send') && msg.spec.github) this.secrets.add(msg.spec.github.token);
    // a new turn is on its way: the last status no longer says where the session is
    if (msg.t === 'start' || msg.t === 'send') this.lastStatus.delete(msg.spec.session_id);
    switch (msg.t) {
      case 'start':
        return this.launch(msg.spec, msg.spec.resume_note ?? msg.spec.prompt, true, msg.turn_id);
      case 'send':
        return this.launch({ ...msg.spec, resume: msg.spec.resume }, msg.text, false, msg.turn_id);
      case 'answer':
        return this.runners.get(msg.session_id)?.answer(msg.local_id, msg.answer);
      case 'interrupt':
        this.turnChecks.get(msg.session_id)?.cancel();
        return this.runners.get(msg.session_id)?.interrupt();
      case 'close': {
        this.starting.delete(msg.session_id);
        // a setup command still running (npm ci) goes too: the janitor may remove its worktree (DISP-186)
        this.startAborts.get(msg.session_id)?.abort();
        this.startAborts.delete(msg.session_id);
        this.turnChecks.get(msg.session_id)?.cancel();
        this.turnChecks.delete(msg.session_id);
        this.agentChecks.delete(msg.session_id);
        this.creds.delete(msg.session_id);
        this.received.delete(msg.session_id);
        this.lastStatus.delete(msg.session_id);
        this.scopes.delete(msg.session_id);
        this.launched.delete(msg.session_id);
        const r = this.runners.get(msg.session_id);
        if (r) this.dropped.add(r);
        r?.close();
        this.shared.slots.set(this.slotKey(msg.session_id), false);
        return;
      }
      case 'rpc_result': {
        const p = this.rpcWaiting.get(msg.req_id);
        if (!p) return;
        this.rpcWaiting.delete(msg.req_id);
        return msg.ok ? p.resolve(msg.data) : p.reject(new Error(msg.error));
      }
      case 'cmd':
        try {
          const progress = (data: unknown) => this.send({ t: 'cmd_progress', req_id: msg.req_id, data });
          // the question whether the worker can update now is itself no work
          const data = msg.cmd.c === 'self_update' ? await this.command(msg.cmd) : await this.job(`a command runs (${msg.cmd.c})`, () => this.command(msg.cmd, progress));
          this.send({ t: 'cmd_result', req_id: msg.req_id, ok: true, data });
        } catch (e) {
          this.send({ t: 'cmd_result', req_id: msg.req_id, ok: false, error: (e as Error).message });
        }
        return;
      case 'deploy':
        return this.deploy(msg.session_id, msg.repo, 'github' in msg ? msg.github ?? null : this.creds.get(msg.session_id));
      case 'welcome':
        this.serverVersion = msg.version;
        return;
      case 'server_update':
        return this.serverUpdate(msg);
    }
  }

  private serverUpdating = false;

  /**
   * Update the server with this machine's own command, and say how it ended: over the link when
   * the server is back, so the result also waits in the outbox while it restarts (DISP-112).
   */
  private async serverUpdate(msg: Extract<ServerToWorker, { t: 'server_update' }>) {
    const result = (r: { ok: boolean; rolled_back: boolean; error?: string; log_tail?: string }) =>
      this.send({ t: 'update_result', update_id: msg.update_id, target: 'server', from: msg.prev, to: msg.sha, ...r });
    const command = this.entry.server_update_command;
    if (!command) return result({ ok: false, rolled_back: false, error: `This worker has no command that updates server ${this.entry.name} (server_update_command in its config).` });
    if (this.serverUpdating) return result({ ok: false, rolled_back: false, error: 'This worker already runs an update of the server.' });
    this.serverUpdating = true;
    try {
      const opts = this.shared.serverUpdate ?? { branch: 'main', timeoutMs: 20 * 60_000, healthMs: 5 * 60_000 };
      result(await this.job('the server is updated', () => runServerUpdate({ command, sha: msg.sha, prev: msg.prev, serverVersion: () => this.serverVersion }, opts)));
    } catch (e) {
      result({ ok: false, rolled_back: false, error: (e as Error).message });
    } finally {
      this.serverUpdating = false;
    }
  }

  /** Deploys per repo, one after the other: two merges in a row must not deploy at the same time. */
  private deploys = new Map<number, Promise<void>>();
  /** per repo: deploys asked and not reported yet (the hello names them, DISP-221) */
  private deploying = new Map<number, number>();

  /** Run a repo's deploy command and report the result, also after a reconnect (DISP-37). */
  private deploy(sessionId: number, repo: Repo, cred: GithubCred | null | undefined) {
    const result = (r: { ok: boolean; sha: string | null; output: string; duration_ms: number }) =>
      this.send({ t: 'deploy_result', session_id: sessionId, repo_id: repo.id, ...r });
    const go = async () => {
      if (repo.local_path && !insideDirs(repo.local_path, this.entry.local_repo_dirs, '/')) {
        return result({ ok: false, sha: null, output: `${repo.local_path} is outside the folders this worker allows for server ${this.entry.name}`, duration_ms: 0 });
      }
      // the fake runner pushes nothing to GitHub, so only a local repo has a merge to deploy
      if (!repo.deploy_command || (this.shared.fake && !repo.local_path)) return;
      result(await this.workspaces.deploy(repo, cred).catch((e) => ({ ok: false, sha: null, output: (e as Error).message, duration_ms: 0 })));
    };
    this.deploying.set(repo.id, (this.deploying.get(repo.id) ?? 0) + 1);
    const done = () => {
      const n = (this.deploying.get(repo.id) ?? 1) - 1;
      if (n > 0) this.deploying.set(repo.id, n);
      else this.deploying.delete(repo.id);
    };
    const next = this.job(`a deploy of ${repo.github_name} runs`, () => (this.deploys.get(repo.id) ?? Promise.resolve()).then(go).finally(done));
    this.deploys.set(repo.id, next);
    return next;
  }

  /**
   * Hang up, and take or send nothing until `resume()`: the worker is about to stop for its own
   * update, and what a server sent now would be cut off (DISP-112). What is still said goes to the outbox.
   */
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.epoch++;
    const sock = this.ws;
    this.ws = null;
    this.serverVersion = null;
    sock?.close(1000);
  }

  /** The update did not start after all: connect again. */
  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.connect();
  }

  connect(delay = 1000, epoch = this.epoch) {
    if (this.stopped || this.paused || epoch !== this.epoch) return;
    const { url, token, name } = this.entry;
    const sock = new WebSocket(url, { headers: { 'x-worker-token': token }, handshakeTimeout: 30_000 });
    let watchdog: NodeJS.Timeout | undefined;
    const heard = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => sock.terminate(), this.silenceMs);
      watchdog.unref();
    };
    let opened = 0;
    sock.on('ping', heard);
    sock.on('open', async () => {
      if (epoch !== this.epoch) return void sock.close(1000);
      heard();
      opened = Date.now();
      console.log(`worker connected to ${url}${name === 'default' ? '' : ` (${name})`}${this.shared.fake ? ' (fake runner)' : ''}`);
      // the link is used only from the hello on: what is said while the facts are gathered goes to
      // the outbox, behind what already waits there (DISP-141)
      const facts = await this.facts();
      if (epoch !== this.epoch) return void sock.close(1000);
      if (sock.readyState !== WebSocket.OPEN) return; // closed meanwhile: its close handler reconnects
      this.ws = sock;
      // the worker's token goes in the connection's header, never in a message: every message is scrubbed
      const live = [...this.runners.keys(), ...this.starting.keys()];
      // a session closed since the last hello: its last status, so a turn that ended is not resumed
      // (DISP-248). One in the outbox comes after the hello, behind its turn's events: `queued`
      const ended = new Map<number, StatusMsg>();
      for (const m of [...this.lastStatus.values(), ...this.outbox.map((o) => (o.t === 'status' ? { ...o, queued: true } : null))]) {
        if (m && !live.includes(m.session_id)) ended.set(m.session_id, m);
      }
      for (const id of this.lastStatus.keys()) if (!live.includes(id)) this.lastStatus.delete(id);
      for (const id of this.received.keys()) if (!live.includes(id)) this.received.delete(id);
      const acks = Object.fromEntries([...this.received].map(([id, turn]) => [String(id), turn]));
      const waiting = [...this.runners.values()].flatMap((r) => r.waitingOn());
      // a deploy that runs, or whose result goes out right after the hello, is not lost
      const deploys = [...new Set([...this.deploying.keys(), ...this.outbox.flatMap((o) => (o.t === 'deploy_result' ? [o.repo_id] : []))])];
      this.write(sock, { t: 'hello', live, claude_accounts: facts.claude_accounts, facts, statuses: [...this.lastStatus.values(), ...ended.values()], acks, waiting, deploys });
      for (const m of this.outbox.splice(0)) {
        this.write(sock, m);
        if (m.t === 'status') this.lastStatus.set(m.session_id, m); // written now: the next hello repeats it
      }
    });
    sock.on('message', (data) => {
      heard();
      // a connection that was hung up takes nothing more
      if (this.ws !== sock) return;
      let msg: ServerToWorker;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      this.onMessage(msg).catch((e) => console.error('worker handler failed', msg.t, e));
    });
    sock.on('close', (code, reason) => {
      clearTimeout(watchdog);
      if (this.ws === sock) {
        this.ws = null;
        this.serverVersion = null;
      }
      if (code === 4001) console.error(`server ${name} rejected the worker token`);
      else if (code === 4000) console.warn(`server ${name} took another connection with this worker's token (a second worker with the same config?); retrying in ${Math.round(this.replacedMs / 1000)} s`);
      else if (code !== 1000) console.warn(`worker disconnected from ${name} (${code} ${reason}); retrying`);
      const wait = code === 4000 ? this.replacedMs : opened && Date.now() - opened >= this.stableMs ? 1000 : delay;
      setTimeout(() => this.connect(Math.min(wait * 2, 30_000), epoch), wait);
    });
    sock.on('error', () => undefined);
  }

  closeAll() {
    this.stopped = true;
    for (const r of this.runners.values()) r.close();
  }
}
