// Tidies what finished sessions leave on disk: worktrees, and their branches once merged.
// When a session finishes it is tidied at once; an hourly check (and the inbox) finds what is
// left later (a branch merged afterwards, chats unused for a week) and offers to clean it up.
import { CHAT_KINDS, FINAL_STATUSES, type Repo, type Session } from '../shared/types.ts';
import type { Bus } from './bus.ts';
import type { GitHub } from './github.ts';
import { expireOAuthClients } from './oauth.ts';
import { orchestratorCheckouts, workerName } from './repos.ts';
import type { Store } from './store.ts';
import type { WorkerHub } from './workerHub.ts';
import type { MergedHead } from '../shared/protocol.ts';
import type { Leftover, TidyResult } from '../worker/workspace.ts';

const DAY = 24 * 3600_000;

/**
 * An ended session whose folders may go without its owner asking for that. Not a failed planning
 * session: it goes on when the owner writes to it, and its folder has what it did not publish yet (DISP-317).
 */
const isOver = (s: Session) => FINAL_STATUSES.includes(s.status) && !(s.kind === 'plan' && s.status === 'failed');

export interface CleanupOffer {
  sessions: { id: number; title: string; project_key: string | null; worker: string; worktrees: number; branches: number; checked_out?: { repo: string; path: string }[] }[];
  worktrees: number;
  branches: number;
  /** merged branches checked out in a worktree outside their session folder: reported, not deleted (DISP-62) */
  checked_out?: number;
  checked_at: string;
}

export class Janitor {
  private store: Store;
  private hub: WorkerHub;
  private github: GitHub;
  private bus: Bus;
  private checked: CleanupOffer | null = null;
  private checking: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** for tests: how long to wait after a session closes before its folders go */
  closeDelayMs = 3000;

  constructor(store: Store, hub: WorkerHub, github: GitHub, bus: Bus) {
    this.store = store;
    this.hub = hub;
    this.github = github;
    this.bus = bus;
  }

  start() {
    this.timer = setInterval(() => void this.check().catch((e) => console.warn('cleanup check failed:', (e as Error).message)), 3600_000);
    this.timer.unref();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    for (const timer of this.closing) clearTimeout(timer);
    this.closing.clear();
  }

  /** The last check's offer, without sessions resumed since (DISP-35). */
  get offer(): CleanupOffer | null {
    if (!this.checked) return null;
    const sessions = this.checked.sessions.filter((o) => this.finished(o.id));
    if (!sessions.length) return null;
    const sum = (k: 'worktrees' | 'branches') => sessions.reduce((n, o) => n + o[k], 0);
    const checked_out = sessions.reduce((n, o) => n + (o.checked_out?.length ?? 0), 0);
    return { ...this.checked, sessions, worktrees: sum('worktrees'), branches: sum('branches'), checked_out };
  }
  private finished(id: number) {
    const s = this.store.session(id);
    return !!s && isOver(s);
  }

  /** The repos an orchestrator spans (app.ts wires it to the orchestration, as for sessions). */
  orchestrationOf: ((s: Session) => { repos: Repo[] } | null) | null = null;

  /** A planning session's checkouts (set by app.ts, DISP-317). */
  planRepos: ((s: Session) => Repo[]) | null = null;

  private reposOf(s: Session) {
    if (s.kind === 'plan') return this.planRepos?.(s) ?? [];
    // an orchestrator has no project: its read-only checkouts are those of its span (DISP-167)
    if (s.kind === 'orchestrator') return orchestratorCheckouts(this.store, this.orchestrationOf?.(s)?.repos ?? [], s.worker_id);
    return s.project_id ? this.store.repos(s.project_id) : [];
  }
  /** What of a session is merged: per repo, up to its merged PRs' heads. A reopened one may have more (DISP-318). */
  private mergedOf(s: Session): { merged_repo_ids: number[]; merged_heads: MergedHead[] } {
    const merged = this.store.prs({ session_id: s.id }).filter((p) => p.state === 'merged');
    return { merged_repo_ids: merged.map((p) => p.repo_id), merged_heads: merged.flatMap((p) => (p.head_sha ? [{ repo_id: p.repo_id, sha: p.head_sha }] : [])) };
  }

  /**
   * Tidy one session. `deleteMerged`: delete its branch where merged (here and on GitHub).
   * `force`: also remove worktrees with uncommitted changes (chats, "delete worktree from disk").
   */
  async tidy(s: Session, opts: { deleteMerged: boolean; force: boolean }): Promise<TidyResult[]> {
    const repos = this.reposOf(s);
    // a planning session has a folder of its own to clear, also without repos (DISP-317)
    if ((!repos.length && s.kind !== 'plan') || !this.hub.isConnected(s.worker_id)) return [];
    const merged = this.mergedOf(s);
    const results = await this.hub.cmd<TidyResult[]>(s.worker_id, { c: 'tidy', session_id: s.id, repos, branch: s.branch, ...merged, delete_merged: opts.deleteMerged, force: opts.force }, 120_000);
    if (opts.deleteMerged && s.branch) {
      for (const repo of repos.filter((r) => !r.local_path && merged.merged_repo_ids.includes(r.id))) {
        const heads = merged.merged_heads.filter((h) => h.repo_id === repo.id).map((h) => h.sha);
        const done = await this.github.deleteRemoteBranch(repo, s.branch, s, heads).catch(() => null);
        if (done === 'deleted') results.push({ repo: repo.github_name, worktree: 'none', branch: 'deleted on GitHub' });
        else if (done) results.push({ repo: repo.github_name, worktree: 'none', branch: `kept (it has commits ${repo.kind === 'hosted' ? 'in Dispatch' : 'on GitHub'} that are not merged)` });
      }
    }
    const said = results.flatMap((r) => [
      r.worktree !== 'none' ? `${r.repo}: worktree ${r.worktree}` : '',
      r.branch !== 'none' ? `${r.repo}: branch ${r.branch}` : '',
    ]).filter(Boolean);
    if (said.length && !CHAT_KINDS.includes(s.kind) && s.kind !== 'planner' && s.kind !== 'orchestrator' && s.kind !== 'plan') {
      const ev = this.store.addEvent(s.id, { kind: 'system', text: `Cleaned up. ${said.join('; ')}.` });
      this.bus.emit({ t: 'session_event', event: ev });
    }
    return results;
  }

  /** A session just finished: tidy it once its runner has stopped. */
  onFinished(s: Session, status: 'completed' | 'stopped', removeAll: boolean) {
    const chat = s.kind !== 'work';
    const opts = removeAll ? { deleteMerged: true, force: true }
      : chat ? { deleteMerged: false, force: true }
      : { deleteMerged: status === 'completed', force: false };
    // kept, so a server that stops meanwhile does not tidy on a closed database
    const timer = setTimeout(() => {
      this.closing.delete(timer);
      void Promise.resolve().then(async () => {
        const now = this.store.session(s.id) ?? s;
        // reopened meanwhile (a failed manual test): it works in that checkout, and its next end tidies it
        if (removeAll ? FINAL_STATUSES.includes(now.status) : isOver(now)) await this.tidy(now, opts);
      }).catch((e) => console.warn('tidy failed:', (e as Error).message));
    }, this.closeDelayMs);
    this.closing.add(timer);
  }

  /** tidy-ups that wait for a finished session's runner to stop */
  private closing = new Set<NodeJS.Timeout>();

  /** Rows that outlived their use: OAuth clients nobody connected (DISP-70), expired password sessions. Needs no worker. */
  private expireRecords() {
    try {
      const { never_connected, disconnected } = expireOAuthClients(this.store.db);
      if (never_connected || disconnected) console.log(`removed ${never_connected} OAuth client(s) that never connected and ${disconnected} disconnected for 30 days`);
      this.store.db.run('DELETE FROM web_sessions WHERE expires_at <= ?', new Date().toISOString());
    } catch (e) {
      console.warn('expiring records failed:', (e as Error).message);
    }
  }

  /** What finished sessions left behind: refresh the offer, and tidy chats unused for a week. */
  check(): Promise<void> {
    this.checking ??= this.checkNow().finally(() => (this.checking = null));
    return this.checking;
  }

  private async checkNow() {
    this.expireRecords();
    if (!this.hub.connected) return;
    // every kind (chats keep checkouts too) and no row limit: older sessions' leftovers count as well (DISP-148)
    // shortcut: only sessions updated in the last 90 days. Leftovers of older ones are never offered;
    // a full scan would ask a worker about every session ever finished on each check (DISP-193)
    const since = new Date(Date.now() - 90 * DAY).toISOString();
    const finished = this.store.sessions({ statuses: ['completed', 'stopped', 'failed'], all_kinds: true, updated_after: since, limit: null }).filter(isOver);
    const offer: CleanupOffer = { sessions: [], worktrees: 0, branches: 0, checked_out: 0, checked_at: new Date().toISOString() };
    for (const s of finished) {
      const repos = this.reposOf(s);
      if (!repos.length) continue;
      if (!this.hub.isConnected(s.worker_id)) continue;
      const left = await this.hub.cmd<Leftover[]>(s.worker_id, { c: 'leftovers', session_id: s.id, repos, branch: s.branch, ...this.mergedOf(s) }, 60_000);
      const removable = (l: Leftover) => l.worktree && (s.kind !== 'work' || !(l.dirty || (l.untracked && !(l.branch && l.merged))));
      const worktrees = left.filter(removable).length;
      const branches = left.filter((l) => l.branch && l.merged && !l.checked_out).length;
      const checked_out = left.filter((l) => l.branch && l.merged && l.checked_out).map((l) => ({ repo: l.repo, path: l.checked_out! }));
      if (worktrees || branches || checked_out.length) {
        offer.sessions.push({ id: s.id, title: s.title, project_key: s.project_key, worker: workerName(this.store, s.worker_id ?? this.store.defaultWorkerId()), worktrees, branches, ...(checked_out.length ? { checked_out } : {}) });
        offer.worktrees += worktrees;
        offer.branches += branches;
        offer.checked_out! += checked_out.length;
      }
    }
    // chats keep a read-only checkout while open; after a week unused it goes (a new message brings it back).
    // Not a planning session's: the pages and notes in its folder are what it made (DISP-317)
    const weekAgo = new Date(Date.now() - 7 * DAY).toISOString();
    const stale = this.store.sessions({ statuses: ['idle'], all_kinds: true, updated_before: weekAgo, limit: null }).filter((s) => s.kind !== 'work' && s.kind !== 'plan');
    for (const s of stale) await this.tidy(s, { deleteMerged: false, force: true }).catch(() => undefined);
    this.checked = offer.sessions.length ? offer : null;
  }

  /** The inbox's "Clean up": tidy every session in the offer (merged branches go, unmerged work stays). */
  async cleanAll() {
    await this.check();
    const results: { session_id: number; results: TidyResult[] }[] = [];
    for (const o of this.offer?.sessions ?? []) {
      const s = this.store.session(o.id);
      if (s && isOver(s)) results.push({ session_id: s.id, results: await this.tidy(s, { deleteMerged: true, force: s.kind !== 'work' }) });
    }
    this.checked = null;
    await this.check();
    return results;
  }
}
