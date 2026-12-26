// Hosted repos: bare git repos the server keeps itself (DATA_DIR/git/r<id>.git). Workers clone from
// and push to them over HTTP (routes/git.ts); review, diff, file reads and merges run here, so they
// need no worker. A linked GitHub repo ("upstream") gets the merged default branch pushed to it.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BranchFile, BranchStatus, Repo } from '../shared/types.ts';
import { diffFiles, mergedRange } from '../shared/mergedRange.ts';

type Env = Record<string, string | undefined>;

/** The last squash merge of a branch: the branch's commit that was merged, and the commit it became on the default branch. */
export interface Squash { head: string; commit: string }

/** git's empty tree (always known to git, also when not stored). */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

interface Out { code: number; out: string; err: string; bytes: Buffer }

/** Run git with GIT_DIR set to a bare repo; never through a shell. */
function git(gitDir: string | null, args: string[], env: Env = {}, cwd?: string): Promise<Out> {
  return new Promise((resolve, reject) => {
    const p = spawn('git', args, {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        // merges made here need an identity; the server's env may not have one
        GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? 'Dispatch',
        GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? 'dispatch@localhost',
        GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? process.env.GIT_AUTHOR_NAME ?? 'Dispatch',
        GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? process.env.GIT_AUTHOR_EMAIL ?? 'dispatch@localhost',
        ...(gitDir ? { GIT_DIR: gitDir } : {}),
        ...env,
      },
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', reject);
    p.on('close', (code) => {
      const bytes = Buffer.concat(out);
      resolve({ code: code ?? 1, out: bytes.toString('utf8'), err: Buffer.concat(err).toString('utf8'), bytes });
    });
  });
}

async function must(gitDir: string | null, args: string[], env: Env = {}, cwd?: string) {
  const r = await git(gitDir, args, env, cwd);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${(r.err || r.out).trim()}`);
  return r.out.trim();
}

/**
 * pre-receive hook: the default branch only moves forward. A push cannot rewrite it (force-push)
 * or delete it; other branches are free. A push may move it only while the server runs a merge on
 * the pushing worker (DISPATCH_ALLOW_DEFAULT=1, set by routes/git.ts, DISP-224). The server's own
 * merges (update-ref) do not run hooks.
 */
const GUARD_HOOK = `#!/bin/sh
# Dispatch: the default branch only moves forward (no force-push, no delete), and only in a Dispatch merge
default=$(git symbolic-ref --short HEAD)
while read old new ref; do
  [ "$ref" = "refs/heads/$default" ] || continue
  case "$new" in *[!0]*) ;; *) echo "Dispatch: $default cannot be deleted" >&2; exit 1;; esac
  if [ "$DISPATCH_ALLOW_DEFAULT" != 1 ]; then
    echo "Dispatch: $default changes only through a merge in Dispatch" >&2; exit 1
  fi
  case "$old" in *[!0]*) ;; *) continue;; esac
  if ! git merge-base --is-ancestor "$old" "$new"; then
    echo "Dispatch: $default only moves forward here (no force-push)" >&2; exit 1
  fi
done
exit 0
`;

/** `moved`: the branch is not at the commit the caller looked at (DISP-232). */
/** `head`: the branch's commit that was merged. */
export type MergeResult = { ok: true; sha: string; head: string } | { ok: false; conflict: boolean; output: string; moved?: boolean };

export const BRANCH_MOVED = 'The branch has new commits since it was looked at; nothing was merged.';

export class HostedGit {
  readonly root: string;
  private locks = new Map<number, Promise<unknown>>();

  constructor(dataDir: string) {
    this.root = join(dataDir, 'git');
  }

  dir(repo: Pick<Repo, 'id'>) {
    return join(this.root, `r${repo.id}.git`);
  }

  exists(repo: Pick<Repo, 'id'>) {
    return existsSync(join(this.dir(repo), 'HEAD'));
  }

  /** One change at a time per repo (merges, ref updates). */
  private serial<T>(repo: Repo, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(repo.id) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.locks.set(repo.id, next);
    return next;
  }

  private safe = new Set<number>();
  /** Merges running on a worker, per repo: worker id → how many (DISP-224). */
  private merging = new Map<number, Map<number, number>>();

  /**
   * While `fn` runs, `workerId` may push the repo's default branch (a merge with a check command
   * runs on the session's worker, which pushes the result here). Other pushes to it are refused.
   */
  async whileMerging<T>(repo: Pick<Repo, 'id'>, workerId: number, fn: () => Promise<T>): Promise<T> {
    const byWorker = this.merging.get(repo.id) ?? new Map<number, number>();
    this.merging.set(repo.id, byWorker);
    byWorker.set(workerId, (byWorker.get(workerId) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const n = (byWorker.get(workerId) ?? 1) - 1;
      if (n > 0) byWorker.set(workerId, n);
      else byWorker.delete(workerId);
      if (!byWorker.size && this.merging.get(repo.id) === byWorker) this.merging.delete(repo.id);
    }
  }

  /** May this worker's push move the default branch now (whileMerging)? */
  mayPushDefault(repo: Pick<Repo, 'id'>, workerId: number) {
    return (this.merging.get(repo.id)?.get(workerId) ?? 0) > 0;
  }

  /** The guard hook and a ref log, also for repos made before they existed (once per process). */
  async ensureSafe(repo: Pick<Repo, 'id'>) {
    if (this.safe.has(repo.id)) return;
    const dir = this.dir(repo);
    await must(dir, ['config', 'core.logAllRefUpdates', 'always']);
    await mkdir(join(dir, 'hooks'), { recursive: true });
    await writeFile(join(dir, 'hooks', 'pre-receive'), GUARD_HOOK);
    await chmod(join(dir, 'hooks', 'pre-receive'), 0o755);
    this.safe.add(repo.id);
  }

  /** The repo's default branch (HEAD), e.g. after a change in the app. */
  async setDefaultBranch(repo: Pick<Repo, 'id'>, branch: string) {
    await must(this.dir(repo), ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  }

  private async configure(dir: string, defaultBranch: string) {
    await must(dir, ['symbolic-ref', 'HEAD', `refs/heads/${defaultBranch}`]);
    // pushes over HTTP (http-backend allows them once the request is authenticated)
    await must(dir, ['config', 'http.receivepack', 'true']);
    // workers clone with --filter=blob:none
    await must(dir, ['config', 'uploadpack.allowFilter', 'true']);
  }

  async create(repo: Repo, defaultBranch: string) {
    const dir = this.dir(repo);
    if (this.exists(repo)) throw new Error(`Hosted repo ${dir} already exists`);
    await mkdir(this.root, { recursive: true });
    await must(null, ['init', '--quiet', '--bare', dir]);
    await this.configure(dir, defaultBranch);
    // a first, empty commit: sessions branch off the default branch, and an unborn one has nothing
    const start = await must(dir, ['commit-tree', EMPTY_TREE, '-m', 'Start']);
    await must(dir, ['update-ref', `refs/heads/${defaultBranch}`, start, '']);
    await this.ensureSafe(repo);
  }

  /**
   * A copy of an existing repo (all branches and tags), e.g. from GitHub. Its default branch is the
   * source's, unless one is given. Returns the default branch.
   */
  async importFrom(repo: Repo, url: string, env: Env, defaultBranch?: string): Promise<string> {
    const dir = this.dir(repo);
    if (this.exists(repo)) throw new Error(`Hosted repo ${dir} already exists`);
    await mkdir(this.root, { recursive: true });
    try {
      await must(null, ['clone', '--quiet', '--bare', '--', url, dir], env);
      const branch = defaultBranch ?? ((await git(dir, ['symbolic-ref', '--short', 'HEAD'])).out.trim() || 'main');
      await this.configure(dir, branch);
      await this.ensureSafe(repo);
      return branch;
    } catch (e) {
      // leave nothing half-made behind (the next try with this id would find it)
      await rename(dir, `${dir}.failed-${Date.now()}`).catch(() => undefined);
      throw e;
    }
  }

  /** Keep the data when a repo is removed from a project. */
  async retire(repo: Pick<Repo, 'id'>) {
    // a new repo with this id (an older database without AUTOINCREMENT) gets its own guard hook (DISP-238)
    this.safe.delete(repo.id);
    if (this.exists(repo)) await rename(this.dir(repo), join(this.root, `r${repo.id}.deleted-${Date.now()}.git`));
  }

  private base(repo: Repo) {
    return `refs/heads/${repo.default_branch}`;
  }

  /**
   * What a branch is compared with and merged into: the default branch. After a squash merge (DISP-327) git does not
   * know that the default branch has those commits: all of them would show again, and a change of them would be a
   * conflict. Then it is a commit of the same files that has them in its history too, on no branch; the same one each time.
   */
  private async against(repo: Repo, squash?: Squash | null): Promise<string> {
    const base = this.base(repo);
    if (!squash) return base;
    const dir = this.dir(repo);
    const inside = async (a: string, b: string) => (await git(dir, ['merge-base', '--is-ancestor', a, b])).code === 0;
    // not in it any more (it was set back by hand), or in its history after all: nothing to add
    if (!(await inside(squash.commit, base)) || await inside(squash.head, base)) return base;
    // an old commit that git threw away
    if ((await git(dir, ['cat-file', '-e', `${squash.head}^{commit}`])).code !== 0) return base;
    const same = Object.fromEntries(['AUTHOR', 'COMMITTER'].flatMap((who) => [[`GIT_${who}_NAME`, 'Dispatch'], [`GIT_${who}_EMAIL`, 'dispatch@localhost'], [`GIT_${who}_DATE`, '2000-01-01T00:00:00Z']]));
    return must(dir, ['commit-tree', `${base}^{tree}`, '-p', base, '-p', squash.head, '-m', 'With what was squashed'], same);
  }

  /** `lastSha`: the branch's last known commit, to tell whether a deleted branch was merged. */
  async branchStatus(repo: Repo, branch: string, lastSha?: string | null, squash?: Squash | null): Promise<BranchStatus> {
    const dir = this.dir(repo);
    const head = `refs/heads/${branch}`;
    const base = this.base(repo);
    const sha = await git(dir, ['rev-parse', '--verify', '--quiet', head]);
    if (sha.code !== 0) {
      const merged = !!lastSha && (await git(dir, ['merge-base', '--is-ancestor', lastSha, base])).code === 0;
      return { exists: false, ahead: 0, behind: 0, merged, conflicts: false, differs: false, head_sha: null };
    }
    const against = await this.against(repo, squash);
    const count = async (range: string) => Number(await must(dir, ['rev-list', '--count', range]));
    const merged = (await git(dir, ['merge-base', '--is-ancestor', head, base])).code === 0;
    const conflicts = !merged && (await git(dir, ['merge-tree', '--write-tree', against, head])).code === 1;
    // same tree as the default branch: nothing to review, even if the commits differ (DISP-33)
    const differs = (await must(dir, ['rev-parse', `${base}^{tree}`])) !== (await must(dir, ['rev-parse', `${head}^{tree}`]));
    const fork_sha = merged ? null : (await git(dir, ['merge-base', against, head])).out.trim() || null;
    return { exists: true, behind: await count(`${head}..${base}`), ahead: await count(`${against}..${head}`), merged, conflicts, differs, head_sha: sha.out.trim(), fork_sha };
  }

  /** `mergedSha`: the branch is merged; show it from that last commit (the branch may be gone). */
  async branchDiff(repo: Repo, branch: string, mergedSha?: string, forkSha?: string | null, squash?: Squash | null): Promise<BranchFile[]> {
    const dir = this.dir(repo);
    const range = mergedSha ? await mergedRange((a) => must(dir, a), this.base(repo), mergedSha, forkSha) : `${await this.against(repo, squash)}...refs/heads/${branch}`;
    return diffFiles((a) => must(dir, a), range);
  }

  /** A file as it is on the default branch. */
  async readFile(repo: Repo, path: string): Promise<Buffer> {
    const r = await git(this.dir(repo), ['show', `${this.base(repo)}:${path}`]);
    if (r.code !== 0) throw new Error(`${path} is not on ${repo.default_branch}`);
    return r.bytes;
  }

  /**
   * Merge a branch into the default branch without a working tree: merge-tree makes the result,
   * commit-tree the commit, and update-ref moves the branch only if nobody else moved it meanwhile.
   */
  /**
   * `author`: GIT_AUTHOR_* / GIT_COMMITTER_* for the merge commit (the session's user, DISP-63); else the server's.
   * `sha`: the branch commit the caller looked at; a branch that moved on since is not merged (DISP-232).
   */
  merge(repo: Repo, branch: string, message: string, method: 'merge' | 'squash', author?: Env, sha?: string, squash?: Squash | null): Promise<MergeResult> {
    return this.serial(repo, async () => {
      const dir = this.dir(repo);
      const baseRef = this.base(repo);
      const base = await must(dir, ['rev-parse', '--verify', baseRef]);
      const head = await must(dir, ['rev-parse', '--verify', `refs/heads/${branch}`]);
      if (sha && head !== sha) return { ok: false, conflict: false, moved: true, output: BRANCH_MOVED };
      if ((await git(dir, ['merge-base', '--is-ancestor', head, base])).code === 0) return { ok: true, sha: base, head };
      const mt = await git(dir, ['merge-tree', '--write-tree', '--name-only', await this.against(repo, squash), head]);
      if (mt.code === 1) return { ok: false, conflict: true, output: mt.out.trim() };
      if (mt.code !== 0) return { ok: false, conflict: false, output: (mt.err || mt.out).trim() };
      const tree = mt.out.split('\n')[0].trim();
      const parents = method === 'squash' ? ['-p', base] : ['-p', base, '-p', head];
      const commit = await must(dir, ['commit-tree', tree, ...parents, '-m', message], author);
      const moved = await git(dir, ['update-ref', '-m', `dispatch: ${message}`, baseRef, commit, base]);
      if (moved.code !== 0) return { ok: false, conflict: false, output: `${repo.default_branch} moved during the merge; try again.` };
      return { ok: true, sha: commit, head };
    });
  }

  /**
   * Delete a session's branch, if all of it is merged: in the default branch, or in one of `heads`
   * (its merged reviews' commits; a squash leaves them out of the history). 'kept': it has more
   * (DISP-318); null: there is none.
   */
  deleteBranch(repo: Repo, branch: string, heads: string[]): Promise<'deleted' | 'kept' | null> {
    if (branch === repo.default_branch) return Promise.resolve(null);
    return this.serial(repo, async () => {
      const dir = this.dir(repo);
      const tip = await git(dir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
      if (tip.code !== 0) return null;
      const sha = tip.out.trim();
      for (const into of [this.base(repo), ...heads]) {
        if ((await git(dir, ['merge-base', '--is-ancestor', sha, into])).code !== 0) continue;
        return (await git(dir, ['update-ref', '-d', `refs/heads/${branch}`, sha])).code === 0 ? 'deleted' : 'kept';
      }
      return 'kept';
    });
  }

  /** Push refs to the upstream (GitHub). `env` carries the credentials (never in the URL). */
  async pushUpstream(repo: Repo, url: string, refs: string[], env: Env): Promise<{ ok: boolean; output: string }> {
    const r = await git(this.dir(repo), ['push', '--porcelain', url, ...refs.map((ref) => `${ref}:${ref}`)], env);
    return { ok: r.code === 0, output: (r.err || r.out).trim() };
  }

  /** Bring the upstream's default branch here: fast-forward only (a PR merged on GitHub). */
  fetchUpstreamDefault(repo: Repo, url: string, env: Env): Promise<{ ok: boolean; output: string }> {
    return this.serial(repo, async () => {
      const ref = this.base(repo);
      const r = await git(this.dir(repo), ['fetch', '--quiet', url, `${ref}:${ref}`], env);
      return { ok: r.code === 0, output: (r.err || r.out).trim() };
    });
  }
}
