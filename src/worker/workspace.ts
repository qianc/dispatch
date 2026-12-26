// Git clones and per-session worktrees under WORKSPACES_DIR.
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, readdir, rm, rmdir, stat, utimes, writeFile } from 'node:fs/promises';
import { homedir, hostname, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { CHECK_WAITS, CheckParser, type CheckProgress } from '../shared/checkProgress.ts';
import { checkQueue } from './checkQueue.ts';
import type { GeneratorItem } from '../shared/generatorItems.ts';
import { privatePatternsFile, redactPrivate } from '../shared/mergeMessage.ts';
import { githubCredEnv } from '../shared/accounts.ts';
import { DOCS_COMMIT, type DocFile, type DocsAnswer, type DocsSpec, type GithubCred, type MergedHead, type StartSpec } from '../shared/protocol.ts';
import { DOC_FILE, docPathProblem } from '../shared/planDocs.ts';
import { repoFolder, type DocsEdit, type Repo } from '../shared/types.ts';
import { maxVersion, VERSION_RE } from '../shared/release.ts';
import { diffFiles, mergedRange } from '../shared/mergedRange.ts';
import { explainRuleRefusal, signingRefusal } from '../shared/signing.ts';
import { signingStatus } from './signing.ts';

/**
 * Extra environment for commands run on behalf of a repo (its GitHub account's token and commit
 * identity, or a session's user's own: DISP-63). Set by Workspaces.withRepo, so every git call
 * inside it uses the right account.
 */
const repoEnv = new AsyncLocalStorage<Record<string, string | undefined>>();
const procEnv = () => {
  const extra = repoEnv.getStore();
  return extra ? { ...process.env, ...extra } : process.env;
};

/** Also a link to nothing. */
/** The most of a change made by hand in a document that is shown (DISP-328). */
const MAX_EDIT_CHARS = 20_000;
const isLink = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

/**
 * A merge message without the owner's private words (DISP-57): the repo's pre-push hook
 * (scripts/check-private.mjs) refuses a pushed commit message that has one, and the agent cannot
 * change the title the message repeats.
 */
function withoutPrivateWords(message: string) {
  const file = privatePatternsFile(process.env, homedir());
  return existsSync(file) ? redactPrivate(message, readFileSync(file, 'utf8')) : message;
}

export interface RunResult {
  code: number;
  out: string;
}

export function run(cmd: string, args: string[], cwd?: string, timeoutMs = 10 * 60_000, env: NodeJS.ProcessEnv = procEnv()): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024, env }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}`.trim() });
    });
  });
}

/**
 * Run a shell command and read its output as it comes: `onProgress` gets the test progress read
 * from it (DISP-5), at most about once a second while it changes, and once at the end.
 */
export function runCheck(command: string, cwd: string, timeoutMs: number, onProgress?: (p: CheckProgress) => void, signal?: AbortSignal, env: NodeJS.ProcessEnv = procEnv()): Promise<RunResult & { progress: CheckProgress; duration_ms: number; timed_out: boolean }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const parser = new CheckParser();
    let out = '';
    let last = 0;
    let dirty = false;
    let timedOut = false;
    const report = (force = false) => {
      if (!onProgress) return;
      // unchanged, it still goes every 30 s: the server knows the check is alive (a silent stretch
      // of a long suite is not a hung worker)
      if (!dirty && !force && Date.now() - last < 30_000) return;
      if (!force && Date.now() - last < 1000) return;
      last = Date.now();
      dirty = false;
      onProgress(parser.progress(Date.now() - started));
    };
    // stopped before it began (a close during the env-file copy): nothing runs (DISP-212)
    if (signal?.aborted) return resolve({ code: 137, out: '', progress: parser.progress(0), duration_ms: 0, timed_out: false });
    const tick = setInterval(() => report(), 1000);
    const child = spawn('sh', ['-c', command], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const onData = (b: Buffer) => {
      const s = b.toString('utf8');
      out = (out + s).slice(-200_000);
      if (parser.write(s)) dirty = true;
      report();
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    // the whole process group: a test runner's own children must not outlive the timeout
    const killAll = () => {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    };
    const kill = setTimeout(() => {
      timedOut = true;
      killAll();
    }, timeoutMs);
    // stopped from outside (the owner sent a message or stopped the session while it ran)
    signal?.addEventListener('abort', killAll, { once: true });
    let ended = false;
    const done = (code: number) => {
      if (ended) return;
      ended = true;
      clearInterval(tick);
      clearTimeout(kill);
      signal?.removeEventListener('abort', killAll);
      // what the command left running goes too: a server in the background must not outlive it (DISP-176)
      killAll();
      child.stdout.destroy();
      child.stderr.destroy();
      parser.write('\n');
      const progress = parser.progress(Date.now() - started);
      if (onProgress) onProgress(progress);
      resolve({ code, out: out.trim(), progress, duration_ms: progress.elapsed_ms, timed_out: timedOut });
    };
    child.on('error', (e) => { out += String(e); done(127); });
    // the command has ended. What it started and left running may hold its output open: wait a
    // moment for the last lines, not for that
    child.on('exit', (code, signal) => {
      clearTimeout(kill);
      setTimeout(() => done(code ?? (signal ? 137 : 1)), 500);
    });
    child.on('close', (code, signal) => done(code ?? (signal ? 137 : 1)));
  });
}

/** The progress a check reports while it waits for another check on the worker (DISP-264). */
const waitProgress = (): CheckProgress => ({ ...new CheckParser().progress(0), stage: CHECK_WAITS });

/** How long a check command may run: CHECK_TIMEOUT_MIN on the worker, 2 hours by default. */
export function checkTimeoutMs() {
  return (Number(process.env.CHECK_TIMEOUT_MIN) || 120) * 60_000;
}

/** How long a deploy command may run: DEPLOY_TIMEOUT_MIN on the worker, 30 minutes by default. */
export function deployTimeoutMs() {
  return (Number(process.env.DEPLOY_TIMEOUT_MIN) || 30) * 60_000;
}

function movedOn(repo: Repo) {
  return `${repo.default_branch} moved on while the check ran (another merge landed), so nothing was pushed: the check did not test what would land. Merge again to check against the new ${repo.default_branch}.`;
}

function handEdited(repo: Repo, branch: string, files: string[]) {
  return `${branch} edits ${files.join(', ')}, which only the generate command writes (Dispatch makes it at merge, from the items), so nothing was merged. Undo the edit on the branch (\`git checkout $(git merge-base ${repo.default_branch} HEAD) -- ${files.join(' ')}\` and commit), change the items in Dispatch instead, and merge again.`;
}

const MAX_FILE = 10 * 1024 * 1024;

/** Run git and get raw stdout bytes (for files that may be binary). */
function gitBytes(args: string[], cwd: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'buffer', maxBuffer: MAX_FILE + 1024, env: procEnv() }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args.join(' ')} failed: ${String(stderr).trim()}`));
      else resolve(stdout);
    });
  });
}

async function git(args: string[], cwd?: string) {
  const r = await run('git', args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.out}`);
  return r.out;
}

/** The file in a worktree's git entry that says: nobody ran the repo's setup here yet. Null: not a worktree. */
async function bareMark(wt: string): Promise<string | null> {
  const dir = await run('git', ['rev-parse', '--absolute-git-dir'], wt);
  return dir.code === 0 ? join(dir.out.trim(), 'dispatch-no-setup') : null;
}

/** A local merge's outcome; `check`: how the repo's check command went, when it ran */
export interface MergeResult {
  ok: boolean; conflict?: boolean; output?: string; check?: { ok: boolean; duration_ms: number; units: number };
  /** the check did not run: the session's check already passed on exactly the merged tree */
  check_reused?: boolean;
  /** the check did not run: GitHub CI passed on the PR head, and the merge is exactly its tree (DISP-260) */
  ci_reused?: boolean;
  /** nothing merged: the branch is not at the commit the caller looked at (DISP-232) */
  moved?: boolean;
  /** the commit pushed to the default branch (a squash's, which a release finds the items by) */
  merge_sha?: string;
  /** the branch's commit that was merged (DISP-318) */
  head_sha?: string;
}

export interface Leftover {
  repo_id: number; repo: string; worktree: boolean; dirty: boolean; untracked: boolean; branch: string | null; merged: boolean;
  /** its changes are an old snapshot of committed work, not dirty (DISP-276): see `staleSnapshot` */
  stale?: boolean;
  /** the branch is checked out in a worktree outside the session folder (DISP-62): it can't be deleted, so it is reported */
  checked_out?: string | null;
}
export interface TidyResult { repo: string; worktree: 'none' | 'removed' | 'removed (stale snapshot)' | 'kept (uncommitted changes)'; branch: string }

/** A planning session's own folder, beside its checkouts (DISP-317). */
export const PLAN_DIR = '_plan';

export class Workspaces {
  readonly root: string;
  private remoteBase: string;
  /** git can't run fetch / worktree add / merge in parallel on one repo, so serialize per repo. */
  private locks = new Map<string, Promise<unknown>>();

  /** `cred`: the session's user's own GitHub account (DISP-63), instead of the repo's env account */
  private withRepo<T>(repo: Repo, fn: () => Promise<T>, cred?: GithubCred | null): Promise<T> {
    const key = `${repo.github_owner}/${repo.github_name}`;
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => repoEnv.run({ ...this.accountEnv(repo, cred), ...this.hostedEnv(repo) }, fn));
    this.locks.set(key, next);
    return next;
  }

  /** git environment for a repo (its project's GitHub account); empty = the worker's own */
  private gitEnv: (repo: Repo) => Record<string, string | undefined>;

  /** A repo's GitHub account for git: the session user's own when there is one (DISP-63), else the repo's env account. */
  private accountEnv(repo: Repo, cred?: GithubCred | null) {
    return cred ? githubCredEnv(cred) : this.gitEnv(repo);
  }

  /** the server this worker serves: where its hosted repos are, and the worker's token for them */
  private hosted: { base: string; token: string } | null;

  /** this machine's env files per repo (DISP-44): <envDir>/<owner>/<name>/, copied into new worktrees */
  readonly envDir: string | null;

  constructor(root: string, remoteBase = 'https://github.com', gitEnv: (repo: Repo) => Record<string, string | undefined> = () => ({}), hosted: { base: string; token: string } | null = null, envDir: string | null = null) {
    // absolute: git commands run in other folders (a local repo) and must find these paths too
    this.root = resolve(root);
    this.remoteBase = remoteBase;
    this.gitEnv = gitEnv;
    this.hosted = hosted;
    this.envDir = envDir ? resolve(envDir) : null;
  }

  /** A repo's env overlay folder on this machine (local repos: local/<name>, hosted: hosted/<name>), or null when it has none. */
  overlayDir(repo: Repo): string | null {
    if (!this.envDir) return null;
    const dir = join(this.envDir, repo.github_owner, repo.github_name);
    return existsSync(dir) ? dir : null;
  }

  /** The repos that have an env overlay here, as <owner>/<name> (worker facts). */
  async overlays(): Promise<string[]> {
    if (!this.envDir || !existsSync(this.envDir)) return [];
    const out: string[] = [];
    for (const owner of await readdir(this.envDir, { withFileTypes: true })) {
      if (!owner.isDirectory()) continue;
      for (const name of await readdir(join(this.envDir, owner.name), { withFileTypes: true })) {
        if (name.isDirectory()) out.push(`${owner.name}/${name.name}`);
      }
    }
    return out.sort();
  }

  /** Environment for a repo's setup, check and deploy commands: its account, hosted-git access, its env overlay. */
  private commandEnv(repo: Repo, cred?: GithubCred | null): Record<string, string | undefined> {
    const overlay = this.overlayDir(repo);
    return { ...this.accountEnv(repo, cred), ...this.hostedEnv(repo), ...(overlay ? { DISPATCH_REPO_ENV_DIR: overlay } : {}) };
  }

  /**
   * Copy the repo's env overlay into a new worktree, at the same relative paths. A file git would
   * track there is not copied (secrets must never be committed): it is in `refused`.
   */
  async applyOverlay(repo: Repo, wt: string): Promise<{ copied: string[]; refused: string[] }> {
    const dir = this.overlayDir(repo);
    const copied: string[] = [];
    const refused: string[] = [];
    if (!dir) return { copied, refused };
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const from = join(entry.parentPath, entry.name);
      const rel = relative(dir, from);
      if ((await run('git', ['check-ignore', '-q', '--', rel], wt)).code !== 0) {
        refused.push(rel);
        continue;
      }
      await mkdir(dirname(join(wt, rel)), { recursive: true });
      await copyFile(from, join(wt, rel));
      copied.push(rel);
    }
    return { copied: copied.sort(), refused: refused.sort() };
  }

  /**
   * Make a new worktree ready to work, check or deploy in (DISP-44): the env overlay, then the
   * repo's setup command. Not ok when a file was refused or the setup failed.
   */
  async prepareTree(repo: Repo, wt: string, cred?: GithubCred | null, signal?: AbortSignal): Promise<{ ok: boolean; output: string; copied: string[] }> {
    const { copied, refused } = await this.applyOverlay(repo, wt);
    const notes: string[] = [];
    if (refused.length) notes.push(`Env files not copied, because git would track them in ${repo.github_name} (add them to .gitignore): ${refused.join(', ')}`);
    if (!repo.setup_command) return { ok: !refused.length, output: notes.join('\n'), copied };
    const r = await this.setup(repo, wt, cred, undefined, signal);
    if (!r.ok) notes.push(`Setup command \`${repo.setup_command}\` failed:\n${r.output}`);
    return { ok: r.ok && !refused.length, output: notes.join('\n\n'), copied };
  }

  /**
   * git's access to the server's hosted repos: the worker token as a header, through the
   * environment, so it is in no URL and in no repo config.
   */
  hostedEnv(repo?: Repo): Record<string, string> {
    if (!this.hosted || (repo && repo.kind !== 'hosted')) return {};
    const n = Number(process.env.GIT_CONFIG_COUNT ?? 0);
    return {
      GIT_CONFIG_COUNT: String(n + 1),
      [`GIT_CONFIG_KEY_${n}`]: `http.${this.hosted.base}/.extraHeader`,
      [`GIT_CONFIG_VALUE_${n}`]: `Authorization: Bearer ${this.hosted.token}`,
    };
  }

  /** Where to clone/fetch from: the local folder for local repos, the server for hosted ones, GitHub otherwise. */
  remoteUrl(repo: Repo) {
    if (repo.kind === 'hosted') {
      if (!this.hosted) throw new Error(`${repo.github_name} is hosted by the Dispatch server, but this worker has no server address for it`);
      return `${this.hosted.base}/r${repo.id}.git`;
    }
    return repo.local_path ?? `${this.remoteBase}/${repo.github_owner}/${repo.github_name}.git`;
  }

  /** Cloned without the network: a local repo, or a remote base that is a folder (tests). */
  offline(repo: Repo) {
    return !!repo.local_path || (repo.kind !== 'hosted' && !/^https?:/.test(this.remoteBase));
  }

  cacheDir(repo: Repo) {
    if (repo.kind === 'hosted') return join(this.root, 'cache', 'hosted', `${repo.github_name}-${repo.id}`);
    if (repo.local_path) return join(this.root, 'cache', 'local', `${repo.github_name}-${repo.id}`);
    return join(this.root, 'cache', repo.github_owner, repo.github_name);
  }

  sessionDir(sessionId: number) {
    return join(this.root, 'sessions', String(sessionId));
  }

  /** A repo's folder in a session: its name, or the folder the server gave it when names collide (DISP-167). */
  repoDir(sessionId: number, repo: Repo) {
    return join(this.sessionDir(sessionId), repoFolder(repo));
  }

  private fetchedAt = new Map<string, number>();

  /** Local repo whose session worktrees are made in the owner's repo itself (the default). */
  static attachedMode(repo: Repo) {
    return !!repo.local_path && repo.worktree_from !== 'clone';
  }

  /**
   * Is this worktree a worktree of the owner's repo (not of Dispatch's clone)? Both share one git
   * dir; a path test would miss an owner's repo that is itself a linked worktree (DISP-248 #89).
   */
  static isAttached(wt: string, repo: Repo) {
    return !!repo.local_path && Workspaces.sharesGit(wt, repo.local_path);
  }

  /** Is `wt` a worktree of the repo at `home`? A folder with no .git is none, also when a folder above it is one. */
  private static sharesGit(wt: string, home: string) {
    if (!existsSync(join(wt, '.git'))) return false;
    const common = (dir: string) => realpathSync(resolve(dir, execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: dir, encoding: 'utf8', env: procEnv(), stdio: ['ignore', 'pipe', 'ignore'] }).trim()));
    try {
      return common(wt) === common(home);
    } catch {
      return false;
    }
  }

  /**
   * Is `wt` itself, and no other folder, the worktree that its git entry stands for? Not when it, or a
   * folder above it in the workspaces, is a link, nor when it has another worktree's .git: git would
   * then change that one, which can be another session's (DISP-317).
   */
  private ownTree(wt: string): boolean {
    try {
      const path = join(realpathSync(this.root), relative(this.root, wt));
      const entry = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: wt, encoding: 'utf8', env: procEnv(), stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      // from git 2.48 the path can be relative, to the entry's folder (worktree.useRelativePaths)
      return realpathSync(wt) === path && realpathSync(resolve(entry, readFileSync(join(entry, 'gitdir'), 'utf8').trim())) === join(path, '.git');
    } catch {
      return false;
    }
  }

  /**
   * Where a repo's branches are read from, without changing anything: a local repo's own refs
   * (its current default branch, and session branches made or pushed there), or the clone's
   * remote-tracking refs after a fetch.
   */
  private async refs(repo: Repo, branch: string) {
    if (repo.local_path) return { dir: repo.local_path, base: `refs/heads/${repo.default_branch}`, head: `refs/heads/${branch}` };
    return { dir: await this.ensureCache(repo), base: `origin/${repo.default_branch}`, head: `origin/${branch}` };
  }

  /** A file as it is on the repo's default branch (local: the owner's current branch; GitHub: fetched at most every 5 minutes). */
  readRepoFile(repo: Repo, path: string): Promise<Buffer> {
    if (repo.local_path) return this.withRepo(repo, () => gitBytes(['show', `refs/heads/${repo.default_branch}:${path}`], repo.local_path!));
    return this.withRepo(repo, async () => {
      const key = `${repo.id}:${repo.github_owner}/${repo.github_name}`; // per repo: two hosted repos can share a name (DISP-142)
      const dir = this.cacheDir(repo);
      if (!existsSync(join(dir, '.git')) || Date.now() - (this.fetchedAt.get(key) ?? 0) > 5 * 60_000) {
        await this.ensureCache(repo);
        this.fetchedAt.set(key, Date.now());
      }
      return gitBytes(['show', `origin/${repo.default_branch}:${path}`], dir);
    });
  }

  /**
   * Clone on first use, fetch afterwards, and keep the clone's own default branch equal to the
   * remote's: repo tooling often compares with the local `main` (which tests a change affects),
   * and a clone's `main` otherwise stays where it was cloned.
   */
  async ensureCache(repo: Repo) {
    const dir = this.cacheDir(repo);
    if (!existsSync(join(dir, '.git'))) {
      await mkdir(join(dir, '..'), { recursive: true });
      await git(['clone', ...(repo.local_path ? [] : ['--filter=blob:none']), '--', this.remoteUrl(repo), dir]);
    } else {
      await git(['fetch', 'origin', '--prune'], dir);
    }
    await run('git', ['checkout', '--quiet', '--detach'], dir); // nothing of ours is checked out in the clone itself
    await run('git', ['branch', '--force', '--quiet', repo.default_branch, `origin/${repo.default_branch}`], dir);
    return dir;
  }

  /** Fetch a repo's clone now (hosted repos before each turn). */
  refresh(repo: Repo) {
    return this.withRepo(repo, () => this.ensureCache(repo));
  }

  /**
   * Make sure every repo of the session has its worktree; returns the cwd for Claude.
   * New worktrees are added to `created` (their setup command runs before the agent starts).
   */
  async prepare(spec: Partial<StartSpec> & Pick<StartSpec, 'session_id' | 'kind' | 'branch' | 'repos'>, created: { repo: Repo; wt: string }[] = []): Promise<string> {
    // its agent can put a link here: removing a broken checkout would then remove what it points to
    if (spec.kind === 'plan' && isLink(this.sessionDir(spec.session_id))) await rm(this.sessionDir(spec.session_id));
    await mkdir(this.sessionDir(spec.session_id), { recursive: true });
    for (const repo of spec.repos) {
      await this.withRepo(repo, async () => {
        const wt = this.repoDir(spec.session_id, repo);
        // a planning session: never of the owner's repo, whatever its agent put there
        const attached = spec.kind !== 'plan' && (existsSync(wt) ? Workspaces.isAttached(wt, repo) : Workspaces.attachedMode(repo));
        // attached: worktrees of the owner's repo, from its current local default branch
        const owner = attached ? repo.local_path! : await this.ensureCache(repo);
        const base = attached ? `refs/heads/${repo.default_branch}` : `origin/${repo.default_branch}`;
        // a checkout it broke is made again
        if (spec.kind === 'plan' && (existsSync(wt) || isLink(wt)) && !(await this.putBack(wt, owner, base))) await rm(wt, { recursive: true, force: true });
        else if (existsSync(wt)) {
          if (spec.kind !== 'plan' && !spec.branch) await git(['checkout', '--detach', base], wt);
          // Dispatch made it for a plan's documents, without the setup that an agent needs (DISP-317)
          const bare = await bareMark(wt);
          if (bare && existsSync(bare)) {
            await rm(bare);
            created.push({ repo, wt });
          }
          return;
        }
        await run('git', ['worktree', 'prune'], owner);
        const has = async (ref: string) => (await run('git', ['rev-parse', '--verify', '--quiet', ref], owner)).code === 0;
        if (!spec.branch) {
          await git(['worktree', 'add', '--detach', wt, base], owner);
        } else if (await has(`refs/heads/${spec.branch}`)) {
          // reopened session: keep local (maybe unpushed) commits
          await git(['worktree', 'add', wt, spec.branch], owner);
          // all of them merged: go on from the newest default branch (DISP-316)
          await run('git', ['merge', '--ff-only', '--quiet', base], wt);
        } else if (!attached && (await has(`refs/remotes/origin/${spec.branch}`))) {
          await git(['worktree', 'add', '-b', spec.branch, wt, `origin/${spec.branch}`], owner);
        } else {
          await git(['worktree', 'add', '-b', spec.branch, wt, base], owner);
        }
        created.push({ repo, wt });
      }, spec.github);
    }
    if (spec.kind === 'plan') {
      await mkdir(join(this.sessionDir(spec.session_id), PLAN_DIR), { recursive: true });
      return this.sessionDir(spec.session_id);
    }
    return spec.repos.length === 1 ? this.repoDir(spec.session_id, spec.repos[0]) : this.sessionDir(spec.session_id);
  }

  /**
   * A planning session's checkout, back on `base` with every edit dropped (DISP-317). What git ignores
   * stays (node_modules). -ff: also a repo that the agent cloned into it. False: it is no checkout of
   * this clone any more, or another session's, or git cannot do it (a lock that a killed git left).
   */
  private async putBack(wt: string, clone: string, base: string): Promise<boolean> {
    // else git would reset the repo that this folder is part of
    if (!Workspaces.sharesGit(wt, clone) || !this.ownTree(wt)) return false;
    for (const args of [['reset', '-q', '--hard'], ['clean', '-ffdq'], ['checkout', '-q', '--detach', base]]) {
      if ((await run('git', args, wt)).code !== 0) return false;
    }
    return true;
  }

  /** The commit each of a session's checkouts is on (null: none yet). */
  async heads(spec: StartSpec): Promise<Map<number, string | null>> {
    const out = new Map<number, string | null>();
    for (const repo of spec.repos) {
      const wt = this.repoDir(spec.session_id, repo);
      out.set(repo.id, existsSync(wt) ? (await run('git', ['rev-parse', 'HEAD'], wt)).out.trim() || null : null);
    }
    return out;
  }

  /**
   * What came into an orchestrator's checkouts since `before` (DISP-259): per repo that moved, the
   * commits and the files they changed, so it can say what changed in the default branch.
   */
  async moved(spec: StartSpec, before: Map<number, string | null>): Promise<string[]> {
    const out: string[] = [];
    for (const repo of spec.repos) {
      const old = before.get(repo.id);
      const wt = this.repoDir(spec.session_id, repo);
      if (!old || !existsSync(wt)) continue;
      const now = (await run('git', ['rev-parse', 'HEAD'], wt)).out.trim();
      if (!now || now === old) continue;
      const log = (await run('git', ['log', '--oneline', '--max-count=30', `${old}..${now}`], wt)).out.trim();
      const stat = (await run('git', ['diff', '--stat=120', old, now], wt)).out.trim().split('\n');
      const files = stat.length > 41 ? [...stat.slice(0, 40), `  … ${stat.at(-1)?.trim()}`] : stat;
      out.push(`- ${repo.github_name} (./${repoFolder(repo)}): ${repo.default_branch} moved from ${old.slice(0, 10)} to ${now.slice(0, 10)}. Commits:\n${log || '(none: the branch was rewritten)'}\nFiles:\n${files.join('\n')}`);
    }
    return out;
  }

  /**
   * Where a release runs; returns the cwd. A local repo: the owner's own checkout (its remotes and
   * the machine's credentials are there), which must be on the default branch with no uncommitted
   * changes. A GitHub repo: a worktree of the clone on the default branch, tracking origin; an
   * existing one is kept as it is (a reopened release keeps its commits).
   */
  async prepareRelease(spec: StartSpec): Promise<string> {
    const repo = spec.repos[0];
    if (!repo || spec.repos.length !== 1) throw new Error('A release needs exactly one repo');
    if (repo.kind === 'hosted') throw new Error('Releases of hosted repos are not supported');
    if (repo.local_path) {
      const dir = repo.local_path;
      const branch = (await run('git', ['branch', '--show-current'], dir)).out.trim();
      const dirty = (await run('git', ['status', '--porcelain', '--untracked-files=no'], dir)).out.trim();
      if (branch !== repo.default_branch || dirty) throw new Error(`A release needs ${dir} on ${repo.default_branch} with no uncommitted changes (it is on ${branch || 'a detached HEAD'}${dirty ? ', with changes' : ''})`);
      return dir;
    }
    await mkdir(this.sessionDir(spec.session_id), { recursive: true });
    const wt = this.repoDir(spec.session_id, repo);
    await this.withRepo(repo, async () => {
      const owner = await this.ensureCache(repo);
      if (existsSync(wt)) return;
      await run('git', ['worktree', 'prune'], owner);
      await git(['worktree', 'add', '-B', repo.default_branch, wt, `origin/${repo.default_branch}`], owner);
      await git(['branch', '--set-upstream-to', `origin/${repo.default_branch}`, repo.default_branch], wt);
    }, spec.github);
    return wt;
  }

  /** Where a release reads a repo's history: the owner's own copy, or the cache; and its default branch there. */
  private async releaseRef(repo: Repo) {
    const dir = repo.local_path ?? (await this.ensureCache(repo));
    return { dir, base: repo.local_path ? `refs/heads/${repo.default_branch}` : `origin/${repo.default_branch}` };
  }

  /**
   * The newest version tag on a repo's default branch and its VERSION file (null when there is
   * none), each with its date, after fetching the tags: a copy that nobody fetched has old ones.
   * Also every version tag with its commit, and the branch's commit, for channels (DISP-278, DISP-279).
   * A release line with a tag prefix (skill-v, DISP-309) reads only its own tags, named without the prefix.
   */
  releaseVersion(repo: Repo, line: { tag_prefix?: string; version_file?: string } = {}): Promise<{ tag: string | null; tag_date: string | null; file: string | null; file_date: string | null; file_tagged: boolean; fetch_error: string | null; tags: { name: string; commit: string; date: string }[]; head: string }> {
    return this.withRepo(repo, async () => {
      const { dir, base } = await this.releaseRef(repo);
      // a local repo can have no remote: then its own tags are all there is
      const hasRemote = (await run('git', ['remote', 'get-url', 'origin'], dir)).code === 0;
      const fetched = hasRemote ? await run('git', ['fetch', '--tags', 'origin'], dir, 30_000) : null;
      // name, the commit it points at (an annotated tag's, peeled) and its date
      // the default v also takes bare X.Y.Z tags, as VERSION_RE does
      const prefix = !line.tag_prefix || line.tag_prefix === 'v' ? '' : line.tag_prefix;
      const versionFile = line.version_file || 'VERSION';
      const patterns = prefix ? [`refs/tags/${prefix}*`] : ['refs/tags/v[0-9]*', 'refs/tags/[0-9]*'];
      const refs = await run('git', ['for-each-ref', `--merged=${base}`, '--format=%(refname:strip=2)%09%(*objectname)%09%(objectname)%09%(creatordate:iso-strict)', ...patterns], dir);
      const tags = refs.code === 0
        ? refs.out.split('\n').map((l) => l.split('\t')).filter((f) => f.length === 4 && f[0].startsWith(prefix) && VERSION_RE.test(f[0].slice(prefix.length))).map(([name, peeled, sha, date]) => ({ name: name.slice(prefix.length), commit: peeled || sha, date }))
        : [];
      const file = await run('git', ['show', `${base}:${versionFile}`], dir);
      const v = file.out.trim();
      const tag = maxVersion(tags.map((t) => t.name));
      const version = file.code === 0 && VERSION_RE.test(v) ? v : null;
      const output = async (args: string[]) => {
        const r = await run('git', args, dir);
        return r.code === 0 && r.out ? r.out : null;
      };
      const bare = version?.replace(/^v/, '');
      return {
        tag,
        tag_date: tags.find((t) => t.name === tag)?.date ?? null,
        file: version,
        file_date: version && (await output(['log', '-1', '--format=%cI', base, '--', versionFile])),
        file_tagged: !!bare && !!(await output(['tag', '--list', `${prefix}v${bare}`, `${prefix}${bare}`])),
        fetch_error: fetched?.code ? fetched.out.slice(-300) : null,
        tags,
        head: (await output(['rev-parse', base])) ?? '',
      };
    });
  }

  /**
   * A channel release's commits (DISP-280): the default branch's commits in from..list_to (first
   * parent, newest first), and the keys of the items whose work is in from..to. An item with a PR
   * commit in the history is placed by that commit; one with none (a squash merge with no recorded
   * merge commit, or work with no PR) by its key in a commit message. `keys` is null when `to` is not
   * one of the listed commits.
   */
  releaseRange(repo: Repo, r: { from: string | null; to: string; list_to: string; items: { key: string; shas: string[] }[] }) {
    const sha = (x: string | null) => {
      if (x !== null && !/^[0-9a-f]{7,40}$/.test(x)) throw new Error(`Not a commit: ${x}`);
      return x;
    };
    return this.withRepo(repo, async () => {
      const { dir, base } = await this.releaseRef(repo);
      const from = sha(r.from), listTo = sha(r.list_to)!, to = sha(r.to)!;
      const range = (end: string) => (from ? [`${from}..${end}`] : [end]);
      const log = await git(['log', '--first-parent', '--max-count=200', '--format=%H%x09%cI%x09%s', ...range(listTo)], dir);
      const commits = log.split('\n').filter(Boolean).map((l) => {
        const [c, date, ...subject] = l.split('\t');
        return { sha: c, date, subject: subject.join('\t') };
      });
      const end = commits.find((c) => c.sha.startsWith(to))?.sha;
      if (!end) return { commits, keys: null };
      const lines = async (args: string[]) => (await git(args, dir)).split('\n').filter(Boolean);
      const history = new Set(await lines(['rev-list', base]));
      const inside = new Set(await lines(['rev-list', ...range(end)]));
      const messages = (await git(['log', '--format=%B%x00', ...range(end)], dir)).split('\0');
      const keys = r.items.filter((it) => {
        const known = it.shas.filter((c) => history.has(c));
        if (known.length) return known.some((c) => inside.has(c));
        const key = new RegExp(`(?<![\\w-])${it.key.replace(/[^\w-]/g, '')}(?!\\d)`, 'i');
        return messages.some((m) => key.test(m));
      }).map((it) => it.key);
      return { commits, keys };
    });
  }

  /** Run a repo's setup command in a new worktree; `signal` stops it (the session was closed, DISP-186). */
  async setup(repo: Repo, wt: string, cred?: GithubCred | null, timeoutMs = 20 * 60_000, signal?: AbortSignal): Promise<{ ok: boolean; output: string }> {
    // runCheck kills the whole process group at the timeout: a child holding the output pipe must not hang the session (DISP-138)
    const r = await repoEnv.run(this.commandEnv(repo, cred), () => runCheck(repo.setup_command!, wt, timeoutMs, undefined, signal));
    return { ok: r.code === 0, output: r.out.slice(-3000) };
  }

  /**
   * A session worktree as the turn check sees it (DISP-15): its HEAD and uncommitted changes, or
   * null when it has nothing beyond the default branch (no worktree, no change: nothing to check).
   */
  async turnState(repo: Repo, sessionId: number): Promise<string | null> {
    const wt = this.repoDir(sessionId, repo);
    if (!existsSync(wt)) return null;
    const head = await run('git', ['rev-parse', 'HEAD'], wt);
    if (head.code !== 0) return null;
    const base = Workspaces.isAttached(wt, repo) ? `refs/heads/${repo.default_branch}` : `origin/${repo.default_branch}`;
    const status = await run('git', ['status', '--porcelain'], wt);
    // the working tree against the default branch: a branch that only merged it in has no change
    const differs = (await run('git', ['diff', '--quiet', base, '--'], wt)).code !== 0;
    if (!differs && !status.out) return null;
    return `${head.out}\n${status.out}`;
  }

  /**
   * The paths a session's worktree changes against the default branch (DISP-268): committed or
   * not, and new files git does not ignore. A rename counts as a delete and an add.
   */
  async changedPaths(repo: Repo, sessionId: number): Promise<string[]> {
    const wt = this.repoDir(sessionId, repo);
    const base = Workspaces.isAttached(wt, repo) ? `refs/heads/${repo.default_branch}` : `origin/${repo.default_branch}`;
    const mb = await run('git', ['merge-base', base, 'HEAD'], wt);
    const fork = mb.code === 0 && mb.out ? mb.out : base;
    // the output holds stderr too: only a command that worked gives paths
    const lines = async (args: string[]) => {
      const r = await run('git', args, wt);
      return r.code === 0 ? r.out.split('\n').map((p) => p.trim()).filter(Boolean) : [];
    };
    return [...new Set([...await lines(['diff', '--name-only', '--no-renames', fork, '--']), ...await lines(['ls-files', '--others', '--exclude-standard'])])];
  }

  /**
   * Run a check command (the full or the quick one) in a session's worktree, as its account
   * (DISP-15). A pass is remembered by the tree of the files, so the merge does not run the same
   * check again; a tree it already passed on (here, at a merge, or in the agent's own run) is not
   * checked again (DISP-260).
   */
  async sessionCheck(repo: Repo, sessionId: number, onProgress?: (p: CheckProgress) => void, signal?: AbortSignal, cred?: GithubCred | null, command = repo.check_command!) {
    const wt = this.repoDir(sessionId, repo);
    const tree = await this.contentTree(wt);
    if (tree && this.hasPassed(repo, command, tree)) {
      return { code: 0, out: '', timed_out: false, duration_ms: 0, progress: { stage: null, current: null, passed: 0, failed: 0, skipped: 0, units: 0, total: null, elapsed_ms: 0 }, tree, reused: true };
    }
    const r = await checkQueue.run(() => repoEnv.run(this.commandEnv(repo, cred), () => runCheck(command, wt, checkTimeoutMs(), onProgress, signal)), () => onProgress?.(waitProgress()), signal);
    if (r.code === 0 && tree && (await this.contentTree(wt)) === tree) this.rememberPass(repo, command, tree);
    return { ...r, tree };
  }

  /** The tree of a session worktree's files now (DISP-260): to remember a check the agent ran itself. */
  async sessionTree(repo: Repo, sessionId: number) {
    return this.contentTree(this.repoDir(sessionId, repo));
  }

  /** Trees whose check passed, per repo and check command: newest last, a few per repo. */
  private passed = new Map<string, string[]>();

  private passKey(repo: Repo, command: string) {
    return `${repo.github_owner}/${repo.github_name}\0${command}`;
  }

  rememberPass(repo: Repo, command: string, tree: string) {
    const key = this.passKey(repo, command);
    const trees = (this.passed.get(key) ?? []).filter((t) => t !== tree);
    trees.push(tree);
    this.passed.set(key, trees.slice(-20));
  }

  private hasPassed(repo: Repo, command: string, tree: string) {
    return this.passed.get(this.passKey(repo, command))?.includes(tree) ?? false;
  }

  /**
   * The tree of the files as they are, committed or not (untracked ones too, ignored ones not):
   * what a check run there tests. Written with a copy of the index, so git's own stays as it is.
   */
  private async contentTree(dir: string): Promise<string | null> {
    const index = await run('git', ['rev-parse', '--path-format=absolute', '--git-path', 'index'], dir);
    if (index.code !== 0 || !index.out) return null;
    const tmp = join(tmpdir(), `dsp-index-${randomUUID()}`);
    try {
      // a fresh worktree may have none: built from scratch then
      const copied = await copyFile(index.out, tmp).then(() => true, () => false);
      // with the index's own times: git hashes again a file not older than the index, and a copy
      // that looks newer would keep a stale blob for a file rewritten with the same size (DISP-321)
      if (copied) {
        const { atime, mtime } = await stat(index.out);
        await utimes(tmp, atime, mtime);
      }
      const env = { ...procEnv(), GIT_INDEX_FILE: tmp };
      if ((await run('git', ['add', '-A'], dir, undefined, env)).code !== 0) return null;
      const tree = await run('git', ['write-tree'], dir, undefined, env);
      return tree.code === 0 && tree.out ? tree.out : null;
    } finally {
      await rm(tmp, { force: true });
    }
  }

  async pushBranch(repo: Repo, sessionId: number, branch: string, cred?: GithubCred | null) {
    const wt = this.repoDir(sessionId, repo);
    if (!existsSync(wt)) throw new Error(`No worktree for ${repo.github_name} in session ${sessionId}`);
    if (Workspaces.isAttached(wt, repo)) return; // the branch already lives in the owner's repo
    const push = await this.withRepo(repo, () => run('git', ['push', '-u', 'origin', branch], wt), cred);
    if (push.code !== 0) throw new Error(explainRuleRefusal(push.out) ?? `git push -u origin ${branch} failed: ${push.out}`);
  }

  /**
   * Write a plan's documents to its documents batch's branch, as one commit, and push it (DISP-317).
   * No agent runs. `replaces`: what Dispatch wrote in the folder before; what of it is not in `files`
   * goes. A file that is there and not in it is somebody's, and is refused by name, but for what an
   * earlier call wrote on this branch that was cut off before its answer came. Nothing else is touched,
   * in the folder or outside it, and no path goes through a link: what is in the repo comes from its
   * agents too. The push goes also when there is nothing to commit: an
   * earlier call can have failed there.
   */
  async commitDocs(o: { spec: DocsSpec; repo: Repo; folder: string; files: DocFile[]; replaces?: string[]; wrote?: Record<string, string[]>; wrote_at?: string | null; fixed?: boolean; message: string; signed?: boolean; cred?: GithubCred | null }): Promise<DocsAnswer> {
    const { repo, folder, files, spec: { session_id, branch } } = o;
    const known = new Set(o.replaces ?? []);
    for (const path of [folder, ...files.map((f) => f.path), ...known, ...Object.keys(o.wrote ?? {})]) {
      const why = docPathProblem(path);
      if (why) throw new Error(why);
    }
    // it goes to git as an argument: never an option
    if (o.wrote_at && !/^[0-9a-f]{40,64}$/.test(o.wrote_at)) throw new Error('The last commit of these documents is no commit id.');
    const given = new Set(files.map((f) => f.path));
    if (given.size !== files.length) throw new Error('A document is in the list twice');
    const created: { repo: Repo; wt: string }[] = [];
    await this.prepare({ session_id, kind: 'work', branch, repos: [repo], github: o.cred ?? undefined }, created);
    const wt = this.repoDir(session_id, repo);
    const attached = Workspaces.isAttached(wt, repo);
    return this.withRepo(repo, async () => {
      if (created.length) await writeFile((await bareMark(wt))!, '');
      const lines = async (args: string[]) => (await git([...args, '-z'], wt)).split('\0').filter(Boolean);
      const literal = (args: string[], ...paths: string[]) => run('git', ['--literal-pathspecs', ...args, '--', ...paths], wt);
      const head = async () => (await git(['rev-parse', 'HEAD'], wt)).trim();
      if ((await git(['branch', '--show-current'], wt)).trim() !== branch) throw new Error(`The checkout of ${repo.github_name} is not on ${branch}, so the documents were not written.`);
      if (o.signed) {
        const st = await signingStatus(wt, `${repo.github_owner}/${repo.github_name}`);
        if (!st.ok) throw new Error(signingRefusal(`Worker ${hostname()}`, st.repo, st.detail));
      }
      // what the owner committed on the branch elsewhere comes first
      if (!attached && (await run('git', ['merge', '--ff-only', '--quiet', `refs/remotes/origin/${branch}`], wt)).code !== 0) await this.rewritten(wt, o);
      const base = `${attached ? 'refs/heads' : 'refs/remotes/origin'}/${repo.default_branch}`;
      // nothing is on it yet (an earlier call stopped on a change by hand): what came since counts too (DISP-328)
      await run('git', ['merge', '--ff-only', '--quiet', base], wt);

      const paths = [...new Set([...given, ...known])].map((p) => `${folder}/${p}`);
      const only = (list: string[]) => {
        const strange = list.filter((p) => !paths.includes(p));
        if (strange.length) throw new Error(`The commit would hold ${strange.slice(0, 5).join(', ')}, which ${strange.length === 1 ? 'is no document' : 'are no documents'} of this plan.`);
      };
      const staged = ['diff', '--cached', '--name-only', '--no-renames'];
      only(await lines(staged));
      const written = new Set([...given].map((p) => `${folder}/${p}`));
      // what the owner asks for when a document cannot go where it should: the folder stays once something is in it
      const elsewhere = (page: boolean) => `Ask Claude for ${[(page || o.fixed) && 'another path for the page', !o.fixed && 'another folder for the documents'].filter(Boolean).join(', or ')}.`;
      const isPage = (path: string) => path.toLowerCase() !== `${folder}/${DOC_FILE}`.toLowerCase();
      for (const path of paths) {
        for (const at of path.split('/').map((_, i, all) => all.slice(0, i + 1).join('/'))) {
          const st = lstatSync(join(wt, at), { throwIfNoEntry: false });
          if (st?.isSymbolicLink()) throw new Error(`${at} in ${repo.github_name} is a link, so the documents were not written there.`);
          if (!st) break;
          if (st.isDirectory() === (at !== path)) continue;
          if (!written.has(path)) break; // one to take away, and it is not there
          throw new Error(at === path ? `${at} in ${repo.github_name} is a folder, so the document cannot be written there. ${elsewhere(isPage(path))}`
            : `${at} in ${repo.github_name} is a file, so the documents cannot go in it. ${elsewhere(isPage(path) && at.length > folder.length)}`);
        }
      }
      const data = files.map((f) => ({ path: `${folder}/${f.path}`, bytes: Buffer.from(f.data, 'base64') }));
      // two names that differ only in case are one file on many machines
      const onDefault = new Map((await lines(['ls-tree', '-r', '--name-only', base])).filter((p) => !paths.includes(p) || !known.has(p.slice(folder.length + 1))).map((p) => [p.toLowerCase(), p]));
      const taken: string[] = [];
      for (const { path, bytes } of data) {
        if (known.has(path.slice(folder.length + 1))) continue;
        // on the default branch and not kept as written by Dispatch: it is the owner's, whatever is in it
        const theirs = onDefault.get(path.toLowerCase());
        if (theirs) taken.push(theirs);
        else if (existsSync(join(wt, path)) && !(await this.ownBefore(wt, base, path, created.length > 0, o.wrote?.[path.slice(folder.length + 1)])) && !(lstatSync(join(wt, path)).isFile() && readFileSync(join(wt, path)).equals(bytes))) taken.push(path);
      }
      if (taken.length) throw new Error(`${taken.slice(0, 5).join(', ')} in ${repo.github_name} ${taken.length === 1 ? 'is' : 'are'} there already, and Dispatch has no record of writing ${taken.length === 1 ? 'it' : 'them'}. ${elsewhere(taken.some(isPage))}`);

      const edited: DocsEdit[] = [];
      /** what may go: the server keeps it, also of those that it knew nothing of */
      const checked: Record<string, string> = {};
      // all that Dispatch wrote, also what another call is for: it stops before anything is written
      for (const path of Object.keys(o.wrote ?? {}).filter((x) => known.has(x) || !given.has(x))) {
        const e = await this.editedByHand(wt, `${folder}/${path}`, o.wrote![path], o.wrote_at, data.find((f) => f.path === `${folder}/${path}`)?.bytes);
        if (e?.diff != null) edited.push({ path, blob: e.blob, diff: e.diff });
        else if (e) checked[path] = e.blob;
      }
      if (edited.length) return { sha: null, head: await head(), edited };

      const before = await head();
      const gone = paths.filter((p) => !given.has(p.slice(folder.length + 1)));
      let sha: string | null = null;
      // `force` forgives only what is missing: a folder at its place, or a file above it, is somebody's
      const away = async (path: string) => {
        if (existsSync(join(wt, path)) && lstatSync(join(wt, path)).isFile()) await rm(join(wt, path));
      };
      try {
        for (const path of gone) await away(path);
        for (const f of data) {
          await mkdir(dirname(join(wt, f.path)), { recursive: true });
          await writeFile(join(wt, f.path), f.bytes);
        }
        if (gone.length) await literal(['rm', '-q', '--cached', '--ignore-unmatch'], ...gone);
        // -f: a repo can ignore its docs folder, and would then lose them without a word
        const added = data.length ? await literal(['add', '-f'], ...data.map((f) => f.path)) : { code: 0, out: '' };
        if (added.code !== 0) throw new Error(`git add failed: ${added.out}`);
        if ((await lines(staged)).length) {
          await git(['commit', '-q', '-m', withoutPrivateWords(o.message)], wt);
          only(await lines(['diff', '--name-only', '--no-renames', before, 'HEAD'])); // a hook of the repo can add to a commit
          sha = await head();
        }
      } catch (e) {
        // as it was: the next call, or an agent, finds no half-written documents
        await run('git', ['reset', '-q', before], wt); // nothing else was staged
        for (const path of paths) if ((await literal(['checkout', '-q', before], path)).code !== 0) await away(path);
        throw e;
      }
      const entries = data.length ? (await literal(['ls-tree', '-z', 'HEAD'], ...data.map((f) => f.path))).out.split('\0').filter(Boolean) : [];
      const blobs = Object.fromEntries(entries.map((e) => { const [info, path] = e.split('\t'); return [path.slice(folder.length + 1), info.split(' ')[2]]; }));
      const answer: DocsAnswer = { sha, head: await head(), blobs: { ...checked, ...blobs }, ...((await run('git', ['check-ignore', '--no-index', '--', ...data.map((f) => f.path)], wt)).code === 0 ? { ignored: true } : {}) };
      if (attached) return answer; // the branch already lives in the owner's repo
      const merged = await run('git', ['merge-base', '--is-ancestor', 'HEAD', `refs/remotes/origin/${repo.default_branch}`], wt);
      const there = await run('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], wt);
      if (merged.code !== 0 && there.out.trim() !== (await head())) {
        const push = await run('git', ['push', '-u', 'origin', branch], wt);
        if (push.code !== 0) throw new Error(explainRuleRefusal(push.out) ?? `git push -u origin ${branch} failed: ${push.out}`);
      }
      return answer;
    }, o.cred);
  }

  /**
   * The branch of an open review that somebody amended or rebased (DISP-335): the checkout goes on from what it is
   * now, as nothing could be pushed otherwise. Not when that would lose something that is only here.
   */
  private async rewritten(wt: string, o: { spec: DocsSpec; repo: Repo; folder: string; wrote?: Record<string, string[]>; wrote_at?: string | null }) {
    const theirs = `refs/remotes/origin/${o.spec.branch}`;
    const inside = async (a: string, b: string) => (await run('git', ['merge-base', '--is-ancestor', a, b], wt)).code === 0;
    if ((await run('git', ['rev-parse', '--verify', '--quiet', theirs], wt)).code !== 0 || await inside(theirs, 'HEAD') || await inside('HEAD', theirs)) return;
    const blob = async (at: string, path: string) => { const r = await run('git', ['rev-parse', '--verify', '--quiet', `${at}:${path}`], wt); return r.code === 0 ? r.out.trim() : null; };
    const only: string[] = [];
    for (const path of (await git(['diff', '--name-only', '--no-renames', '-z', `${theirs}...HEAD`], wt)).split('\0').filter(Boolean)) {
      const here = await blob('HEAD', path);
      const doc = path.startsWith(`${o.folder}/`) ? path.slice(o.folder.length + 1) : null;
      // Dispatch wrote it, or took it away
      if (doc !== null && (here === null || o.wrote?.[doc]?.includes(here) || (o.wrote_at && here === await blob(o.wrote_at, path)))) continue;
      if (here !== await blob(theirs, path) && here !== await blob(`refs/remotes/origin/${o.repo.default_branch}`, path)) only.push(path);
    }
    // --keep: a file that is being changed here stops it
    if (!only.length && (await run('git', ['reset', '--quiet', '--keep', theirs], wt)).code === 0) return;
    throw new Error(`The branch ${o.spec.branch} was rewritten in ${o.repo.github_name} since, and the checkout here has changes that are not in it${only.length ? `: ${only.slice(0, 5).join(', ')}` : ''}. Merge or close that review, then try again.`);
  }

  /** The blobs that this file is, as git would keep it and byte for byte: line endings and filters make them differ. */
  private async blobsOf(wt: string, path: string): Promise<string[]> {
    // without safecrlf git writes no warning about line endings beside the answer
    const id = (...how: string[]) => git(['-c', 'core.safecrlf=false', 'hash-object', ...how, '--', path], wt);
    return [(await id('-w')).trim(), (await id('--no-filters')).trim()];
  }

  /**
   * What somebody changed in a document since Dispatch wrote it (DISP-328), or null. `wrote`: the blobs that may go;
   * `at`: the last commit that Dispatch wrote, for what was written before those were kept. `bytes`: what is written there now.
   * One that was deleted by hand is written again: nothing of anybody's is lost.
   */
  private async editedByHand(wt: string, path: string, wrote: string[], at?: string | null, bytes?: Buffer): Promise<{ blob: string; diff: string | null } | null> {
    const file = join(wt, path);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
    const [blob, raw] = await this.blobsOf(wt, path); // the file as it is here, committed or not
    const kept = async () => { const r = at ? await run('git', ['rev-parse', '--verify', '--quiet', `${at}:${path}`], wt) : null; return r?.code === 0 ? r.out.trim() : null; };
    let last = await kept();
    const may = () => wrote.includes(blob) || wrote.includes(raw) || blob === last || !!bytes && readFileSync(file).equals(bytes);
    // a branch that is gone from here: GitHub has its commits still
    if (!may() && !last && at && (await run('git', ['fetch', '--quiet', '--', 'origin', at], wt)).code === 0) last = await kept();
    if (may()) return { blob, diff: null };
    let old = last;
    if (!old) for (const b of wrote) if ((await run('git', ['cat-file', '-e', b], wt)).code === 0) old = b;
    // not here any more: all of the file is shown
    old ??= (await git(['hash-object', '-w', '--', '/dev/null'], wt)).trim();
    const all = await git(['diff', '--no-color', '--no-ext-diff', '--no-textconv', old, blob], wt);
    const from = all.search(/^@@ /m);
    const diff = from < 0 ? 'This file is no text: open it in the repo to see it.' : all.slice(from); // without the names of the blobs
    return { blob, diff: diff.length > MAX_EDIT_CHARS ? `${diff.slice(0, MAX_EDIT_CHARS)}\n… (the rest is not shown)` : diff };
  }

  /** Whether a file that the server has not heard of is what an earlier `commitDocs` left here. `wrote`: what those can have written; none: an older server. */
  private async ownBefore(wt: string, base: string, path: string, alone: boolean, wrote?: string[]): Promise<boolean> {
    if (!wrote || (await run('git', ['cat-file', '-e', `HEAD:${path}`], wt)).code !== 0) return this.cutOff(wt, base, path, alone);
    return lstatSync(join(wt, path)).isFile() && (await this.blobsOf(wt, path)).some((b) => wrote.includes(b));
  }

  /** A document that a `commitDocs` left here, on the branch only, without the server hearing of it. `alone`: no agent worked here since. */
  private async cutOff(wt: string, base: string, path: string, alone: boolean): Promise<boolean> {
    if ((await run('git', ['cat-file', '-e', `HEAD:${path}`], wt)).code !== 0) return alone;
    const last = await run('git', ['--literal-pathspecs', 'log', '-1', '--format=%s', `${base}..HEAD`, '--', path], wt);
    return last.code === 0 && last.out.startsWith(DOCS_COMMIT);
  }

  /**
   * Merge `branch` into the default branch locally, run the check command, push. The repo is
   * locked only for the merge and the push: a check can run for an hour, and the repo's diffs,
   * branch status and pushes must not wait for it. If the default branch moved on meanwhile,
   * nothing is pushed: the check did not test what would land. `sha`: the branch commit the caller
   * looked at; a branch that is elsewhere now is not merged (DISP-232).
   */
  async mergeLocal(repo: Repo, branch: string, message: string, onProgress?: (p: CheckProgress) => void, items: GeneratorItem[] = [], cred?: GithubCred | null, sha?: string, ciGreen = false, opts: { squash?: boolean; signed?: boolean } = {}): Promise<MergeResult> {
    const tmp = join(this.root, 'merge', randomUUID());
    const prep = await this.withRepo(repo, async () => {
      const refs = await this.refs(repo, branch);
      const { dir, base } = refs;
      await mkdir(join(this.root, 'merge'), { recursive: true });
      const baseSha = await git(['rev-parse', base], dir);
      // the commit, not the ref: what is checked and merged is the commit looked at here
      const head = (await git(['rev-parse', '--verify', `${refs.head}^{commit}`], dir)).trim();
      if (sha && head !== sha) return { dir, base, baseSha, headTree: null, failed: { ok: false, moved: true, output: `${branch} has new commits since it was looked at; nothing was merged.` } as MergeResult };
      // only the generate command writes its files (DISP-56): a branch that edits them is refused
      const paths = repo.generated_paths ?? [];
      const edited = paths.length ? (await git(['diff', '--name-only', '--no-renames', `${baseSha}...${head}`, '--', ...paths], dir)).split('\n').filter(Boolean) : [];
      if (edited.length) return { dir, base, baseSha, headTree: null, failed: { ok: false, output: handEdited(repo, branch, edited) } as MergeResult };
      // GitHub CI passed on this head (`ciGreen`, DISP-260): a merge with exactly its tree needs no check here
      const headTree = ciGreen ? (await git(['rev-parse', `${head}^{tree}`], dir)).trim() : null;
      // its default branch requires signed commits (DISP-282): the merge commit must be signed here
      if (opts.signed) {
        const st = await signingStatus(dir, `${repo.github_owner}/${repo.github_name}`);
        if (!st.ok) return { dir, base, baseSha, headTree: null, failed: { ok: false, output: signingRefusal(`Worker ${hostname()}`, st.repo, st.detail) } as MergeResult };
      }
      await git(['worktree', 'add', '--detach', tmp, baseSha], dir);
      // squash: one new commit, so only it has to be signed, not every commit of the branch
      const m = opts.squash
        ? await run('git', ['merge', '--squash', head], tmp)
        : await run('git', ['merge', '--no-ff', '-m', withoutPrivateWords(message), head], tmp);
      if (m.code !== 0) {
        await run('git', opts.squash ? ['reset', '--hard'] : ['merge', '--abort'], tmp);
        return { dir, base, baseSha, headTree, failed: { ok: false, conflict: true, output: m.out } as MergeResult };
      }
      if (opts.squash) {
        const c = await run('git', ['commit', '-m', withoutPrivateWords(message)], tmp);
        if (c.code !== 0) return { dir, base, baseSha, headTree, failed: { ok: false, output: `Could not commit the squashed merge:\n${c.out}` } as MergeResult };
      }
      return { dir, base, baseSha, headTree, failed: null, head };
    }, cred);
    const { dir, base, baseSha } = prep;
    let check: MergeResult['check'];
    let reused: 'session' | 'ci' | null = null;
    try {
      if (prep.failed) return prep.failed;
      if (repo.check_command || repo.generate_command) {
        // the check runs in a worktree set up like a session's: env files and setup first (DISP-44)
        const ready = await this.prepareTree(repo, tmp, cred);
        if (!ready.ok) return { ok: false, output: `Could not set up the merge checkout, so the check did not run.\n${ready.output}` };
      }
      if (repo.generate_command) {
        const g = await this.generate(repo, tmp, items, cred);
        if (!g.ok) return { ok: false, output: g.output };
      }
      // the merge result is a tree the session's check already passed (the branch was up to date
      // with the default branch, and generating changed nothing): running it again tests nothing new
      const tree = repo.check_command ? await this.contentTree(tmp) : null;
      if (repo.check_command && tree && this.hasPassed(repo, repo.check_command, tree)) {
        reused = 'session';
      } else if (repo.check_command && tree && tree === prep.headTree) {
        reused = 'ci';
      } else if (repo.check_command) {
        // the repo's account and hosted-git access, as the locked commands have them
        const c = await checkQueue.run(() => repoEnv.run(this.commandEnv(repo, cred), () => runCheck(repo.check_command!, tmp, checkTimeoutMs(), onProgress)), () => onProgress?.(waitProgress()));
        check = { ok: c.code === 0, duration_ms: c.duration_ms, units: c.progress.units };
        if (c.code !== 0) {
          const why = c.timed_out ? `Check stopped after ${Math.round(checkTimeoutMs() / 60_000)} minutes (CHECK_TIMEOUT_MIN on the worker)` : 'Check failed';
          return { ok: false, output: `${why} (${repo.check_command}):\n${c.out.slice(-4000)}`, check };
        }
        if (tree) this.rememberPass(repo, repo.check_command, tree);
      }
      return await this.withRepo(repo, async () => {
        if (repo.local_path && (await git(['rev-parse', base], dir)) !== baseSha) return { ok: false, output: movedOn(repo), check };
        // local repo: push into the repo itself, so a checked-out default branch is updated the
        // git way (receive.denyCurrentBranch=updateInstead refuses when its working tree is dirty)
        const push = await run('git', ['push', repo.local_path ?? 'origin', `HEAD:${repo.default_branch}`], tmp);
        if (push.code !== 0) {
          if (/non-fast-forward|fetch first|\(stale info\)/i.test(push.out)) return { ok: false, output: `${movedOn(repo)}\n\n${push.out}`, check };
          const rule = explainRuleRefusal(push.out);
          if (rule) return { ok: false, output: `${rule}\n\n${push.out}`, check };
          const why = repo.local_path && /denyCurrentBranch|checked out|working tree|would be overwritten|unstaged/i.test(push.out)
            ? `Could not update ${repo.default_branch} in ${repo.local_path}: it is checked out there with uncommitted changes, or the repo refuses pushes to it. Commit or stash your changes (or run \`git config receive.denyCurrentBranch updateInstead\` in that repo) and merge again.\n\n`
            : '';
          return { ok: false, output: why + push.out, check };
        }
        const merge_sha = (await run('git', ['rev-parse', 'HEAD'], tmp)).out;
        return { ...(check ? { check } : reused === 'session' ? { check_reused: true } : reused === 'ci' ? { ci_reused: true } : {}), ok: true, merge_sha, head_sha: prep.head };
      }, cred);
    } finally {
      await this.withRepo(repo, () => run('git', ['worktree', 'remove', '--force', tmp], dir));
    }
  }

  /**
   * Run a repo's generate command in a merge checkout (DISP-56), with the items in a JSON file at
   * DISPATCH_ITEMS, and put what it changed in `generated_paths` (all tracked files when there are
   * none) into the merge commit: the merge stays one commit, with no extra one on the default branch.
   */
  private async generate(repo: Repo, tmp: string, items: GeneratorItem[], cred?: GithubCred | null): Promise<{ ok: boolean; output: string }> {
    const file = `${tmp}.items.json`;
    await writeFile(file, JSON.stringify(items, null, 2));
    try {
      return await repoEnv.run({ ...this.commandEnv(repo, cred), DISPATCH_ITEMS: file }, async () => {
        const r = await runCheck(repo.generate_command!, tmp, checkTimeoutMs());
        if (r.code !== 0) return { ok: false, output: `Generate command failed (${repo.generate_command}), so nothing was merged:\n${r.out.slice(-4000)}` };
        const paths = repo.generated_paths ?? [];
        await git(paths.length ? ['add', '-A', '--', ...paths] : ['add', '-u'], tmp);
        if ((await run('git', ['diff', '--cached', '--quiet'], tmp)).code !== 0) await git(['commit', '--amend', '--no-edit', '--no-verify'], tmp);
        return { ok: true, output: r.out };
      });
    } finally {
      await rm(file, { force: true });
    }
  }

  /**
   * Run a repo's deploy command on its merged default branch (DISP-37). A local repo deploys from
   * the repo itself (the owner's deploy tooling lives there); others from a fresh checkout of the
   * default branch, removed afterwards. The repo is locked only while that checkout is made.
   */
  async deploy(repo: Repo, cred?: GithubCred | null): Promise<{ ok: boolean; sha: string | null; output: string; duration_ms: number }> {
    const tmp = repo.local_path ? null : join(this.root, 'deploy', randomUUID());
    const { dir, sha } = await this.withRepo(repo, async () => {
      const { dir, base } = await this.refs(repo, repo.default_branch);
      const sha = await git(['rev-parse', base], dir);
      if (tmp) {
        await mkdir(join(this.root, 'deploy'), { recursive: true });
        await git(['worktree', 'add', '--detach', tmp, sha], dir);
      }
      return { dir, sha };
    }, cred);
    try {
      // a fresh checkout is set up like a session's first (DISP-44); a local repo is already set up
      if (tmp) {
        const ready = await this.prepareTree(repo, tmp, cred);
        if (!ready.ok) return { ok: false, sha, output: `Could not set up the deploy checkout, so the deploy did not run.\n${ready.output}`.slice(-4000), duration_ms: 0 };
      }
      const env = { ...this.commandEnv(repo, cred), DISPATCH_DEPLOY_SHA: sha, DISPATCH_DEPLOY_BRANCH: repo.default_branch };
      const r = await repoEnv.run(env, () => runCheck(repo.deploy_command!, tmp ?? dir, deployTimeoutMs()));
      const output = r.timed_out ? `Stopped after ${Math.round(deployTimeoutMs() / 60_000)} minutes (DEPLOY_TIMEOUT_MIN on the worker).\n${r.out}` : r.out;
      return { ok: r.code === 0, sha, output: output.slice(-4000), duration_ms: r.duration_ms };
    } finally {
      if (tmp) await this.withRepo(repo, () => run('git', ['worktree', 'remove', '--force', tmp], dir));
    }
  }

  /** A session branch compared with the default branch. `lastSha`: its last known commit, to tell whether a deleted branch was merged. */
  branchStatus(repo: Repo, branch: string, lastSha?: string | null): Promise<import('../shared/types.ts').BranchStatus> {
    return this.withRepo(repo, async () => {
      const { dir, base, head } = await this.refs(repo, branch);
      const sha = await run('git', ['rev-parse', '--verify', '--quiet', head], dir);
      if (sha.code !== 0) {
        const merged = !!lastSha && (await run('git', ['merge-base', '--is-ancestor', lastSha, base], dir)).code === 0;
        return { exists: false, ahead: 0, behind: 0, merged, conflicts: false, differs: false, head_sha: null };
      }
      const counts = (await git(['rev-list', '--left-right', '--count', `${base}...${head}`], dir)).split(/\s+/).map(Number);
      const merged = (await run('git', ['merge-base', '--is-ancestor', head, base], dir)).code === 0;
      const conflicts = !merged && (await run('git', ['merge-tree', '--write-tree', base, head], dir)).code === 1;
      // same tree as the default branch: nothing to review, even if the commits differ (DISP-33)
      const differs = (await git(['rev-parse', `${base}^{tree}`], dir)) !== (await git(['rev-parse', `${head}^{tree}`], dir));
      const fork_sha = merged ? null : (await run('git', ['merge-base', base, head], dir)).out || null;
      return { exists: true, behind: counts[0], ahead: counts[1], merged, conflicts, differs, head_sha: sha.out.trim(), fork_sha };
    });
  }

  /**
   * Files changed on the branch since it left the default branch, with patches (like a PR's files).
   * `mergedSha`: the branch is merged; show it from that last commit (the branch may be gone).
   */
  branchDiff(repo: Repo, branch: string, mergedSha?: string, forkSha?: string | null): Promise<import('../shared/types.ts').BranchFile[]> {
    return this.withRepo(repo, async () => {
      const { dir, base, head } = await this.refs(repo, branch);
      const range = mergedSha ? await mergedRange((a) => git(a, dir), base, mergedSha, forkSha) : `${base}...${head}`;
      return diffFiles((a) => git(a, dir), range);
    });
  }

  /**
   * Where a session's branch lives on this machine: the owner's repo (local repos) or Dispatch's
   * clone. A GitHub branch on the server side is the server's to delete.
   */
  private branchHome(repo: Repo) {
    return repo.local_path ?? this.cacheDir(repo);
  }

  /**
   * What a finished session left on disk, per repo: its worktree, its branch, and whether that
   * branch is merged. Merged = in the default branch's history, or in the head of a merged PR
   * (`mergedHeads`: a squash merge leaves it out of the history). A reopened session's commits
   * after that merge are not (DISP-318). `mergedHint`: from a server that sends no heads, the
   * repos with a merged PR.
   */
  async leftovers(sessionId: number, repos: Repo[], branch: string | null, mergedHint: number[] = [], mergedHeads?: MergedHead[]): Promise<Leftover[]> {
    const out: Leftover[] = [];
    for (const repo of repos) {
      const wt = this.repoDir(sessionId, repo);
      const worktree = existsSync(wt);
      // changes to tracked files; and new files git does not ignore (a setup's venv is usually ignored)
      let dirty = worktree ? (await run('git', ['status', '--porcelain', '--untracked-files=no'], wt)).out.length > 0 : false;
      const untracked = worktree ? (await run('git', ['status', '--porcelain'], wt)).out.split('\n').some((l) => l.startsWith('??')) : false;
      const base = repo.local_path ? `refs/heads/${repo.default_branch}` : `origin/${repo.default_branch}`;
      const stale = dirty && !untracked && (await Workspaces.staleSnapshot(wt, base));
      if (stale) dirty = false;
      const home = this.branchHome(repo);
      let branchExists = false;
      let merged = false;
      if (branch && existsSync(home)) {
        branchExists = (await run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], home)).code === 0;
        if (branchExists) {
          merged = mergedHeads
            ? await this.allMerged(repo, branch, worktree ? wt : null, [base, ...mergedHeads.filter((h) => h.repo_id === repo.id).map((h) => h.sha)])
            : mergedHint.includes(repo.id) || (await run('git', ['merge-base', '--is-ancestor', `refs/heads/${branch}`, base], home)).code === 0;
        }
      }
      const checked_out = branchExists ? await this.checkedOutElsewhere(home, branch!, wt) : null;
      out.push({ repo_id: repo.id, repo: repo.github_name, worktree, dirty, untracked, stale, branch: branchExists ? branch : null, merged, checked_out });
    }
    return out;
  }

  /**
   * Whether everything a session committed is in one of `into` (a ref or a commit): its branch, the
   * copy a separate clone has of it, and what its worktree is on (it may have started another
   * branch). A commit that is not there counts as not merged.
   */
  private async allMerged(repo: Repo, branch: string, wt: string | null, into: string[]): Promise<boolean> {
    const home = this.branchHome(repo);
    const clone = this.cacheDir(repo);
    const tips = [[home, `refs/heads/${branch}`], ...(clone !== home && existsSync(join(clone, '.git')) ? [[clone, `refs/heads/${branch}`]] : []), ...(wt ? [[wt, 'HEAD']] : [])];
    // a GitHub clone is partial: git fetches a merged head it does not have yet, as the repo's account
    return repoEnv.run(this.commandEnv(repo), async () => {
      for (const [dir, ref] of tips) {
        const tip = await run('git', ['rev-parse', '--verify', '--quiet', ref], dir);
        if (tip.code !== 0 && dir === clone && clone !== home) continue; // it has no copy
        let merged = false;
        for (const x of into) merged ||= !x.startsWith('-') && (await run('git', ['merge-base', '--is-ancestor', tip.out, x], home)).code === 0;
        if (!merged) return false;
      }
      return true;
    });
  }

  /**
   * A worktree whose changes are all staged and whose index is the tree of a commit in its HEAD's
   * or the default branch's history (DISP-276). That is what a worktree on a branch shared with
   * another worktree shows once the other moves the branch on: its HEAD moves, its index and files
   * stay. Nothing in it is lost when it goes. Call it only when there are no untracked files.
   */
  private static async staleSnapshot(wt: string, base: string): Promise<boolean> {
    if ((await run('git', ['diff', '--quiet'], wt)).code !== 0) return false;
    const tree = await run('git', ['write-tree'], wt);
    if (tree.code !== 0) return false;
    const trees = await run('git', ['log', '--format=%T', 'HEAD', base, '--'], wt);
    return trees.code === 0 && trees.out.split('\n').includes(tree.out);
  }

  /**
   * Whether a work session's checkouts hold anything their default branches lack: commits, changed
   * or new files (DISP-274). Undefined when a worktree is missing: then it cannot tell.
   */
  async changes(sessionId: number, repos: Repo[], branch: string | null): Promise<boolean | undefined> {
    const left = await this.leftovers(sessionId, repos, branch);
    if (!left.length || left.some((l) => !l.worktree)) return undefined;
    return left.some((l) => l.dirty || l.untracked || (!!l.branch && !l.merged));
  }

  /** A worktree other than `own` that has `branch` checked out, from `git worktree list` of `home`. */
  private async checkedOutElsewhere(home: string, branch: string, own: string): Promise<string | null> {
    const list = await run('git', ['worktree', 'list', '--porcelain'], home);
    if (list.code !== 0) return null;
    for (const block of list.out.split('\n\n')) {
      const path = /^worktree (.+)$/m.exec(block)?.[1];
      if (path && block.split('\n').includes(`branch refs/heads/${branch}`) && resolve(path) !== resolve(own)) return path;
    }
    return null;
  }

  /**
   * A local repo with a separate clone: the clone has its own copy of a branch deleted in the owner's
   * repo, and a reopened session would go on from it (DISP-316). It stays while it has commits that
   * the deleted branch, last at `tip`, did not have.
   */
  private async dropCloneBranch(repo: Repo, branch: string, tip: string) {
    const clone = this.cacheDir(repo);
    if (!repo.local_path || !existsSync(join(clone, '.git'))) return;
    const own = await run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], clone);
    if (own.code !== 0) return;
    if ((await run('git', ['merge-base', '--is-ancestor', own.out.trim(), tip], repo.local_path)).code === 0) await run('git', ['branch', '-D', branch], clone);
  }

  /**
   * Remove what a finished session left: its worktrees (a worktree with uncommitted changes only
   * when `force`), and its branch where it is merged (`deleteMerged`). Unmerged branches stay.
   */
  async tidy(sessionId: number, repos: Repo[], branch: string | null, opts: { deleteMerged: boolean; force: boolean; mergedHint?: number[]; mergedHeads?: MergedHead[]; keepDir?: boolean }): Promise<TidyResult[]> {
    // a link that the session's agent made: what it points to is not this session's (DISP-317)
    if (opts.force && isLink(this.sessionDir(sessionId))) {
      await rm(this.sessionDir(sessionId));
      return [];
    }
    const found = await this.leftovers(sessionId, repos, branch, opts.mergedHint, opts.mergedHeads);
    const out: TidyResult[] = [];
    for (const l of found) {
      const repo = repos.find((r) => r.id === l.repo_id)!;
      const r: TidyResult = { repo: l.repo, worktree: 'none', branch: l.branch ? 'kept' : 'none' };
      await this.withRepo(repo, async () => {
        const wt = this.repoDir(sessionId, repo);
        if (l.worktree) {
          // uncommitted changes always stay; new untracked files stay unless the work is merged
          const unsaved = l.dirty || (l.untracked && !(l.branch && l.merged) && branch !== null);
          if (unsaved && !opts.force) r.worktree = 'kept (uncommitted changes)';
          else {
            const owner = Workspaces.isAttached(wt, repo) ? repo.local_path! : this.cacheDir(repo);
            // git follows a link, to a worktree that is not this session's
            const removed = !isLink(wt) && (await run('git', ['worktree', 'remove', '--force', wt], owner)).code === 0;
            if (!removed) await rm(wt, { recursive: true, force: true });
            await run('git', ['worktree', 'prune'], owner);
            r.worktree = l.stale ? 'removed (stale snapshot)' : 'removed';
          }
        }
        // checked out in a worktree outside the session folder (DISP-62): git would refuse, and that worktree is not ours
        if (l.branch && l.checked_out) r.branch = `kept (checked out in ${l.checked_out})`;
        else if (l.branch && l.merged && opts.deleteMerged && r.worktree !== 'kept (uncommitted changes)') {
          // -D: a squash-merged branch is merged (its PR says so) but not in the history
          const home = this.branchHome(repo);
          const tip = (await run('git', ['rev-parse', `refs/heads/${l.branch}`], home)).out.trim();
          const res = await run('git', ['branch', '-D', l.branch], home);
          r.branch = res.code === 0 ? 'deleted' : `kept (${res.out.split('\n')[0]})`;
          if (res.code === 0) await this.dropCloneBranch(repo, l.branch, tip);
        } else if (l.branch && !l.merged) r.branch = 'kept (not merged)';
      });
      out.push(r);
    }
    // the session folder goes once nothing is left in it; keepDir: other checkouts of the session stay in it (DISP-177).
    // Only when empty: a worktree of a repo not listed here (removed from the project) keeps its work (DISP-227)
    const dir = this.sessionDir(sessionId);
    // A planning session's goes with its own folder and all it left beside the checkouts (DISP-317)
    if (!opts.keepDir && opts.force && existsSync(join(dir, PLAN_DIR))) await rm(dir, { recursive: true, force: true });
    else if (!opts.keepDir && existsSync(dir)) await rmdir(dir).catch(() => undefined);
    return out;
  }
}
