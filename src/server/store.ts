// Data access. All SQL lives here; routes and services work with domain types.
import type { Db, Row } from './db.ts';
import { now } from './db.ts';
import { Workers } from './workers.ts';
import { HttpError } from './routes/ctx.ts';
import {
  itemKey,
  type AllCosts,
  type CostTotals,
  type InputAnswer,
  type Item,
  type ItemImage,
  type ItemStatus,
  type ItemType,
  type ManualTest,
  type ManualTestState,
  type MergeEvent,
  type PendingInput,
  type RepoPlacement,
  type PendingInputPayload,
  type PageComment,
  type PagePin,
  type PlanPage,
  type Project,
  type ProjectCosts,
  type ProposedItem,
  DEFAULT_RUN_OPTIONS,
  FINAL_STATUSES,
  orchestratorModel,
  type RunOptions,
  type SessionOptions,
  type CiState,
  type PrApproval,
  type PullRequest,
  type Repo,
  type Session,
  type SessionEvent,
  type SessionEventBody,
  type SessionSearch,
  type ReleaseInfo,
  type Schedule,
  type Orchestration,
  type OrchestrationStep,
  type StepOffer,
  type PlanChange,
  type NotifyOwner,
  type QuietLogEntry,
  type PlanProposal,
  type SessionKind,
  type SessionStatus,
  type Source,
  type SourceKind,
} from '../shared/types.ts';
import { searchTerms, snippetOf } from '../shared/search.ts';

const json = <T>(v: unknown, fallback: T): T => (typeof v === 'string' ? (JSON.parse(v) as T) : fallback);
const bool = (v: unknown) => v === 1 || v === 1n;
const numOrNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** A project row with its neighbours' keys (DISP-126) as a JSON array. */
const PROJECT_SELECT = `SELECT p.*, (SELECT json_group_array(n.key) FROM project_neighbours pn2 JOIN projects n ON n.id = pn2.neighbour_id
  WHERE pn2.project_id = p.id) AS neighbours FROM projects p`;

function toProject(r: Row): Project {
  return {
    id: Number(r.id),
    key: String(r.key),
    name: String(r.name),
    description: String(r.description),
    default_force_plan: bool(r.default_force_plan),
    importance_scale: json(r.importance_scale, []),
    effort_scale: json(r.effort_scale, []),
    github_account: (r.github_account as string | null) ?? null,
    claude_account: (r.claude_account as string | null) ?? null,
    claude_allowed: json<string[] | null>(r.claude_allowed, null),
    color: (r.color as string | null) ?? null,
    icon: (r.icon as string | null) ?? null,
    worker_id: numOrNull(r.worker_id),
    placement_md: String(r.placement_md ?? ''),
    agents_edit_items: bool(r.agents_edit_items),
    github_project_only: bool(r.github_project_only),
    neighbours: json<string[]>(r.neighbours, []).sort(),
    disabled: bool(r.disabled),
    disabled_at: (r.disabled_at as string | null) ?? null,
    disabled_by: (r.disabled_by as string | null) ?? null,
    created_at: String(r.created_at),
  };
}

function toRepo(r: Row): Repo {
  return {
    id: Number(r.id),
    project_id: Number(r.project_id),
    github_owner: String(r.github_owner),
    github_name: String(r.github_name),
    default_branch: String(r.default_branch),
    check_command: (r.check_command as string | null) ?? null,
    quick_check_command: (r.quick_check_command as string | null) ?? null,
    quick_test_command: (r.quick_test_command as string | null) ?? null,
    quick_test_map: json<string[]>(r.quick_test_map, []),
    local_path: (r.local_path as string | null) ?? null,
    worktree_from: (r.worktree_from as Repo['worktree_from']) ?? null,
    setup_command: (r.setup_command as string | null) ?? null,
    deploy_command: (r.deploy_command as string | null) ?? null,
    generate_command: (r.generate_command as string | null) ?? null,
    generated_paths: json<string[]>(r.generated_paths, []),
    read_dirs: json<string[]>(r.read_dirs, []),
    kind: (r.kind as Repo['kind']) ?? (r.local_path ? 'local' : 'github'),
    worker_id: numOrNull(r.worker_id),
    upstream_owner: (r.upstream_owner as string | null) ?? null,
    upstream_name: (r.upstream_name as string | null) ?? null,
    github_account: (r.project_github_account as string | null) ?? null,
    ...(r.kind === 'local' ? { placements: json<RepoPlacement[]>(r.placements_json, []).sort((a, b) => a.worker_id - b.worker_id) } : {}),
  };
}

function toSource(r: Row): Source {
  return {
    id: Number(r.id),
    project_id: Number(r.project_id),
    kind: r.kind as SourceKind,
    title: String(r.title),
    body_md: String(r.body_md),
    reporter: (r.reporter as string | null) ?? null,
    version_tag: (r.version_tag as string | null) ?? null,
    skill_name: (r.skill_name as string | null) ?? null,
    session_id: numOrNull(r.session_id),
    base_dir: (r.base_dir as string | null) ?? null,
    base_dir_worker_id: numOrNull(r.base_dir_worker_id),
    created_at: String(r.created_at),
  };
}

function toItem(r: Row): Item {
  return {
    id: Number(r.id),
    project_id: Number(r.project_id),
    number: Number(r.number),
    key: itemKey(String(r.project_key), Number(r.number)),
    type: r.type as Item['type'],
    title: String(r.title),
    body_md: String(r.body_md),
    status: r.status as ItemStatus,
    importance: Number(r.importance),
    effort: numOrNull(r.effort),
    source_id: numOrNull(r.source_id),
    labels: json(r.labels, []),
    modules: json(r.modules, []),
    marked: bool(r.marked),
    sort_order: Number(r.sort_order),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    done_at: r.done_at == null ? null : String(r.done_at),
    auto_handled: bool(r.auto_handled),
  };
}

function toPr(r: Row): PullRequest {
  return {
    id: Number(r.id),
    session_id: numOrNull(r.session_id),
    repo_id: Number(r.repo_id),
    repo_full_name: `${r.github_owner}/${r.github_name}`,
    number: Number(r.number),
    url: String(r.url),
    title: String(r.title),
    state: r.state as PullRequest['state'],
    mergeable: r.mergeable === null ? null : bool(r.mergeable),
    mergeable_state: (r.mergeable_state as string | null) ?? null,
    head_ref: String(r.head_ref),
    head_sha: (r.head_sha as string | null) ?? null,
    last_synced: (r.last_synced as string | null) ?? null,
    // no GitHub PR: a local or hosted repo's session branch, offered for review in Dispatch
    local: Number(r.number) < 0,
    // only while open and for the commit it was checked at
    blocked: r.state === 'open' && r.blocked && (r.blocked_sha ?? null) === (r.head_sha ?? null) ? String(r.blocked) : null,
    behind_at_merge: numOrNull(r.behind_at_merge),
    started_by: (r.started_by as string | null) ?? null,
    github_login: (r.github_login as string | null) ?? null,
    author: (r.author as string | null) ?? null,
    base_ref: (r.base_ref as string | null) ?? null,
    fork_sha: (r.fork_sha as string | null) ?? null,
    draft: bool(r.draft),
    changed_files: numOrNull(r.changed_files),
    ci_state: (r.ci_state as CiState | null) ?? null,
    gh_updated_at: (r.gh_updated_at as string | null) ?? null,
    approval: r.approved_at ? {
      at: String(r.approved_at), by: String(r.approved_by ?? ''), sha: (r.approved_sha as string | null) ?? null,
      review: (r.review_state as PrApproval['review']) ?? null, note: (r.review_note as string | null) ?? null,
    } : null,
  };
}

// repos carry their project's GitHub account, so every git/GitHub call knows which token to use
const REPO_SELECT = `SELECT r.*, p.github_account AS project_github_account,
  (SELECT json_group_array(json_object('worker_id', rp.worker_id, 'local_path', rp.local_path, 'root_sha', rp.root_sha, 'status', rp.status, 'detail', rp.detail, 'checked_at', rp.checked_at))
     FROM repo_placements rp WHERE rp.repo_id = r.id) AS placements_json
  FROM repos r JOIN projects p ON p.id = r.project_id`;
const ITEM_SELECT = 'SELECT i.*, p.key AS project_key FROM items i JOIN projects p ON p.id = i.project_id';
/** A batch takes an item: its status now is the one a release gives back (DISP-275). */
const SESSION_ITEM_INSERT = 'INSERT INTO session_items (session_id, item_id, prev_status) SELECT ?, id, status FROM items WHERE id = ?';
const SESSION_SELECT = `SELECT s.*, p.key AS project_key,
  (SELECT json_group_array(item_id) FROM session_items si WHERE si.session_id = s.id) AS item_ids
  FROM sessions s LEFT JOIN projects p ON p.id = s.project_id`;
const ORCH_SELECT = `SELECT o.*, s.title, s.started_by, s.status, s.options AS session_options FROM orchestrations o JOIN sessions s ON s.id = o.session_id`;
const STEP_SELECT = `SELECT st.*, p.key AS project_key FROM orchestration_steps st JOIN projects p ON p.id = st.project_id`;
const PR_SELECT = `SELECT pr.*, r.github_owner, r.github_name, r.local_path, s.started_by, s.github_login
  FROM pull_requests pr JOIN repos r ON r.id = pr.repo_id LEFT JOIN sessions s ON s.id = pr.session_id`;

/**
 * The sessions the cost and time view counts (DISP-16), as the CTE `s`: each with its cost, its run
 * time (the sum of its turn results) and `n`, how many items it has. And `share`, the split rule:
 * a session with n items gives each item 1/n of its cost and of its time, whatever the session's
 * kind (work, retry, discuss, release). A session with no item has no share.
 */
const costCte = (where: string) => `WITH s AS (
  SELECT s.id, s.project_id,
    coalesce(json_extract(s.usage, '$.cost_usd'), 0) AS cost,
    coalesce((SELECT sum(json_extract(e.body, '$.duration_ms')) FROM session_events e WHERE e.session_id = s.id AND json_extract(e.body, '$.kind') = 'result'), 0) AS ms,
    (SELECT count(*) FROM session_items si WHERE si.session_id = s.id) AS n
  FROM sessions s ${where}
), share AS (
  SELECT si.item_id, s.id AS session_id, s.project_id, s.cost * 1.0 / s.n AS cost, s.ms * 1.0 / s.n AS ms
  FROM s JOIN session_items si ON si.session_id = s.id
)`;
const COST_SUMS = 'coalesce(sum(cost), 0) AS cost_usd, coalesce(sum(ms), 0) AS duration_ms';
const toTotals = (r: Row | undefined): CostTotals => ({
  cost_usd: Number(r?.cost_usd ?? 0),
  duration_ms: Math.round(Number(r?.duration_ms ?? 0)),
  sessions: Number(r?.sessions ?? 0),
  items: Number(r?.items ?? 0),
});

/** A device that gets push notifications, and whose (DISP-65). */
export interface PushSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
  user: string;
}

export interface Comment {
  id: number;
  item_id: number;
  author: string;
  body_md: string;
  session_id: number | null;
  created_at: string;
}

export class Store {
  readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  // ---------- projects ----------
  projects(): Project[] {
    return this.db.all(`${PROJECT_SELECT} ORDER BY p.name`).map(toProject);
  }
  project(id: number): Project | undefined {
    const r = this.db.get(`${PROJECT_SELECT} WHERE p.id = ?`, id);
    return r && toProject(r);
  }
  projectByKey(key: string): Project | undefined {
    const r = this.db.get(`${PROJECT_SELECT} WHERE p.key = ?`, key.toUpperCase());
    return r && toProject(r);
  }
  /** The projects whose items this project's sessions may file (DISP-126), by key. */
  neighbours(projectId: number): Project[] {
    return this.db
      .all(`${PROJECT_SELECT} JOIN project_neighbours pn ON pn.neighbour_id = p.id WHERE pn.project_id = ? ORDER BY p.key`, projectId)
      .map(toProject);
  }
  setNeighbours(projectId: number, neighbourIds: number[]) {
    this.db.tx(() => {
      this.db.run('DELETE FROM project_neighbours WHERE project_id = ?', projectId);
      for (const id of new Set(neighbourIds)) {
        if (id !== projectId) this.db.run('INSERT INTO project_neighbours (project_id, neighbour_id) VALUES (?, ?)', projectId, id);
      }
    });
  }
  createProject(p: Omit<Project, 'id' | 'created_at' | 'disabled' | 'disabled_at' | 'disabled_by' | 'github_account' | 'claude_account' | 'claude_allowed' | 'color' | 'icon' | 'worker_id' | 'placement_md' | 'agents_edit_items' | 'github_project_only' | 'neighbours'> & Partial<Pick<Project, 'github_account' | 'claude_account' | 'claude_allowed' | 'color' | 'icon' | 'worker_id' | 'placement_md'>>): Project {
    const { lastId } = this.db.run(
      'INSERT INTO projects (key, name, description, default_force_plan, importance_scale, effort_scale) VALUES (?, ?, ?, ?, ?, ?)',
      p.key, p.name, p.description, p.default_force_plan ? 1 : 0, JSON.stringify(p.importance_scale), JSON.stringify(p.effort_scale),
    );
    return this.project(lastId)!;
  }
  updateProject(id: number, patch: Partial<Omit<Project, 'id' | 'key' | 'created_at' | 'disabled' | 'disabled_at' | 'disabled_by' | 'neighbours'>>): Project {
    const cur = this.project(id)!;
    const n = { ...cur, ...patch };
    this.db.run(
      'UPDATE projects SET name = ?, description = ?, default_force_plan = ?, importance_scale = ?, effort_scale = ?, github_account = ?, claude_account = ?, claude_allowed = ?, color = ?, icon = ?, worker_id = ?, placement_md = ?, agents_edit_items = ?, github_project_only = ? WHERE id = ?',
      n.name, n.description, n.default_force_plan ? 1 : 0, JSON.stringify(n.importance_scale), JSON.stringify(n.effort_scale),
      n.github_account, n.claude_account, n.claude_allowed?.length ? JSON.stringify(n.claude_allowed) : null, n.color, n.icon, n.worker_id, n.placement_md, n.agents_edit_items ? 1 : 0, n.github_project_only ? 1 : 0, id,
    );
    return this.project(id)!;
  }
  /**
   * Disable a project (read-only, DISP-59) or enable it again. Disabling switches off its enabled
   * schedules and marks them; enabling switches the marked ones back on, with `resume` setting
   * what else changes on them (the slot that passed meanwhile does not run).
   */
  setDisabled(id: number, by: string | null, resume: (s: Schedule) => Partial<Schedule> = () => ({})): Project {
    this.db.tx(() => {
      if (by !== null) {
        this.db.run('UPDATE projects SET disabled = 1, disabled_at = ?, disabled_by = ? WHERE id = ?', now(), by, id);
        this.db.run('UPDATE schedules SET enabled = 0, paused_by_disable = 1, updated_at = ? WHERE project_id = ? AND enabled = 1', now(), id);
        return;
      }
      this.db.run('UPDATE projects SET disabled = 0, disabled_at = NULL, disabled_by = NULL WHERE id = ?', id);
      for (const s of this.schedules(id).filter((x) => x.paused_by_disable)) this.updateSchedule(s.id, { ...resume(s), enabled: true, paused_by_disable: false });
    });
    return this.project(id)!;
  }
  isMuted(projectId: number) {
    return !!this.db.get('SELECT 1 FROM project_mutes WHERE project_id = ?', projectId);
  }
  setMuted(projectId: number, muted: boolean) {
    if (muted) this.db.run('INSERT OR IGNORE INTO project_mutes (project_id) VALUES (?)', projectId);
    else this.db.run('DELETE FROM project_mutes WHERE project_id = ?', projectId);
  }

  // ---------- repos ----------
  repos(projectId: number): Repo[] {
    return this.db.all(`${REPO_SELECT} WHERE r.project_id = ? ORDER BY r.id`, projectId).map(toRepo);
  }
  repo(id: number): Repo | undefined {
    const r = this.db.get(`${REPO_SELECT} WHERE r.id = ?`, id);
    return r && toRepo(r);
  }
  /** A local repo belongs to a worker: `worker_id`, or the default worker when not given. */
  addRepo(projectId: number, r: Omit<Repo, 'id' | 'project_id' | 'local_path' | 'worktree_from' | 'setup_command' | 'kind' | 'worker_id' | 'upstream_owner' | 'upstream_name'> & Partial<Pick<Repo, 'local_path' | 'worktree_from' | 'setup_command' | 'worker_id' | 'kind' | 'upstream_owner' | 'upstream_name'>> & { root_sha?: string | null }): Repo {
    const kind = r.local_path ? 'local' : r.kind === 'hosted' ? 'hosted' : 'github';
    const workerId = kind === 'local' ? r.worker_id ?? this.defaultWorkerId() : null;
    const { lastId } = this.db.run(
      'INSERT INTO repos (project_id, github_owner, github_name, default_branch, check_command, local_path, worktree_from, setup_command, kind, worker_id, upstream_owner, upstream_name, deploy_command) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      projectId, r.github_owner, r.github_name, r.default_branch, r.check_command, r.local_path ?? null, r.worktree_from ?? null, r.setup_command ?? null, kind, workerId,
      r.upstream_owner ?? null, r.upstream_name ?? null, r.deploy_command ?? null,
    );
    if (kind === 'local') this.db.run('INSERT INTO repo_placements (repo_id, worker_id, local_path, root_sha) VALUES (?, ?, ?, ?)', lastId, workerId, r.local_path!, r.root_sha ?? null);
    return this.repo(lastId)!;
  }

  /** A local repo's copy on a worker, added or moved to another path there (DISP-45). */
  setPlacement(repoId: number, workerId: number, localPath: string, rootSha: string | null): Repo {
    this.db.run(`INSERT INTO repo_placements (repo_id, worker_id, local_path, root_sha, status, detail, checked_at) VALUES (?, ?, ?, ?, 'ok', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (repo_id, worker_id) DO UPDATE SET local_path = excluded.local_path, root_sha = excluded.root_sha, status = 'ok', detail = NULL, checked_at = excluded.checked_at`, repoId, workerId, localPath, rootSha);
    // the home copy is mirrored on the repo row
    this.db.run('UPDATE repos SET local_path = ? WHERE id = ? AND worker_id = ?', localPath, repoId, workerId);
    return this.repo(repoId)!;
  }

  /** What a worker found at a placement's path. A first check records the repo's root commit. */
  checkedPlacement(repoId: number, workerId: number, status: RepoPlacement['status'], detail: string | null, rootSha?: string | null) {
    this.db.run(`UPDATE repo_placements SET status = ?, detail = ?, root_sha = COALESCE(root_sha, ?), checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE repo_id = ? AND worker_id = ?`,
      status, detail, rootSha ?? null, repoId, workerId);
  }

  /** Remove a worker's copy. Removing the home copy makes another copy home; the last one stays. */
  removePlacement(repoId: number, workerId: number): Repo {
    const repo = this.repo(repoId)!;
    const rest = (repo.placements ?? []).filter((p) => p.worker_id !== workerId);
    if (!rest.length) throw new Error('A local repo needs a copy on at least one worker: remove the repo instead.');
    this.db.tx(() => {
      this.db.run('DELETE FROM repo_placements WHERE repo_id = ? AND worker_id = ?', repoId, workerId);
      if (repo.worker_id === workerId) this.db.run('UPDATE repos SET worker_id = ?, local_path = ? WHERE id = ?', rest[0].worker_id, rest[0].local_path, repoId);
    });
    return this.repo(repoId)!;
  }

  /** Local repos with a copy on this worker, with that copy. */
  placementsOn(workerId: number): { repo: Repo; placement: RepoPlacement }[] {
    return this.db.all<{ repo_id: number }>('SELECT repo_id FROM repo_placements WHERE worker_id = ? ORDER BY repo_id', workerId)
      .map((r) => this.repo(Number(r.repo_id))!)
      .map((repo) => ({ repo, placement: repo.placements!.find((p) => p.worker_id === workerId)! }));
  }
  updateRepo(id: number, patch: Partial<Omit<Repo, 'id' | 'project_id'>>): Repo {
    const n = { ...this.repo(id)!, ...patch };
    this.db.run('UPDATE repos SET github_owner = ?, github_name = ?, default_branch = ?, check_command = ?, quick_check_command = ?, quick_test_command = ?, quick_test_map = ?, worktree_from = ?, setup_command = ?, read_dirs = ?, upstream_owner = ?, upstream_name = ?, deploy_command = ?, generate_command = ?, generated_paths = ? WHERE id = ?',
      n.github_owner, n.github_name, n.default_branch, n.check_command, n.quick_check_command ?? null, n.quick_test_command ?? null, n.quick_test_map?.length ? JSON.stringify(n.quick_test_map) : null, n.worktree_from, n.setup_command, n.read_dirs?.length ? JSON.stringify(n.read_dirs) : null,
      n.upstream_owner ?? null, n.upstream_name ?? null, n.deploy_command ?? null, n.generate_command ?? null, n.generated_paths?.length ? JSON.stringify(n.generated_paths) : null, id);
    return this.repo(id)!;
  }
  /** Merged PRs stay with no repo (DISP-248): releases of the other repos must still see where their items went. */
  deleteRepo(id: number) {
    this.db.tx(() => {
      this.db.run("DELETE FROM pull_requests WHERE repo_id = ? AND state != 'merged'", id);
      this.db.run('DELETE FROM repos WHERE id = ?', id);
    });
  }

  // ---------- sources ----------
  sources(projectId: number): (Source & { item_count: number })[] {
    return this.db
      .all('SELECT s.*, (SELECT count(*) FROM items i WHERE i.source_id = s.id) AS item_count FROM sources s WHERE project_id = ? ORDER BY id DESC', projectId)
      .map((r) => ({ ...toSource(r), item_count: Number(r.item_count) }));
  }
  source(id: number): Source | undefined {
    const r = this.db.get('SELECT * FROM sources WHERE id = ?', id);
    return r && toSource(r);
  }
  createSource(projectId: number, s: { kind: SourceKind; title: string; body_md: string; reporter: string | null; version_tag: string | null; skill_name: string | null; session_id?: number | null; base_dir?: string | null; base_dir_worker_id?: number | null }): Source {
    // a folder is only kept with the worker it is on
    const dir = s.base_dir && s.base_dir_worker_id ? s.base_dir : null;
    const { lastId } = this.db.run(
      'INSERT INTO sources (project_id, kind, title, body_md, reporter, version_tag, skill_name, session_id, base_dir, base_dir_worker_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      projectId, s.kind, s.title, s.body_md, s.reporter, s.version_tag, s.skill_name, s.session_id ?? null, dir, dir ? s.base_dir_worker_id ?? null : null,
    );
    return this.source(lastId)!;
  }
  updateSource(id: number, patch: Partial<Pick<Source, 'title' | 'body_md' | 'reporter' | 'version_tag' | 'skill_name' | 'kind'>>): Source {
    const n = { ...this.source(id)!, ...patch };
    this.db.run('UPDATE sources SET kind = ?, title = ?, body_md = ?, reporter = ?, version_tag = ?, skill_name = ? WHERE id = ?',
      n.kind, n.title, n.body_md, n.reporter, n.version_tag, n.skill_name, id);
    return this.source(id)!;
  }

  // ---------- items ----------
  items(projectId: number, filter: { type?: string; status?: string[]; source_id?: number } = {}): Item[] {
    const where = ['i.project_id = ?'];
    const params: (string | number)[] = [projectId];
    if (filter.type) { where.push('i.type = ?'); params.push(filter.type); }
    if (filter.status?.length) { where.push(`i.status IN (${filter.status.map(() => '?').join(',')})`); params.push(...filter.status); }
    if (filter.source_id) { where.push('i.source_id = ?'); params.push(filter.source_id); }
    return this.db
      .all(`${ITEM_SELECT} WHERE ${where.join(' AND ')} ORDER BY i.sort_order, i.importance DESC, i.number DESC`, ...params)
      .map(toItem);
  }
  item(id: number): Item | undefined {
    const r = this.db.get(`${ITEM_SELECT} WHERE i.id = ?`, id);
    return r && toItem(r);
  }
  itemByNumber(projectId: number, number: number): Item | undefined {
    const r = this.db.get(`${ITEM_SELECT} WHERE i.project_id = ? AND i.number = ?`, projectId, number);
    return r && toItem(r);
  }
  itemsByIds(ids: number[]): Item[] {
    if (!ids.length) return [];
    return this.db.all(`${ITEM_SELECT} WHERE i.id IN (${ids.map(() => '?').join(',')}) ORDER BY i.number`, ...ids).map(toItem);
  }
  /** Every write path lands here, so the scales are checked here (DISP-158). */
  /** An undefined value is not checked. */
  private checkScales(projectId: number, it: { importance?: number; effort?: number | null }) {
    if (it.importance !== undefined && (!Number.isInteger(it.importance) || it.importance < 1 || it.importance > 4)) throw new HttpError(400, `Importance must be 1 to 4, not ${it.importance}`);
    if (it.effort === undefined || it.effort === null) return;
    const scale = this.project(projectId)!.effort_scale;
    if (!Number.isInteger(it.effort) || it.effort < 0 || it.effort >= scale.length) throw new HttpError(400, `Effort ${it.effort} is outside the project scale (0 to ${scale.length - 1}: ${scale.join(', ')})`);
  }
  /** Only a source of the item's own project: another's would hand its text to this project's chats (DISP-188, DISP-218). */
  private checkSource(projectId: number, sourceId: number | null | undefined) {
    if (sourceId == null || this.source(sourceId)?.project_id === projectId) return;
    throw new HttpError(404, `No source ${sourceId} in project ${this.project(projectId)!.key}`);
  }
  createItem(projectId: number, it: { type: Item['type']; title: string; body_md: string; status: ItemStatus; importance: number; effort: number | null; source_id: number | null; labels: string[]; modules?: string[] }): Item {
    this.checkScales(projectId, it);
    this.checkSource(projectId, it.source_id);
    return this.db.tx(() => {
      const { n } = this.db.get<{ n: number }>('SELECT next_item_number AS n FROM projects WHERE id = ?', projectId)!;
      this.db.run('UPDATE projects SET next_item_number = next_item_number + 1 WHERE id = ?', projectId);
      const min = this.db.get<{ m: number | null }>('SELECT min(sort_order) AS m FROM items WHERE project_id = ?', projectId)?.m ?? 0;
      const { lastId } = this.db.run(
        'INSERT INTO items (project_id, number, type, title, body_md, status, importance, effort, source_id, labels, modules, sort_order, done_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        projectId, Number(n), it.type, it.title, it.body_md, it.status, it.importance, it.effort, it.source_id, JSON.stringify(it.labels), JSON.stringify(it.modules ?? []), Number(min) - 1, it.status === 'done' ? now() : null,
      );
      return this.item(lastId)!;
    });
  }
  createProposedItems(projectId: number, items: ProposedItem[], sourceId: number | null): Item[] {
    // all or none: one item outside the scales files none of them
    return this.db.tx(() => items.map((p) =>
      this.createItem(projectId, { ...p, status: p.type === 'bug' ? 'triage' : 'backlog', source_id: sourceId, labels: p.labels ?? [], modules: p.modules ?? [] }),
    ));
  }
  updateItem(id: number, patch: Partial<Omit<Item, 'id' | 'project_id' | 'number' | 'key' | 'created_at' | 'updated_at' | 'done_at'>>): Item {
    const old = this.item(id)!;
    const n = { ...old, ...patch };
    // only a value that changes is checked: an item kept from a longer scale still saves (DISP-183)
    const changed = <K extends 'importance' | 'effort'>(k: K) => (patch[k] !== undefined && patch[k] !== old[k] ? n[k] : undefined);
    this.checkScales(old.project_id, { importance: changed('importance'), effort: changed('effort') });
    if (patch.source_id !== undefined && patch.source_id !== old.source_id) this.checkSource(old.project_id, patch.source_id);
    // stays when an item that is done is edited; a reopened item is done again on its new date
    const doneAt = n.status !== 'done' ? null : old.status === 'done' ? old.done_at : now();
    this.db.run(
      'UPDATE items SET type = ?, title = ?, body_md = ?, status = ?, importance = ?, effort = ?, source_id = ?, labels = ?, modules = ?, marked = ?, sort_order = ?, updated_at = ?, done_at = ? WHERE id = ?',
      n.type, n.title, n.body_md, n.status, n.importance, n.effort, n.source_id, JSON.stringify(n.labels), JSON.stringify(n.modules), n.marked ? 1 : 0, n.sort_order, now(), doneAt, id,
    );
    return this.item(id)!;
  }
  /** Items a run acted on by itself (DISP-294). */
  markAutoHandled(ids: number[]) {
    for (const id of ids) this.db.run('UPDATE items SET auto_handled = 1 WHERE id = ?', id);
  }
  /** Tags and modules used in a project, most used first — suggestions for the item form. */
  facets(projectId: number): { tags: { name: string; count: number }[]; modules: { name: string; count: number }[] } {
    const count = (col: 'labels' | 'modules') =>
      this.db
        .all<{ name: string; count: number }>(
          `SELECT j.value AS name, count(*) AS count FROM items i, json_each(i.${col}) j WHERE i.project_id = ? GROUP BY lower(j.value) ORDER BY count DESC, name`,
          projectId,
        )
        .map((r) => ({ name: String(r.name), count: Number(r.count) }));
    return { tags: count('labels'), modules: count('modules') };
  }

  /** The repos each of a project's items reached through a merged pull request; other items have no entry. */
  mergedRepos(projectId: number): Map<number, number[]> {
    const rows = this.db.all<{ item_id: number; repo_id: number }>(
      `SELECT DISTINCT si.item_id, pr.repo_id FROM session_items si
       JOIN items i ON i.id = si.item_id JOIN pull_requests pr ON pr.session_id = si.session_id
       WHERE i.project_id = ? AND pr.state = 'merged'`,
      projectId,
    );
    const out = new Map<number, number[]>();
    for (const r of rows) out.set(Number(r.item_id), [...(out.get(Number(r.item_id)) ?? []), Number(r.repo_id)]);
    return out;
  }

  /** The last merge of a review in Dispatch, for a branch that goes on after a squash (DISP-327). Open again: `fork_sha` is that commit of the branch. */
  lastSquash(prId: number): { head: string; commit: string } | null {
    const r = this.db.get<{ head: string | null; merge_sha: string | null }>("SELECT CASE state WHEN 'merged' THEN head_sha ELSE fork_sha END AS head, merge_sha FROM pull_requests WHERE id = ?", prId);
    return r?.head && r.merge_sha ? { head: r.head, commit: r.merge_sha } : null;
  }

  /** The commits of each item's merged PRs into a repo (head, and the merge commit when known): where a release finds its work (DISP-280). */
  mergedShas(projectId: number, repoId: number): Map<number, string[]> {
    const rows = this.db.all<{ item_id: number; head_sha: string | null; merge_sha: string | null }>(
      `SELECT DISTINCT si.item_id, pr.head_sha, pr.merge_sha FROM session_items si
       JOIN items i ON i.id = si.item_id JOIN pull_requests pr ON pr.session_id = si.session_id
       WHERE i.project_id = ? AND pr.repo_id = ? AND pr.state = 'merged'`,
      projectId, repoId,
    );
    const out = new Map<number, string[]>();
    for (const r of rows) out.set(Number(r.item_id), [...(out.get(Number(r.item_id)) ?? []), ...[r.merge_sha, r.head_sha].filter((x): x is string => !!x)]);
    return out;
  }

  deleteItem(id: number) {
    this.db.run('DELETE FROM items WHERE id = ?', id);
  }
  comments(itemId: number): Comment[] {
    return this.db.all<Comment>('SELECT * FROM comments WHERE item_id = ? ORDER BY id', itemId);
  }
  addComment(itemId: number, author: string, body: string, sessionId: number | null = null): Comment {
    const { lastId } = this.db.run('INSERT INTO comments (item_id, author, body_md, session_id) VALUES (?, ?, ?, ?)', itemId, author, body, sessionId);
    return this.db.get<Comment>('SELECT * FROM comments WHERE id = ?', lastId)!;
  }

  /** Add items to a session's batch (no-op for ones already in it), each with the status it has now. */
  addSessionItems(sessionId: number, itemIds: number[]) {
    for (const id of itemIds) this.db.run(SESSION_ITEM_INSERT.replace('INSERT', 'INSERT OR IGNORE'), sessionId, id);
  }
  /** Take an item out of a session's batch (DISP-275): the status it had before the batch took it, or null. */
  removeSessionItem(sessionId: number, itemId: number): ItemStatus | null {
    const r = this.db.get<{ prev_status: ItemStatus | null }>('SELECT prev_status FROM session_items WHERE session_id = ? AND item_id = ?', sessionId, itemId);
    this.db.run('DELETE FROM session_items WHERE session_id = ? AND item_id = ?', sessionId, itemId);
    return r?.prev_status ?? null;
  }

  // ---------- item images ----------
  private toImage(r: Row): ItemImage & { file: string } {
    const id = Number(r.id);
    return {
      id, item_id: Number(r.item_id), comment_id: r.comment_id === null ? null : Number(r.comment_id),
      name: String(r.name), mime: String(r.mime), size: Number(r.size), author: String(r.author), created_at: String(r.created_at),
      file: String(r.file), url: `/api/images/${id}/${encodeURIComponent(String(r.name))}`,
    };
  }
  itemImages(itemId: number) {
    return this.db.all<Row>('SELECT * FROM item_images WHERE item_id = ? ORDER BY id', itemId).map((r) => this.toImage(r));
  }
  itemImage(id: number) {
    const r = this.db.get<Row>('SELECT * FROM item_images WHERE id = ?', id);
    return r ? this.toImage(r) : undefined;
  }
  addItemImage(p: { item_id: number; comment_id: number | null; name: string; file: string; mime: string; size: number; author: string }) {
    const { lastId } = this.db.run(
      'INSERT INTO item_images (item_id, comment_id, name, file, mime, size, author) VALUES (?, ?, ?, ?, ?, ?, ?)',
      p.item_id, p.comment_id, p.name, p.file, p.mime, p.size, p.author,
    );
    return this.itemImage(Number(lastId))!;
  }
  deleteItemImage(id: number) {
    this.db.run('DELETE FROM item_images WHERE id = ?', id);
  }

  // ---------- manual tests (DISP-314) ----------
  private toManualTest(r: Row): ManualTest {
    const item = r.item_id === null ? undefined : this.item(Number(r.item_id));
    return {
      id: Number(r.id), session_id: Number(r.session_id), event_id: numOrNull(r.event_id),
      quote: String(r.quote), note: String(r.note), state: r.state as ManualTestState,
      item: item ? { id: item.id, key: item.key } : null,
      created_at: String(r.created_at), closed_at: (r.closed_at as string | null) ?? null,
    };
  }
  manualTest(id: number): ManualTest | undefined {
    const r = this.db.get<Row>('SELECT * FROM manual_tests WHERE id = ?', id);
    return r ? this.toManualTest(r) : undefined;
  }
  /** Oldest first. */
  manualTests(sessionId: number): ManualTest[] {
    return this.db.all<Row>('SELECT * FROM manual_tests WHERE session_id = ? ORDER BY id', sessionId).map((r) => this.toManualTest(r));
  }
  /** How many of a session's tests are open. */
  openManualTests(sessionId: number): number {
    return Number(this.db.get<{ n: number }>("SELECT count(*) AS n FROM manual_tests WHERE session_id = ? AND state = 'open'", sessionId)!.n);
  }
  /** The ended sessions with an open test (the Finalize page), the last ended first. */
  endedWithOpenTests(): Session[] {
    return this.db
      .all(`${SESSION_SELECT} WHERE s.status IN (${FINAL_STATUSES.map(() => '?').join(',')}) AND s.id IN (SELECT session_id FROM manual_tests WHERE state = 'open') ORDER BY s.ended_at DESC, s.id DESC`, ...FINAL_STATUSES)
      .map((r) => this.toSession(r));
  }
  createManualTest(sessionId: number, t: { event_id: number | null; quote: string; note: string }): ManualTest {
    const { lastId } = this.db.run('INSERT INTO manual_tests (session_id, event_id, quote, note) VALUES (?, ?, ?, ?)', sessionId, t.event_id, t.quote, t.note);
    return this.manualTest(lastId)!;
  }
  updateManualTest(id: number, patch: { quote?: string; note?: string; state?: ManualTestState; item_id?: number }): ManualTest {
    const old = this.manualTest(id)!;
    const n = { quote: patch.quote ?? old.quote, note: patch.note ?? old.note, state: patch.state ?? old.state };
    const closedAt = n.state === 'open' ? null : n.state === old.state ? old.closed_at : now();
    this.db.run('UPDATE manual_tests SET quote = ?, note = ?, state = ?, item_id = ?, closed_at = ? WHERE id = ?', n.quote, n.note, n.state, patch.item_id ?? old.item?.id ?? null, closedAt, id);
    return this.manualTest(id)!;
  }
  /** The open ones go to the session that takes over; the messages they quote stay behind. Returns how many. */
  moveOpenManualTests(from: number, to: number): number {
    return this.db.run("UPDATE manual_tests SET session_id = ?, event_id = NULL WHERE session_id = ? AND state = 'open'", to, from).changes;
  }
  deleteManualTest(id: number): void {
    this.db.run('DELETE FROM manual_tests WHERE id = ?', id);
  }

  // ---------- planning sessions (DISP-317) ----------
  createPlanSession(sessionId: number, projectIds: number[]): void {
    this.db.run('INSERT INTO plan_sessions (session_id, project_ids) VALUES (?, ?)', sessionId, JSON.stringify(projectIds));
  }
  /** The projects a planning session plans for, in the order they were picked. */
  planProjects(sessionId: number): Project[] {
    const r = this.db.get<{ project_ids: string }>('SELECT project_ids FROM plan_sessions WHERE session_id = ?', sessionId);
    return r ? (JSON.parse(r.project_ids) as number[]).flatMap((id) => this.project(id) ?? []) : [];
  }

  /** The session a plan, or the phase a note is on, belongs to: who started it may change them. */
  planSessionId(planId: number): number | undefined {
    return this.db.get<{ session_id: number }>('SELECT session_id FROM plans WHERE id = ?', planId)?.session_id;
  }
  /** The plan whose documents this batch holds. */
  documentsPlan(sessionId: number): number | undefined {
    return this.db.get<{ plan_id: number }>('SELECT plan_id FROM plan_documents WHERE session_id = ?', sessionId)?.plan_id;
  }
  phaseNoteSessionId(noteId: number): number | undefined {
    return this.db.get<{ session_id: number }>('SELECT pl.session_id FROM plan_phase_notes n JOIN plan_phases p ON p.id = n.phase_id JOIN plans pl ON pl.id = p.plan_id WHERE n.id = ?', noteId)?.session_id;
  }

  phaseRemovalSessionId(removalId: number): number | undefined {
    return this.db.get<{ session_id: number }>('SELECT pl.session_id FROM phase_removals r JOIN plans pl ON pl.id = r.plan_id WHERE r.id = ?', removalId)?.session_id;
  }

  phaseChangeSessionId(changeId: number): number | undefined {
    return this.db.get<{ session_id: number }>('SELECT pl.session_id FROM phase_looks l JOIN plans pl ON pl.id = l.plan_id WHERE l.id = ?', changeId)?.session_id;
  }

  finishSessionId(finishId: number): number | undefined {
    return this.db.get<{ session_id: number }>('SELECT pl.session_id FROM plan_finishes f JOIN plans pl ON pl.id = f.plan_id WHERE f.id = ?', finishId)?.session_id;
  }

  // ---------- pages of a planning session ----------
  planPages(sessionId: number): PlanPage[] {
    const versions = this.db.all<Row>('SELECT v.* FROM plan_page_versions v JOIN plan_pages p ON p.id = v.page_id WHERE p.session_id = ? ORDER BY v.version DESC', sessionId);
    return this.db.all<Row>('SELECT * FROM plan_pages WHERE session_id = ? ORDER BY id', sessionId).map((r) => ({
      id: Number(r.id), session_id: Number(r.session_id), name: String(r.name), kind: r.kind as PlanPage['kind'],
      versions: versions.filter((v) => v.page_id === r.id).map((v) => ({
        id: Number(v.id), page_id: Number(v.page_id), version: Number(v.version), note: String(v.note), size: Number(v.size), created_at: String(v.created_at),
      })),
    }));
  }
  /** Where a version is stored, and which page of which session it is. */
  pageVersion(id: number): { id: number; version: number; file: string; page: string; kind: PlanPage['kind']; session_id: number } | undefined {
    return this.db.get('SELECT v.id, v.version, v.file, p.name AS page, p.kind, p.session_id FROM plan_page_versions v JOIN plan_pages p ON p.id = v.page_id WHERE v.id = ?', id);
  }
  /** The next version of the page with this name, which is made when it is not there. */
  addPageVersion(sessionId: number, name: string, kind: PlanPage['kind'], v: { note: string; file: string; size: number }): { id: number; version: number } {
    return this.db.tx(() => {
      this.db.run('INSERT INTO plan_pages (session_id, name, kind) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', sessionId, name, kind);
      const page = this.db.get<{ id: number }>('SELECT id FROM plan_pages WHERE session_id = ? AND name = ?', sessionId, name)!.id;
      const version = this.db.get<{ n: number }>('SELECT coalesce(max(version), 0) + 1 AS n FROM plan_page_versions WHERE page_id = ?', page)!.n;
      const { lastId } = this.db.run('INSERT INTO plan_page_versions (page_id, version, note, file, size) VALUES (?, ?, ?, ?, ?)', page, version, v.note, v.file, v.size);
      return { id: lastId, version };
    });
  }

  // ---------- comments on those pages ----------
  private toPageComment(r: Row): PageComment {
    return {
      id: Number(r.id), version_id: Number(r.version_id), pin: JSON.parse(String(r.pin)) as PagePin, text: String(r.text), state: r.state as PageComment['state'],
      reply: r.reply === null ? null : String(r.reply), handled_version_id: numOrNull(r.handled_version_id), created_at: String(r.created_at),
    };
  }
  /** Its comments go with it. */
  deletePageVersion(id: number): void {
    this.db.run('DELETE FROM plan_page_versions WHERE id = ?', id);
  }
  pageComment(id: number): PageComment | undefined {
    const r = this.db.get<Row>('SELECT * FROM plan_page_comments WHERE id = ?', id);
    return r && this.toPageComment(r);
  }
  pageComments(sessionId: number): PageComment[] {
    return this.db.all<Row>('SELECT c.* FROM plan_page_comments c JOIN plan_page_versions v ON v.id = c.version_id JOIN plan_pages p ON p.id = v.page_id WHERE p.session_id = ? ORDER BY c.id', sessionId)
      .map((r) => this.toPageComment(r));
  }
  addPageComment(versionId: number, c: { pin: PagePin; text: string }): PageComment {
    return this.pageComment(this.db.run('INSERT INTO plan_page_comments (version_id, pin, text) VALUES (?, ?, ?)', versionId, JSON.stringify(c.pin), c.text).lastId)!;
  }
  setPageCommentText(id: number, text: string): PageComment {
    this.db.run('UPDATE plan_page_comments SET text = ? WHERE id = ?', text, id);
    return this.pageComment(id)!;
  }
  deletePageComment(id: number): void {
    this.db.run('DELETE FROM plan_page_comments WHERE id = ?', id);
  }
  pageCommentsSent(ids: number[]): void {
    for (const id of ids) this.db.run("UPDATE plan_page_comments SET state = 'sent', sent_at = ? WHERE id = ?", now(), id);
  }
  answerPageComment(id: number, a: { state: 'handled' | 'declined'; reply: string; version_id: number | null }): void {
    this.db.run('UPDATE plan_page_comments SET state = ?, reply = ?, handled_version_id = ? WHERE id = ?', a.state, a.reply, a.version_id, id);
  }

  /** The default worker: the setting, if it names a live worker, else the legacy one (no hash). */
  defaultWorkerId(): number {
    return new Workers(this.db).defaultId();
  }

  // ---------- sessions ----------
  private toSession(r: Row): Session {
    return {
      id: Number(r.id),
      project_id: numOrNull(r.project_id),
      project_key: (r.project_key as string | null) ?? null,
      kind: r.kind as SessionKind,
      title: String(r.title),
      status: r.status as SessionStatus,
      force_plan: bool(r.force_plan),
      branch: (r.branch as string | null) ?? null,
      sdk_session_id: (r.sdk_session_id as string | null) ?? null,
      run_model: (r.run_model as string | null) ?? null,
      initial_prompt: String(r.initial_prompt),
      source_id: numOrNull(r.source_id),
      waiting_reason: (r.waiting_reason as string | null) ?? null,
      last_text: (r.last_text as string | null) ?? null,
      usage: json(r.usage, null),
      options: { ...DEFAULT_RUN_OPTIONS, ...json<Partial<SessionOptions>>(r.options, {}) },
      claude_account: (r.claude_account as string | null) ?? null,
      worker_id: numOrNull(r.worker_id),
      paused: bool(r.paused),
      pending_prompt: (r.pending_prompt as string | null) ?? null,
      moved_from: numOrNull(r.moved_from),
      item_ids: json<number[]>(r.item_ids, []),
      release: json(r.release_info, null),
      schedule_id: numOrNull(r.schedule_id),
      login_needed: json(r.login_needed, null),
      limit_wait: json(r.limit_wait, null),
      unclean: (r.unclean as string | null) ?? null,
      started_by: (r.started_by as string | null) ?? null,
      github_login: (r.github_login as string | null) ?? null,
      closed_at: (r.closed_at as string | null) ?? null,
      closed_reason: (r.closed_reason as Session['closed_reason']) ?? null,
      retry_of: numOrNull(r.retry_of),
      about_session: numOrNull(r.about_session),
      github_check: bool(r.github_check),
      orchestrator_id: numOrNull(r.orchestrator_id),
      run_kind: (r.run_kind as string | null) ?? null,
      run_repo_ids: json<number[] | null>(r.run_repo_ids, null),
      auto_handled: bool(r.auto_handled),
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
      ended_at: (r.ended_at as string | null) ?? null,
    };
  }
  /**
   * Chats (assistant, discuss) are left out unless asked for by `kind` or `all_kinds`; `started_by`: only
   * those that user started. `updated_after` / `updated_before`: ISO times; `limit` null: no limit (default 200).
   */
  sessions(filter: { project_id?: number; statuses?: SessionStatus[]; kind?: SessionKind; all_kinds?: boolean; started_by?: string | null; updated_after?: string; updated_before?: string; limit?: number | null } = {}): Session[] {
    const where: string[] = [];
    const params: (string | number | null)[] = [];
    if (filter.project_id) { where.push('s.project_id = ?'); params.push(filter.project_id); }
    // null: started by no user
    if (filter.started_by !== undefined) { where.push('s.started_by IS ?'); params.push(filter.started_by); }
    if (filter.kind) { where.push('s.kind = ?'); params.push(filter.kind); }
    else if (!filter.all_kinds) where.push("s.kind NOT IN ('assistant', 'discuss')");
    if (filter.updated_after) { where.push('s.updated_at > ?'); params.push(filter.updated_after); }
    if (filter.updated_before) { where.push('s.updated_at < ?'); params.push(filter.updated_before); }
    if (filter.statuses?.length) { where.push(`s.status IN (${filter.statuses.map(() => '?').join(',')})`); params.push(...filter.statuses); }
    const sql = `${SESSION_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY s.updated_at DESC LIMIT ?`;
    return this.db.all(sql, ...params, filter.limit === null ? -1 : filter.limit ?? 200).map((r) => this.toSession(r));
  }
  /**
   * Activity's search over the full history (DISP-54), newest first. Every word of `q` must be in
   * the title, the first prompt, or a message (the owner's or Claude's) of the chat. All kinds,
   * chats too, unless `kind` is given. `from` / `to` (ISO times, `to` not included) bound when it
   * started. Each hit has a piece of the message that matches most words.
   */
  searchSessions(f: { q?: string; project_id?: number; kind?: SessionKind; from?: string; to?: string; limit?: number; offset?: number } = {}): SessionSearch {
    const where: string[] = [];
    const params: (string | number)[] = [];
    const terms = searchTerms(f.q ?? '');
    const likes = terms.map((t) => `%${t.replace(/[\\%_]/g, '\\$&')}%`);
    // a word (or quoted phrase) as an FTS5 prefix phrase: "zeb" finds "Zebra"
    const phrases = terms.map((t) => `"${t.replace(/"/g, '""')}"*`);
    const inText = (q: string) => `text : (${q})`;
    terms.forEach((_, i) => {
      where.push(`(ulower(s.title) LIKE ? ESCAPE '\\' OR ulower(s.initial_prompt) LIKE ? ESCAPE '\\' OR s.id IN (SELECT session_id FROM session_event_text WHERE session_event_text MATCH ?))`);
      params.push(likes[i], likes[i], inText(phrases[i]));
    });
    if (f.project_id) {
      // a planning session has no project of its own, but a list of them (DISP-317)
      where.push('(s.project_id = ? OR s.id IN (SELECT p.session_id FROM plan_sessions p, json_each(p.project_ids) j WHERE j.value = ?))');
      params.push(f.project_id, f.project_id);
    }
    if (f.kind) { where.push('s.kind = ?'); params.push(f.kind); }
    if (f.from) { where.push('s.created_at >= ?'); params.push(f.from); }
    if (f.to) { where.push('s.created_at < ?'); params.push(f.to); }
    const limit = Math.min(Math.max(f.limit ?? 30, 1), 100);
    const rows = this.db.all(
      `${SESSION_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY s.updated_at DESC, s.id DESC LIMIT ? OFFSET ?`,
      ...params, limit + 1, Math.max(f.offset ?? 0, 0),
    );
    // the message with the most words of the query, the newest among equals
    const words = (text: string) => terms.filter((t) => text.toLowerCase().includes(t)).length;
    return {
      sessions: rows.slice(0, limit).map((r) => {
        const s = this.toSession(r);
        const hits = terms.length
          ? this.db.all<{ text: string }>('SELECT text FROM session_event_text WHERE session_event_text MATCH ? ORDER BY rowid DESC', `session_id : "${s.id}" AND ${inText(phrases.join(' OR '))}`)
          : [];
        const hit = hits.reduce<{ text: string } | undefined>((a, h) => (!a || words(h.text) > words(a.text) ? h : a), undefined);
        const from = hit?.text ?? (terms.some((t) => s.initial_prompt.toLowerCase().includes(t)) ? s.initial_prompt : null);
        return { ...s, snippet: from ? snippetOf(from, terms) : null };
      }),
      has_more: rows.length > limit,
    };
  }
  session(id: number): Session | undefined {
    const r = this.db.get(`${SESSION_SELECT} WHERE s.id = ?`, id);
    return r && this.toSession(r);
  }
  sessionsForItem(itemId: number, kind?: SessionKind): Session[] {
    const k = kind ? 's.kind = ?' : "s.kind != 'discuss'";
    return this.db
      .all(`${SESSION_SELECT} WHERE ${k} AND s.id IN (SELECT session_id FROM session_items WHERE item_id = ?) ORDER BY s.id DESC`, ...(kind ? [kind] : []), itemId)
      .map((r) => this.toSession(r));
  }
  /** `started_by`: the user who started it (null: no user); `worker_id`: the worker it runs on. */
  createSession(s: { project_id: number | null; kind: SessionKind; title: string; status: SessionStatus; force_plan: boolean; branch: string | null; initial_prompt: string; source_id: number | null; item_ids: number[]; options?: SessionOptions; claude_account?: string | null; worker_id: number; started_by: string | null; moved_from?: number | null; release?: ReleaseInfo | null; schedule_id?: number | null; retry_of?: number | null; about_session?: number | null; github_check?: boolean; run_kind?: string | null; run_repo_ids?: number[] | null; auto_handled?: boolean }): Session {
    return this.db.tx(() => {
      const { lastId } = this.db.run(
        'INSERT INTO sessions (project_id, kind, title, status, force_plan, branch, initial_prompt, source_id, options, claude_account, worker_id, moved_from, release_info, schedule_id, started_by, retry_of, about_session, github_check, run_kind, run_repo_ids, auto_handled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        s.project_id, s.kind, s.title, s.status, s.force_plan ? 1 : 0, s.branch, s.initial_prompt, s.source_id, JSON.stringify(s.options ?? DEFAULT_RUN_OPTIONS), s.claude_account ?? null,
        s.worker_id, s.moved_from ?? null, s.release ? JSON.stringify(s.release) : null, s.schedule_id ?? null, s.started_by, s.retry_of ?? null, s.about_session ?? null, s.github_check ? 1 : 0,
        s.run_kind ?? null, s.run_repo_ids ? JSON.stringify(s.run_repo_ids) : null, s.auto_handled ? 1 : 0,
      );
      for (const id of s.item_ids) this.db.run(SESSION_ITEM_INSERT, lastId, id);
      return this.session(lastId)!;
    });
  }
  updateSession(id: number, patch: Partial<Pick<Session, 'status' | 'branch' | 'sdk_session_id' | 'run_model' | 'waiting_reason' | 'last_text' | 'usage' | 'title' | 'ended_at' | 'options' | 'worker_id' | 'paused' | 'pending_prompt' | 'login_needed' | 'limit_wait' | 'unclean' | 'github_login' | 'closed_at' | 'closed_reason' | 'auto_handled'>>): Session {
    const sets: string[] = ['updated_at = ?'];
    const params: (string | number | null)[] = [now()];
    for (const [k, v] of Object.entries(patch)) {
      sets.push(`${k} = ?`);
      params.push(k === 'usage' || k === 'options' || ((k === 'login_needed' || k === 'limit_wait') && v) ? JSON.stringify(v) : typeof v === 'boolean' ? (v ? 1 : 0) : (v as string | null));
    }
    this.db.run(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
    return this.session(id)!;
  }
  /** Failed agent sessions the owner has not closed (DISP-81), newest first. */
  failedOpen(limit = 50): Session[] {
    return this.db
      .all(`${SESSION_SELECT} WHERE s.status = 'failed' AND s.closed_at IS NULL AND s.kind NOT IN ('assistant', 'discuss') ORDER BY s.updated_at DESC LIMIT ?`, limit)
      .map((r) => this.toSession(r));
  }
  /** The session that retries `id` (DISP-81), if any. */
  retryOf(id: number): Session | undefined {
    const r = this.db.get(`${SESSION_SELECT} WHERE s.retry_of = ? ORDER BY s.id DESC LIMIT 1`, id);
    return r && this.toSession(r);
  }
  /** Discussions of why session `id` failed (DISP-81), newest first. */
  discussionsAbout(id: number): Session[] {
    return this.db.all(`${SESSION_SELECT} WHERE s.about_session = ? ORDER BY s.id DESC`, id).map((r) => this.toSession(r));
  }
  /** The text of a session's last error in its chat. */
  lastError(sessionId: number): string | null {
    return this.db.get<{ text: string | null }>("SELECT json_extract(body, '$.text') AS text FROM session_events WHERE session_id = ? AND json_extract(body, '$.kind') = 'error' ORDER BY seq DESC LIMIT 1", sessionId)?.text ?? null;
  }
  /** Everything waiting to start, chats included (they wait for their worker too). */
  queued(): Session[] {
    return this.db.all(`${SESSION_SELECT} WHERE s.status = 'queued' ORDER BY s.id`).map((r) => this.toSession(r));
  }
  /**
   * Earlier work sessions in this project that a queued "after" batch may wait on, with their open
   * PRs: not done yet, or done with a PR still open (DISP-157). `alsoIds` are kept whatever their
   * state (sessions whose merge check still runs). A session done with no open PR is left out.
   */
  earlierWork(s: Session, alsoIds: number[] = []): (Session & { open_prs: PullRequest[] })[] {
    const also = alsoIds.length ? ` OR s.id IN (${alsoIds.map(() => '?').join(',')})` : '';
    const rows = this.db
      .all(
        `${SESSION_SELECT} WHERE s.project_id = ? AND s.id < ? AND s.kind = 'work' AND s.status NOT IN ('stopped','failed')
          AND (s.status IN ('queued','running','waiting_input','idle')
            OR EXISTS (SELECT 1 FROM pull_requests op WHERE op.session_id = s.id AND op.state = 'open')${also})
          ORDER BY s.id`,
        s.project_id ?? -1, s.id, ...alsoIds,
      )
      .map((r) => this.toSession(r));
    if (!rows.length) return [];
    const prs = this.db
      .all(`${PR_SELECT} WHERE pr.state = 'open' AND pr.session_id IN (${rows.map(() => '?').join(',')}) ORDER BY pr.id DESC`, ...rows.map((r) => r.id))
      .map(toPr);
    return rows.map((r) => ({ ...r, open_prs: prs.filter((p) => p.session_id === r.id) }));
  }

  // ---------- schedules ----------
  private toSchedule(r: Row): Schedule {
    return {
      id: Number(r.id),
      project_id: Number(r.project_id),
      name: String(r.name),
      at_time: String(r.at_time),
      days: json<number[]>(r.days, []),
      scope_md: String(r.scope_md),
      max_batches: Number(r.max_batches),
      options: { ...DEFAULT_RUN_OPTIONS, ...json<Partial<RunOptions>>(r.options, {}) },
      enabled: bool(r.enabled),
      paused_by_disable: bool(r.paused_by_disable),
      last_slot: (r.last_slot as string | null) ?? null,
      last_session_id: numOrNull(r.last_session_id),
      last_error: (r.last_error as string | null) ?? null,
      owner: (r.owner as string | null) ?? null,
      run_kind: (r.run_kind as string | null) ?? null,
      repo_ids: json<number[] | null>(r.repo_ids, null),
      prompt_md: (r.prompt_md as string | null) ?? null,
      project_ids: json<number[] | null>(r.project_ids, null),
      finish: (r.finish as Schedule['finish']) ?? null,
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    };
  }
  /** One project's schedules, or every one (the scheduler). */
  schedules(projectId?: number): Schedule[] {
    return (projectId === undefined
      ? this.db.all('SELECT * FROM schedules ORDER BY id')
      : this.db.all('SELECT * FROM schedules WHERE project_id = ? ORDER BY at_time, id', projectId)).map((r) => this.toSchedule(r));
  }
  /** A project's schedules, and those of other projects whose run covers one of its repos (DISP-296) or names it (a prompt run, DISP-307). */
  schedulesCovering(projectId: number): Schedule[] {
    return this.db.all(
      `SELECT * FROM schedules s WHERE s.project_id = ? OR EXISTS (SELECT 1 FROM json_each(s.repo_ids) j JOIN repos r ON r.id = j.value WHERE r.project_id = ?)
         OR EXISTS (SELECT 1 FROM json_each(s.project_ids) j WHERE j.value = ?) ORDER BY s.at_time, s.id`,
      projectId, projectId, projectId,
    ).map((r) => this.toSchedule(r));
  }
  schedule(id: number): Schedule | undefined {
    const r = this.db.get('SELECT * FROM schedules WHERE id = ?', id);
    return r && this.toSchedule(r);
  }
  createSchedule(projectId: number, s: Pick<Schedule, 'name' | 'at_time' | 'days' | 'scope_md' | 'max_batches' | 'options' | 'enabled' | 'last_slot'> & Partial<Pick<Schedule, 'run_kind' | 'repo_ids' | 'prompt_md' | 'project_ids' | 'finish'>> & { owner: string }): Schedule {
    const { lastId } = this.db.run(
      'INSERT INTO schedules (project_id, name, at_time, days, scope_md, max_batches, options, enabled, last_slot, owner, run_kind, repo_ids, prompt_md, project_ids, finish) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      projectId, s.name, s.at_time, JSON.stringify(s.days), s.scope_md, s.max_batches, JSON.stringify(s.options), s.enabled ? 1 : 0, s.last_slot, s.owner,
      s.run_kind ?? null, s.repo_ids ? JSON.stringify(s.repo_ids) : null, s.prompt_md ?? null, s.project_ids ? JSON.stringify(s.project_ids) : null, s.finish ?? null,
    );
    return this.schedule(lastId)!;
  }
  updateSchedule(id: number, patch: Partial<Omit<Schedule, 'id' | 'project_id' | 'owner' | 'created_at' | 'updated_at'>>): Schedule {
    const sets: string[] = ['updated_at = ?'];
    const params: (string | number | null)[] = [now()];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      sets.push(`${k} = ?`);
      params.push(k === 'days' || k === 'options' || ((k === 'repo_ids' || k === 'project_ids') && v) ? JSON.stringify(v) : typeof v === 'boolean' ? (v ? 1 : 0) : (v as string | number | null));
    }
    this.db.run(`UPDATE schedules SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
    return this.schedule(id)!;
  }
  /** The planner sessions a schedule started from session `fromId` on: its last run, in every project it reached (DISP-296). */
  scheduleRunsFrom(scheduleId: number, fromId: number): Session[] {
    return this.db.all(`${SESSION_SELECT} WHERE s.schedule_id = ? AND s.kind = 'planner' AND s.id >= ? ORDER BY s.id`, scheduleId, fromId).map((r) => this.toSession(r));
  }
  deleteSchedule(id: number) {
    this.db.run('DELETE FROM schedules WHERE id = ?', id);
  }

  // ---------- orchestrations ----------
  private toStep(r: Row): OrchestrationStep {
    const itemIds = json<number[]>(r.item_ids, []);
    // in the order of item_ids, so the app can link each key to its item (DISP-255)
    const keys = new Map(this.itemsByIds(itemIds).map((i) => [i.id, i.key]));
    return {
      id: Number(r.id),
      orchestration_id: Number(r.orchestration_id),
      position: Number(r.position),
      title: String(r.title),
      project_id: Number(r.project_id),
      project_key: String(r.project_key),
      prompt_md: String(r.prompt_md),
      item_ids: itemIds,
      item_keys: itemIds.map((id) => keys.get(id) ?? `deleted item ${id}`),
      worker: (r.worker as string | null) ?? null,
      check_level: (r.check_level as OrchestrationStep['check_level']) ?? null,
      depends_on: json<number[]>(r.depends_on, []),
      needs: json<OrchestrationStep['needs']>(r.needs, []),
      state: r.state as OrchestrationStep['state'],
      note: (r.note as string | null) ?? null,
      child_session_id: numOrNull(r.child_session_id),
      seen: (r.seen as string | null) ?? null,
      deploys: json(r.deploys, {}),
      deploys_started: json(r.deploys_started, {}),
      messages_sent: Number(r.messages_sent ?? 0),
      offer: (r.offer as StepOffer | null) ?? null,
      offer_messages: numOrNull(r.offer_messages),
      offered_at: (r.offered_at as string | null) ?? null,
      optional: bool(r.optional),
    };
  }
  private toOrchestration(r: Row): Orchestration {
    const projectIds = json<number[]>(r.project_ids, []);
    const id = Number(r.session_id);
    return {
      session_id: id,
      title: String(r.title),
      goal: String(r.goal),
      project_ids: projectIds,
      project_keys: projectIds.flatMap((p) => this.project(p)?.key ?? []),
      phase: r.phase as Orchestration['phase'],
      paused_from: (r.paused_from as Orchestration['paused_from']) ?? null,
      plan_md: String(r.plan_md),
      plan_approved: bool(r.plan_approved),
      plan_version: Number(r.plan_version),
      plan_notified_version: Number(r.plan_notified_version ?? 0),
      finish_notified: bool(r.finish_notified),
      max_children: Number(r.max_children),
      model: orchestratorModel(json<Partial<SessionOptions>>(r.session_options, {}).model),
      effort: json<Partial<RunOptions>>(r.session_options, {}).effort ?? 'default',
      answer_children: bool(r.answer_children),
      notify_owner: r.notify_owner === 'all' ? 'all' : 'needs_you',
      quiet_log: this.quietLog(id),
      options: { ...DEFAULT_RUN_OPTIONS, ...json<Partial<RunOptions>>(r.options, {}) },
      unattended: bool(r.unattended),
      steps: this.db.all(`${STEP_SELECT} WHERE st.orchestration_id = ? ORDER BY st.position`, id).map((x) => this.toStep(x)),
      proposal: json<PlanProposal | null>(r.proposal, null),
      changes: this.planChanges(id),
      waiting: null,
      cost_usd: 0,
      cost_limit_usd: r.cost_limit_usd === null || r.cost_limit_usd === undefined ? null : Number(r.cost_limit_usd),
      paused_reason: (r.paused_reason as string | null) ?? null,
      next_wake: null,
      started_by: (r.started_by as string | null) ?? null,
      status: r.status as SessionStatus,
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    };
  }
  createOrchestration(o: { session_id: number; goal: string; project_ids: number[]; max_children: number; options: RunOptions; answer_children?: boolean; notify_owner?: NotifyOwner; cost_limit_usd?: number | null; unattended?: boolean }) {
    this.db.run('INSERT INTO orchestrations (session_id, goal, project_ids, max_children, options, answer_children, notify_owner, cost_limit_usd, unattended) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      o.session_id, o.goal, JSON.stringify(o.project_ids), o.max_children, JSON.stringify(o.options), o.answer_children === false ? 0 : 1, o.notify_owner ?? 'needs_you', o.cost_limit_usd ?? null, o.unattended ? 1 : 0);
  }
  /** The orchestration an orchestrator session holds, with its steps in plan order. */
  orchestration(sessionId: number): Orchestration | undefined {
    const r = this.db.get(`${ORCH_SELECT} WHERE o.session_id = ?`, sessionId);
    return r && this.toOrchestration(r);
  }
  /** Newest first. */
  orchestrations(): Orchestration[] {
    return this.db.all(`${ORCH_SELECT} ORDER BY o.session_id DESC LIMIT 100`).map((r) => this.toOrchestration(r));
  }
  /** All that are not done or stopped, however old: their timers and offers still run (DISP-182). */
  liveOrchestrations(): Orchestration[] {
    return this.db.all(`${ORCH_SELECT} WHERE o.phase NOT IN ('done', 'stopped') ORDER BY o.session_id DESC`).map((r) => this.toOrchestration(r));
  }
  updateOrchestration(sessionId: number, patch: Partial<Pick<Orchestration, 'phase' | 'paused_from' | 'plan_md' | 'plan_approved' | 'plan_version' | 'plan_notified_version' | 'finish_notified' | 'max_children' | 'project_ids' | 'answer_children' | 'notify_owner' | 'cost_limit_usd' | 'paused_reason' | 'options' | 'proposal' | 'unattended'>>) {
    const sets: string[] = ['updated_at = ?'];
    const params: (string | number | null)[] = [now()];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      sets.push(`${k} = ?`);
      params.push(k === 'project_ids' || k === 'options' || (k === 'proposal' && v !== null) ? JSON.stringify(v) : typeof v === 'boolean' ? (v ? 1 : 0) : (v as string | number | null));
    }
    this.db.run(`UPDATE orchestrations SET ${sets.join(', ')} WHERE session_id = ?`, ...params, sessionId);
  }
  /**
   * The plan's steps, in this order. A step given by `id` keeps its row (state, child session);
   * the others are new. Rows left out are removed. `after`: places in this list, from 1.
   */
  replaceSteps(sessionId: number, steps: { id?: number; title: string; project_id: number; prompt_md: string; item_ids: number[]; after: number[]; optional?: boolean; worker?: string | null; check_level?: OrchestrationStep['check_level']; needs?: { path: string; step: number }[] }[]): number[] {
    return this.db.tx(() => {
      const kept = new Set(steps.flatMap((s) => (s.id ? [s.id] : [])));
      for (const old of this.db.all<{ id: number }>('SELECT id FROM orchestration_steps WHERE orchestration_id = ?', sessionId)) {
        if (!kept.has(Number(old.id))) this.db.run('DELETE FROM orchestration_steps WHERE id = ?', Number(old.id));
      }
      const ids = steps.map((s, i) => {
        if (s.id) {
          this.db.run('UPDATE orchestration_steps SET position = ?, title = ?, project_id = ?, prompt_md = ?, item_ids = ?, optional = ?, worker = ?, check_level = ? WHERE id = ? AND orchestration_id = ?',
            i + 1, s.title, s.project_id, s.prompt_md, JSON.stringify(s.item_ids), s.optional ? 1 : 0, s.worker ?? null, s.check_level ?? null, s.id, sessionId);
          return s.id;
        }
        return Number(this.db.run('INSERT INTO orchestration_steps (orchestration_id, position, title, project_id, prompt_md, item_ids, optional, worker, check_level) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          sessionId, i + 1, s.title, s.project_id, s.prompt_md, JSON.stringify(s.item_ids), s.optional ? 1 : 0, s.worker ?? null, s.check_level ?? null).lastId);
      });
      steps.forEach((s, i) => this.db.run('UPDATE orchestration_steps SET depends_on = ?, needs = ? WHERE id = ?',
        JSON.stringify(s.after.map((n) => ids[n - 1])), JSON.stringify((s.needs ?? []).map((nd) => ({ path: nd.path, step_id: ids[nd.step - 1] }))), ids[i]));
      this.db.run('UPDATE orchestrations SET updated_at = ? WHERE session_id = ?', now(), sessionId);
      return ids;
    });
  }
  /** The plan's history (DISP-119), oldest first. */
  planChanges(sessionId: number): PlanChange[] {
    return this.db.all('SELECT * FROM orchestration_changes WHERE orchestration_id = ? ORDER BY id', sessionId).map((r) => ({
      id: Number(r.id), kind: r.kind as PlanChange['kind'], decided_by: r.decided_by as PlanChange['decided_by'], summary: String(r.summary),
      reason: String(r.reason ?? ''), verification: (r.verification as string | null) ?? null, step_id: numOrNull(r.step_id), created_at: String(r.created_at),
    }));
  }
  /** What the orchestrator handled without a push (DISP-122), newest first. */
  quietLog(sessionId: number, limit = 100): QuietLogEntry[] {
    return this.db.all('SELECT * FROM orchestration_log WHERE orchestration_id = ? ORDER BY id DESC LIMIT ?', sessionId, limit).map((r) => ({
      id: Number(r.id), session_id: numOrNull(r.session_id), step_id: numOrNull(r.step_id), text: String(r.text), created_at: String(r.created_at),
    }));
  }
  addQuietLog(sessionId: number, e: { session_id: number | null; step_id: number | null; text: string }) {
    this.db.run('INSERT INTO orchestration_log (orchestration_id, session_id, step_id, text) VALUES (?, ?, ?, ?)', sessionId, e.session_id, e.step_id, e.text);
  }
  addPlanChange(sessionId: number, c: Omit<PlanChange, 'id' | 'created_at'>) {
    this.db.run('INSERT INTO orchestration_changes (orchestration_id, kind, decided_by, summary, reason, verification, step_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      sessionId, c.kind, c.decided_by, c.summary, c.reason, c.verification, c.step_id);
  }
  step(id: number): OrchestrationStep | undefined {
    const r = this.db.get(`${STEP_SELECT} WHERE st.id = ?`, id);
    return r && this.toStep(r);
  }
  /** The step a work session runs. */
  stepOfChild(sessionId: number): OrchestrationStep | undefined {
    const r = this.db.get(`${STEP_SELECT} WHERE st.child_session_id = ?`, sessionId);
    return r && this.toStep(r);
  }
  updateStep(id: number, patch: Partial<Pick<OrchestrationStep, 'state' | 'worker' | 'note' | 'child_session_id' | 'seen' | 'deploys' | 'deploys_started' | 'messages_sent' | 'offer' | 'offer_messages' | 'offered_at'>>): OrchestrationStep {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (entries.length) {
      this.db.run(`UPDATE orchestration_steps SET ${entries.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`,
        ...entries.map(([k, v]) => (k === 'deploys' || k === 'deploys_started' ? JSON.stringify(v) : (v as string | number | null))), id);
      // a new `seen` is a new turn end: a no-pull-request wake stored for the last one is not for it (DISP-206)
      if ('seen' in patch) this.db.run('UPDATE orchestration_steps SET no_pr_woken = NULL WHERE id = ?', id);
      this.db.run('UPDATE orchestrations SET updated_at = ? WHERE session_id = (SELECT orchestration_id FROM orchestration_steps WHERE id = ?)', now(), id);
    }
    return this.step(id)!;
  }
  /** The `seen` of a step's batch that its no-pull-request wake went out for (DISP-180). */
  noPrWoken(stepId: number): string | null {
    return (this.db.get<{ v: string | null }>('SELECT no_pr_woken AS v FROM orchestration_steps WHERE id = ?', stepId)?.v as string | null) ?? null;
  }
  setNoPrWoken(stepId: number, seen: string) {
    this.db.run('UPDATE orchestration_steps SET no_pr_woken = ? WHERE id = ?', seen, stepId);
  }
  /** Timers it set one after the other while nothing else happened (DISP-199): kept across a restart. */
  timerStreak(sessionId: number): number {
    return Number(this.db.get<{ n: number }>('SELECT timer_streak AS n FROM orchestrations WHERE session_id = ?', sessionId)?.n ?? 0);
  }
  setTimerStreak(sessionId: number, n: number) {
    this.db.run('UPDATE orchestrations SET timer_streak = ? WHERE session_id = ?', n, sessionId);
  }
  /** A message of the orchestrator for a step's batch that works: it waits for the batch's turn end (DISP-105). */
  queueOrchMessage(stepId: number, sessionId: number, text: string) {
    this.db.run('INSERT INTO orchestration_messages (step_id, session_id, text) VALUES (?, ?, ?)', stepId, sessionId, text);
  }
  /** The messages that wait for a batch (or for any batch), oldest first. */
  queuedOrchMessages(sessionId?: number): { id: number; step_id: number; session_id: number; text: string }[] {
    return this.db.all<{ id: number; step_id: number; session_id: number; text: string }>(
      `SELECT id, step_id, session_id, text FROM orchestration_messages WHERE state = 'queued'${sessionId === undefined ? '' : ' AND session_id = ?'} ORDER BY id`,
      ...(sessionId === undefined ? [] : [sessionId]),
    ).map((r) => ({ id: Number(r.id), step_id: Number(r.step_id), session_id: Number(r.session_id), text: String(r.text) }));
  }
  /** The messages that wait for a batch wait for the session that took over from it. */
  moveOrchMessages(fromSessionId: number, toSessionId: number) {
    this.db.run("UPDATE orchestration_messages SET session_id = ? WHERE session_id = ? AND state = 'queued'", toSessionId, fromSessionId);
  }
  setOrchMessagesState(ids: number[], state: 'queued' | 'delivered' | 'dropped') {
    for (const id of ids) this.db.run('UPDATE orchestration_messages SET state = ? WHERE id = ?', state, id);
  }
  /** A wake-up for the orchestrator, kept until its session can take it. */
  /** `dueAt` (ISO time): a timer, held back until then. */
  addOrchEvent(sessionId: number, text: string, dueAt: string | null = null) {
    this.db.run('INSERT INTO orchestration_events (orchestration_id, text, due_at) VALUES (?, ?, ?)', sessionId, text, dueAt);
  }
  /** The events it can take now: not delivered yet, and due (a timer: from its time on). */
  pendingOrchEvents(sessionId: number, nowIso = now()): { id: number; text: string; due_at: string | null }[] {
    return this.db.all<{ id: number; text: string; due_at: string | null }>('SELECT id, text, due_at FROM orchestration_events WHERE orchestration_id = ? AND delivered_at IS NULL AND (due_at IS NULL OR due_at <= ?) ORDER BY id', sessionId, nowIso)
      .map((r) => ({ id: Number(r.id), text: String(r.text), due_at: r.due_at === null ? null : String(r.due_at) }));
  }
  /** An event's text, changed before it is delivered (a timer that came due late says so). */
  setOrchEventText(id: number, text: string) {
    this.db.run('UPDATE orchestration_events SET text = ? WHERE id = ? AND delivered_at IS NULL', text, id);
  }
  /** Its own timers that have not come due, soonest first. */
  waitingTimers(sessionId: number, nowIso = now()): { id: number; due_at: string }[] {
    return this.db.all<{ id: number; due_at: string }>('SELECT id, due_at FROM orchestration_events WHERE orchestration_id = ? AND delivered_at IS NULL AND due_at > ? ORDER BY due_at', sessionId, nowIso)
      .map((r) => ({ id: Number(r.id), due_at: String(r.due_at) }));
  }
  /** A closed orchestration wakes no more: its timers that did not come due are removed. */
  dropTimers(sessionId: number) {
    this.db.run('DELETE FROM orchestration_events WHERE orchestration_id = ? AND delivered_at IS NULL AND due_at IS NOT NULL', sessionId);
  }
  /** Orchestrations with a timer that has come due and is not delivered. */
  dueOrchestrations(nowIso = now()): number[] {
    return this.db.all<{ id: number }>('SELECT DISTINCT orchestration_id AS id FROM orchestration_events WHERE delivered_at IS NULL AND due_at IS NOT NULL AND due_at <= ?', nowIso).map((r) => Number(r.id));
  }
  /** What an orchestration cost so far: its own session and every session that is or was a batch of its steps. */
  orchestrationCost(sessionId: number): number {
    return Number(this.db.get<{ c: number }>("SELECT coalesce(sum(json_extract(usage, '$.cost_usd')), 0) AS c FROM sessions WHERE id = ? OR orchestrator_id = ?", sessionId, sessionId)?.c ?? 0);
  }
  // ---------- cost and time (DISP-16) ----------
  /** A project's cost and time: all of it, per item, per item type and per tag. `since`: only sessions started from then on. */
  projectCosts(projectId: number, since: string | null = null): ProjectCosts {
    const cte = costCte(`WHERE s.project_id = ?${since ? ' AND s.created_at >= ?' : ''}`);
    const params = since ? [projectId, since] : [projectId];
    const all = <T = Row>(sql: string) => this.db.all<T>(`${cte} ${sql}`, ...params);
    const group = 'count(DISTINCT sh.session_id) AS sessions, count(DISTINCT sh.item_id) AS items';
    return {
      total: toTotals(all(`SELECT ${COST_SUMS}, count(*) AS sessions, (SELECT count(DISTINCT item_id) FROM share) AS items FROM s`)[0]),
      unlinked: toTotals(all(`SELECT ${COST_SUMS}, count(*) AS sessions FROM s WHERE n = 0`)[0]),
      items: all(
        `SELECT i.id, p.key AS project_key, i.number, i.title, i.type, i.labels, coalesce(sum(sh.cost), 0) AS cost_usd, coalesce(sum(sh.ms), 0) AS duration_ms, count(*) AS sessions, 1 AS items
         FROM share sh JOIN items i ON i.id = sh.item_id JOIN projects p ON p.id = i.project_id GROUP BY i.id ORDER BY cost_usd DESC, i.number`,
      ).map((r) => ({ id: Number(r.id), key: itemKey(String(r.project_key), Number(r.number)), title: String(r.title), type: r.type as ItemType, labels: json<string[]>(r.labels, []), ...toTotals(r) })),
      by_type: all(
        `SELECT i.type AS name, coalesce(sum(sh.cost), 0) AS cost_usd, coalesce(sum(sh.ms), 0) AS duration_ms, ${group}
         FROM share sh JOIN items i ON i.id = sh.item_id GROUP BY i.type ORDER BY cost_usd DESC, name`,
      ).map((r) => ({ name: String(r.name), ...toTotals(r) })),
      // an item with no tag counts under the null tag; one with several counts in full under each
      by_tag: all(
        `SELECT j.value AS name, coalesce(sum(sh.cost), 0) AS cost_usd, coalesce(sum(sh.ms), 0) AS duration_ms, ${group}
         FROM share sh JOIN items i ON i.id = sh.item_id, json_each(CASE WHEN json_array_length(i.labels) = 0 THEN '[null]' ELSE i.labels END) j
         GROUP BY lower(j.value) ORDER BY cost_usd DESC, name IS NULL, name`,
      ).map((r) => ({ name: r.name === null ? null : String(r.name), ...toTotals(r) })),
    };
  }
  /** Cost and time per project, and of the sessions with no project. Each project's sum is unsplit. */
  allCosts(since: string | null = null): AllCosts {
    const rows = this.db.all(
      `${costCte(since ? 'WHERE s.created_at >= ?' : '')}
       SELECT p.id, p.key, p.name, p.color, p.icon, ${COST_SUMS}, count(*) AS sessions,
         (SELECT count(DISTINCT sh.item_id) FROM share sh WHERE sh.project_id = s.project_id) AS items
       FROM s LEFT JOIN projects p ON p.id = s.project_id GROUP BY s.project_id ORDER BY cost_usd DESC, p.name`,
      ...(since ? [since] : []),
    );
    const sum = (list: CostTotals[]): CostTotals => list.reduce((a, b) => ({ cost_usd: a.cost_usd + b.cost_usd, duration_ms: a.duration_ms + b.duration_ms, sessions: a.sessions + b.sessions, items: a.items + b.items }), toTotals(undefined));
    const projects = rows.filter((r) => r.id !== null).map((r) => ({ id: Number(r.id), key: String(r.key), name: String(r.name), color: (r.color as string | null) ?? null, icon: (r.icon as string | null) ?? null, ...toTotals(r) }));
    const unlinked = toTotals(rows.find((r) => r.id === null));
    return { total: sum([...projects, unlinked]), projects, unlinked };
  }

  /** `delivered` false puts them back in the queue (the delivery failed). */
  markOrchEventsDelivered(ids: number[], delivered = true) {
    for (const id of ids) this.db.run('UPDATE orchestration_events SET delivered_at = ? WHERE id = ?', delivered ? now() : null, id);
  }
  /** Make a work session a step's batch of this orchestrator. */
  setOrchestrator(childSessionId: number, orchestratorId: number) {
    this.db.run('UPDATE sessions SET orchestrator_id = ? WHERE id = ?', orchestratorId, childSessionId);
  }
  /** The session that took over from `sessionId` when it was moved to another worker. */
  movedTo(sessionId: number): Session | undefined {
    const r = this.db.get(`${SESSION_SELECT} WHERE s.moved_from = ? ORDER BY s.id DESC LIMIT 1`, sessionId);
    return r && this.toSession(r);
  }

  // ---------- events ----------
  addEvent(sessionId: number, body: SessionEventBody): SessionEvent {
    return this.db.tx(() => {
      const seq = Number(this.db.get<{ n: number }>('SELECT coalesce(max(seq), 0) + 1 AS n FROM session_events WHERE session_id = ?', sessionId)!.n);
      const { lastId } = this.db.run('INSERT INTO session_events (session_id, seq, body) VALUES (?, ?, ?)', sessionId, seq, JSON.stringify(body));
      // the owner's and Claude's messages are what Activity's search looks in (DISP-244)
      if ((body.kind === 'user' || body.kind === 'assistant') && body.text) this.db.run('INSERT INTO session_event_text (rowid, text, session_id) VALUES (?, ?, ?)', lastId, body.text, sessionId);
      return { id: lastId, session_id: sessionId, seq, body, created_at: now() };
    });
  }
  events(sessionId: number, afterSeq = 0): SessionEvent[] {
    return this.db
      .all('SELECT * FROM session_events WHERE session_id = ? AND seq > ? ORDER BY seq', sessionId, afterSeq)
      .map((r) => ({ id: Number(r.id), session_id: Number(r.session_id), seq: Number(r.seq), body: json(r.body, { kind: 'system', text: '' }), created_at: String(r.created_at) }));
  }

  /** Only the proposal cards and their outcomes: what a planner's open proposals are read from (DISP-191). */
  proposalEvents(sessionId: number): SessionEvent[] {
    return this.db
      .all("SELECT * FROM session_events WHERE session_id = ? AND json_extract(body, '$.kind') IN ('proposal', 'proposal_done') ORDER BY seq", sessionId)
      .map((r) => ({ id: Number(r.id), session_id: Number(r.session_id), seq: Number(r.seq), body: json(r.body, { kind: 'system', text: '' }), created_at: String(r.created_at) }));
  }

  /**
   * The last `limit` events between seq `after` and `before` (default: all of them up to the newest), and
   * whether there are earlier ones in that range (DISP-162, DISP-220).
   */
  eventsPage(sessionId: number, limit: number, before = Number.MAX_SAFE_INTEGER, after = 0): { events: SessionEvent[]; earlier: boolean } {
    const rows = this.db
      .all('SELECT * FROM session_events WHERE session_id = ? AND seq > ? AND seq < ? ORDER BY seq DESC LIMIT ?', sessionId, after, before, limit + 1)
      .map((r) => ({ id: Number(r.id), session_id: Number(r.session_id), seq: Number(r.seq), body: json(r.body, { kind: 'system', text: '' }), created_at: String(r.created_at) }) as SessionEvent);
    return { events: rows.slice(0, limit).reverse(), earlier: rows.length > limit };
  }

  /** The owner's message with this client id in the session, if it was stored (DISP-83). */
  hasUserMessage(sessionId: number, clientId: string): boolean {
    return !!this.db.get("SELECT 1 FROM session_events WHERE session_id = ? AND json_extract(body, '$.kind') = 'user' AND json_extract(body, '$.client_id') = ?", sessionId, clientId);
  }

  /** Claude's messages (replies, proposal cards) in a chat after the point the owner has read to. */
  unread(sessionId: number): { unread: number; last_seq: number } {
    const r = this.db.get<{ unread: number; last_seq: number }>(
      `SELECT count(CASE WHEN e.seq > s.read_seq AND json_extract(e.body, '$.kind') IN ('assistant', 'proposal') THEN 1 END) AS unread,
        coalesce(max(e.seq), 0) AS last_seq
        FROM sessions s LEFT JOIN session_events e ON e.session_id = s.id WHERE s.id = ?`,
      sessionId,
    );
    return { unread: Number(r?.unread ?? 0), last_seq: Number(r?.last_seq ?? 0) };
  }
  /** Mark a chat read up to `seq` (never backwards). */
  markRead(sessionId: number, seq: number) {
    this.db.run('UPDATE sessions SET read_seq = max(read_seq, ?) WHERE id = ?', seq, sessionId);
  }

  // ---------- pending inputs ----------
  private toInput(r: Row): PendingInput & { local_id: string } {
    return {
      id: Number(r.id),
      session_id: Number(r.session_id),
      local_id: String(r.local_id),
      payload: json<PendingInputPayload>(r.payload, { kind: 'question', questions: [] }),
      answer: json<InputAnswer | null>(r.answer, null),
      answered_at: (r.answered_at as string | null) ?? null,
      expired: bool(r.expired),
      created_at: String(r.created_at),
      delegated_to: numOrNull(r.delegated_to),
      answered_by: (r.answered_by as PendingInput['answered_by']) ?? null,
    };
  }
  /** Give a question to an orchestration (the owner is not told meanwhile), or back to the owner (null). */
  /** `stepId`: the step whose batch asked, kept when the question is handed on (null). */
  setInputDelegated(id: number, orchestrationId: number | null, stepId?: number) {
    this.db.run('UPDATE pending_inputs SET delegated_to = ?, step_id = COALESCE(?, step_id) WHERE id = ?', orchestrationId, stepId ?? null, id);
    return this.input(id)!;
  }
  /** How many questions of a step's batches the orchestrator answered (an overruled answer counts too). */
  orchestratorAnswers(stepId: number): number {
    const own = Number(this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM pending_inputs WHERE step_id = ? AND answered_by IN ('orchestrator', 'overruled')", stepId)?.n ?? 0);
    return own + this.carried(stepId).answers;
  }
  /** What a step got from the step it was split from (DISP-243): that step's retries and answered questions. */
  carried(stepId: number): { retries: number; answers: number } {
    const r = this.db.get<{ r: number; a: number }>('SELECT carried_retries AS r, carried_answers AS a FROM orchestration_steps WHERE id = ?', stepId);
    return { retries: Number(r?.r ?? 0), answers: Number(r?.a ?? 0) };
  }
  setCarried(stepId: number, c: { retries: number; answers: number }) {
    this.db.run('UPDATE orchestration_steps SET carried_retries = ?, carried_answers = ? WHERE id = ?', c.retries, c.answers, stepId);
  }
  /** Marks an approved cross-project request used. False: it was used before (DISP-179). */
  useInput(id: number): boolean {
    return this.db.run('UPDATE pending_inputs SET used_at = ? WHERE id = ? AND used_at IS NULL', now(), id).changes === 1;
  }
  setInputAnsweredBy(id: number, by: NonNullable<PendingInput['answered_by']>) {
    this.db.run('UPDATE pending_inputs SET answered_by = ? WHERE id = ?', by, id);
    return this.input(id)!;
  }
  /** Open questions an orchestration has (all orchestrations: no id), oldest first. */
  delegatedInputs(orchestrationId?: number) {
    return this.db.all(`SELECT * FROM pending_inputs WHERE delegated_to IS NOT NULL AND answered_at IS NULL AND expired = 0${orchestrationId ? ' AND delegated_to = ?' : ''} ORDER BY id`, ...(orchestrationId ? [orchestrationId] : []))
      .map((r) => this.toInput(r));
  }
  createInput(sessionId: number, localId: string, payload: PendingInputPayload) {
    const { lastId } = this.db.run('INSERT INTO pending_inputs (session_id, local_id, payload) VALUES (?, ?, ?)', sessionId, localId, JSON.stringify(payload));
    return this.input(lastId)!;
  }
  input(id: number) {
    const r = this.db.get('SELECT * FROM pending_inputs WHERE id = ?', id);
    return r && this.toInput(r);
  }
  inputs(sessionId: number) {
    return this.db.all('SELECT * FROM pending_inputs WHERE session_id = ? ORDER BY id', sessionId).map((r) => this.toInput(r));
  }
  openInputs() {
    return this.db.all('SELECT * FROM pending_inputs WHERE answered_at IS NULL AND expired = 0 ORDER BY id DESC').map((r) => this.toInput(r));
  }
  answerInput(id: number, answer: InputAnswer) {
    // answered: whoever had it (an orchestrator) has it no longer
    this.db.run('UPDATE pending_inputs SET answer = ?, answered_at = ?, delegated_to = NULL WHERE id = ?', JSON.stringify(answer), now(), id);
    return this.input(id)!;
  }
  expireInputs(sessionId: number) {
    const open = this.db.all('SELECT * FROM pending_inputs WHERE session_id = ? AND answered_at IS NULL AND expired = 0', sessionId).map((r) => this.toInput(r));
    this.db.run('UPDATE pending_inputs SET expired = 1 WHERE session_id = ? AND answered_at IS NULL', sessionId);
    return open.map((i) => ({ ...i, expired: true }));
  }

  // ---------- pull requests ----------
  prs(filter: { session_id?: number; repo_id?: number; open_only?: boolean } = {}): PullRequest[] {
    const where: string[] = [];
    const params: number[] = [];
    if (filter.session_id) { where.push('pr.session_id = ?'); params.push(filter.session_id); }
    if (filter.repo_id) { where.push('pr.repo_id = ?'); params.push(filter.repo_id); }
    if (filter.open_only) where.push("pr.state = 'open'");
    return this.db.all(`${PR_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY pr.id DESC`, ...params).map(toPr);
  }
  pr(id: number): PullRequest | undefined {
    const r = this.db.get(`${PR_SELECT} WHERE pr.id = ?`, id);
    return r && toPr(r);
  }
  prByNumber(repoId: number, number: number): PullRequest | undefined {
    const r = this.db.get(`${PR_SELECT} WHERE pr.repo_id = ? AND pr.number = ?`, repoId, number);
    return r && toPr(r);
  }
  /** One row per PR of a repo. Only a row with no session takes `session_id`: a row that has one keeps it. */
  /** `fork_sha`: given only while known (an open local review); a row keeps its last one. */
  upsertPr(p: { session_id: number | null; repo_id: number; number: number; url: string; title: string; state: PullRequest['state']; mergeable: boolean | null; mergeable_state: string | null; head_ref: string; head_sha: string | null; fork_sha?: string | null; merge_sha?: string | null }): PullRequest {
    this.db.run(
      `INSERT INTO pull_requests (session_id, repo_id, number, url, title, state, mergeable, mergeable_state, head_ref, head_sha, fork_sha, merge_sha, last_synced)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo_id, number) DO UPDATE SET url = excluded.url, title = excluded.title, state = excluded.state,
         mergeable = excluded.mergeable, mergeable_state = excluded.mergeable_state, head_ref = excluded.head_ref,
         head_sha = excluded.head_sha, last_synced = excluded.last_synced,
         fork_sha = COALESCE(excluded.fork_sha, pull_requests.fork_sha),
         merge_sha = COALESCE(excluded.merge_sha, pull_requests.merge_sha),
         session_id = COALESCE(pull_requests.session_id, excluded.session_id)`,
      p.session_id, p.repo_id, p.number, p.url, p.title, p.state, p.mergeable === null ? null : p.mergeable ? 1 : 0, p.mergeable_state, p.head_ref, p.head_sha, p.fork_sha ?? null, p.merge_sha ?? null, now(),
    );
    return toPr(this.db.get(`${PR_SELECT} WHERE pr.repo_id = ? AND pr.number = ?`, p.repo_id, p.number)!);
  }

  /** What the project's PR sync learned about a PR; only the keys given are written. */
  setPrMeta(id: number, meta: Partial<Pick<PullRequest, 'author' | 'base_ref' | 'draft' | 'changed_files' | 'ci_state' | 'gh_updated_at'>>) {
    const keys = (['author', 'base_ref', 'draft', 'changed_files', 'ci_state', 'gh_updated_at'] as const).filter((k) => meta[k] !== undefined);
    if (!keys.length) return;
    this.db.run(`UPDATE pull_requests SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`,
      ...keys.map((k) => (k === 'draft' ? (meta.draft ? 1 : 0) : meta[k] ?? null)), id);
  }

  /** A new approval of the PR at `sha`; how its review goes on GitHub comes with setPrReview. */
  setPrApproval(id: number, a: { by: string; sha: string | null }) {
    this.db.run('UPDATE pull_requests SET approved_at = ?, approved_by = ?, approved_sha = ?, review_state = NULL, review_note = NULL WHERE id = ?', now(), a.by, a.sha, id);
  }

  setPrReview(id: number, review: NonNullable<PrApproval['review']>, note: string | null) {
    this.db.run('UPDATE pull_requests SET review_state = ?, review_note = ? WHERE id = ?', review, note, id);
  }

  /** Remember why auto-merge stopped on this PR (at its current head commit). */
  setPrBehindAtMerge(id: number, behind: number | null) {
    this.db.run('UPDATE pull_requests SET behind_at_merge = ? WHERE id = ?', behind, id);
  }

  addMergeEvent(sessionId: number, kind: MergeEvent['kind'], prId: number | null = null, detail: string | null = null) {
    this.db.run('INSERT INTO merge_events (session_id, pr_id, kind, detail) VALUES (?, ?, ?, ?)', sessionId, prId, kind, detail);
  }

  /** How a PR was merged, e.g. "by Dispatch (auto-merge)" (DISP-334); null: not known (merged before that was kept). */
  mergedHow(prId: number): string | null {
    return (this.db.get("SELECT detail FROM merge_events WHERE pr_id = ? AND kind = 'merged' ORDER BY id DESC LIMIT 1", prId)?.detail as string | null | undefined) ?? null;
  }

  /** What a batch asked before its merge: updates, and the owner's hands. */
  mergeEvents(sessionId: number): MergeEvent[] {
    return this.db.all("SELECT * FROM merge_events WHERE session_id = ? AND kind != 'merged' ORDER BY id", sessionId).map((r) => ({
      id: Number(r.id), session_id: Number(r.session_id), pr_id: numOrNull(r.pr_id), kind: r.kind as MergeEvent['kind'],
      detail: (r.detail as string | null) ?? null, created_at: String(r.created_at),
    }));
  }

  addCheckRun(r: { repo_id: number; command: string; ok: boolean; duration_ms: number; units: number }) {
    this.db.run('INSERT INTO check_runs (repo_id, command, ok, duration_ms, units) VALUES (?, ?, ?, ?, ?)', r.repo_id, r.command, r.ok ? 1 : 0, Math.round(r.duration_ms), r.units);
  }

  /** Earlier passing runs of a repo's check command, newest first. */
  checkHistory(repoId: number, command: string, limit = 20): { duration_ms: number; units: number }[] {
    return this.db.all('SELECT duration_ms, units FROM check_runs WHERE repo_id = ? AND command = ? AND ok = 1 ORDER BY id DESC LIMIT ?', repoId, command, limit)
      .map((r) => ({ duration_ms: Number(r.duration_ms), units: Number(r.units) }));
  }

  setPrBlocked(id: number, why: string | null) {
    this.db.run('UPDATE pull_requests SET blocked = ?, blocked_sha = head_sha WHERE id = ?', why, id);
  }

  // ---------- push ----------
  /** Every device that gets notifications, or only `user`'s. */
  pushSubscriptions(user?: string): PushSubscription[] {
    return user === undefined
      ? this.db.all<PushSubscription>('SELECT endpoint, p256dh, auth, user FROM push_subscriptions')
      : this.db.all<PushSubscription>('SELECT endpoint, p256dh, auth, user FROM push_subscriptions WHERE user = ?', user);
  }
  /** A device subscribes for `user`; subscribing again on the same device (another person signed in there) moves it to them. */
  addPushSubscription(endpoint: string, p256dh: string, auth: string, user: string) {
    this.db.run(
      'INSERT INTO push_subscriptions (endpoint, p256dh, auth, user) VALUES (?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, user = excluded.user',
      endpoint, p256dh, auth, user,
    );
  }
  /** Removes the subscription; with `user`, only if it is theirs. Returns whether a row went. */
  removePushSubscription(endpoint: string, user?: string): boolean {
    const r = user === undefined
      ? this.db.run('DELETE FROM push_subscriptions WHERE endpoint = ?', endpoint)
      : this.db.run('DELETE FROM push_subscriptions WHERE endpoint = ? AND user = ?', endpoint, user);
    return r.changes > 0;
  }
}
