// Tools for the assistant chat: manage projects, repos, items and sources across the whole app.
// Creating and changing things happens at once; starting agent sessions goes through a proposal card.
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { detectScales, type MdSection } from '../shared/markdownSections.ts';
import { DEFAULT_EFFORT_SCALE, DEFAULT_IMPORTANCE_SCALE, ITEM_STATUSES, OPEN_ITEM_STATUSES, PROMPT_RUN_KIND, scheduleInput, schedulePatch, SOURCE_KINDS, tagList, type Project, type Repo, type Schedule, type Session } from '../shared/types.ts';
import type { Bus } from './bus.ts';
import type { GitHub } from './github.ts';
import type { Sessions } from './sessions.ts';
import type { Users } from './users.ts';
import type { Notifier } from './notify.ts';
import type { Store } from './store.ts';
import type { WorkerHub } from './workerHub.ts';
import { addGithubRepo, addLocalRepo, editRepo, inspectGithubRepo, looksLikePath, mergeNote, parseRepo, repoEdit } from './repos.ts';
import { addSchedule, changeSchedule, removeSchedule, scheduleView } from './scheduler.ts';
import { assertWritable, setDisabled } from './projectLock.ts';

export { parseRepo };

const repoName = (r: Repo) => r.local_path ? `local: ${r.local_path}` : `${r.github_owner}/${r.github_name}`;

/** A free project key from a name: "Deck builder" → "DB", "Decks" → "DECKS"; adds digits if taken. */
export function suggestKey(name: string, taken: (k: string) => boolean): string {
  const words = name.toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  let base = words.length > 1 ? words.map((w) => w[0]).join('') : (words[0] ?? 'P').slice(0, 5);
  if (!/^[A-Z]/.test(base)) base = `P${base}`;
  base = base.slice(0, 8).padEnd(2, 'X');
  if (!taken(base)) return base;
  for (let i = 2; ; i++) if (!taken(`${base}${i}`)) return `${base}${i}`;
}

/** The assistant's tools that create or change projects and their repos. */
const PROJECT_TOOLS = ['create_project', 'update_project', 'set_project_state', 'add_repo', 'edit_repo', 'remove_repo'];

/** How much of a transcript read_session gives back, in characters. */
const TRANSCRIPT_MAX = 60_000;

export class AssistantTools {
  private store: Store;
  private bus: Bus;
  private github: GitHub;
  private sessions: Sessions;
  private hub: WorkerHub;
  /** only the install owner's assistant chats create and change projects (DISP-63) */
  private users: Pick<Users, 'installOwner'>;
  /** A project's own instructions (its CLAUDE.md, AGENTS.md); set by the app. */
  rules: (p: Project) => Promise<string> = async () => '';
  /** The notice log (DISP-267); set by the app. */
  notices: Notifier['notices'] = () => [];
  /** "session:project" pairs whose instructions the assistant has been shown. */
  private rulesShown = new Set<string>();

  constructor(store: Store, bus: Bus, github: GitHub, sessions: Sessions, hub: WorkerHub, users: Pick<Users, 'installOwner'>) {
    this.users = users;
    this.hub = hub;
    this.store = store;
    this.bus = bus;
    this.github = github;
    this.sessions = sessions;
  }

  private project(key: unknown): Project {
    const p = this.store.projectByKey(String(key ?? ''));
    if (!p) throw new Error(`No project with key ${String(key)}. Use list_projects to see keys.`);
    return p;
  }

  /** A project the tool changes: refused while it is disabled (DISP-59). */
  private writable(key: unknown): Project {
    const p = this.project(key);
    assertWritable(this.store, p);
    return p;
  }

  /** Importance as 1–4 or one of the project's labels. */
  private importance(p: Project, v: unknown): number {
    if (v === undefined || v === null || v === '') return 2;
    const n = Number(v);
    if (Number.isInteger(n) && n >= 1 && n <= 4) return n;
    const i = p.importance_scale.findIndex((l) => l.toLowerCase() === String(v).toLowerCase());
    if (i < 0) throw new Error(`Importance "${String(v)}" is not one of ${p.importance_scale.join(', ')} (or 1–4)`);
    return i + 1;
  }

  /** Effort as one of the project's labels, or an index into the scale. */
  private effort(p: Project, v: unknown): number | null {
    if (v === undefined || v === null || v === '') return null;
    const i = p.effort_scale.findIndex((l) => l.toLowerCase() === String(v).toLowerCase());
    if (i >= 0) return i;
    const n = Number(v);
    if (Number.isInteger(n) && n >= 0 && n < p.effort_scale.length) return n;
    throw new Error(`Effort "${String(v)}" is not one of ${p.effort_scale.join(', ')}`);
  }

  private item(key: unknown) {
    const [pk, n] = String(key ?? '').toUpperCase().split(/-(?=\d+$)/);
    const it = this.store.itemByNumber(this.project(pk).id, Number(n));
    if (!it) throw new Error(`No item ${String(key)}`);
    return it;
  }

  /**
   * The first time a chat files items in a project with its own instructions, refuse once and hand
   * them over: their rules on item type, ids and fields win over Dispatch's defaults.
   */
  private async showRulesFirst(s: Session, project: Project) {
    const seen = `${s.id}:${project.id}`;
    if (this.rulesShown.has(seen)) return;
    const rules = await this.rules(project);
    this.rulesShown.add(seen);
    if (!rules) return;
    throw new Error([
      `Nothing created yet. ${project.key} has its own instructions for agents (below). Apply what they say about items (type, required ids or fields, naming, conventions): they win over Dispatch's defaults, such as "bug" for defects. Then call create_items again.`,
      '',
      rules,
    ].join('\n'));
  }

  /**
   * The repo as GitHub sees it, asked as the chat's starter (DISP-63): their own token, or the env
   * accounts for the install owner and a chat with no user. Someone not connected gets told why.
   */
  inspectRepo(s: Session, input: string, project: Project | null = null) {
    return inspectGithubRepo(this.github, this.sessions.identity?.(s.started_by, project) ?? null, project, input);
  }

  /** A project's repo by owner/name, GitHub URL, name, or local path. */
  private repo(project: Project, input: string): Repo {
    const low = (x: string) => x.trim().replace(/\/+$/, '').toLowerCase();
    const gh = /^[\w.-]+\/[\w.-]+$|github\.com/.test(input.trim()) && !looksLikePath(input) ? parseRepo(input) : null;
    const repo = this.store.repos(project.id).find((r) => gh
      ? low(r.github_owner) === low(gh.owner) && low(r.github_name) === low(gh.name)
      : low(r.github_name) === low(input) || (!!r.local_path && low(r.local_path) === low(input)));
    if (!repo) throw new Error(`${input} is not a repo of ${project.key}. Its repos: ${this.store.repos(project.id).map(repoName).join(', ') || 'none'}`);
    return repo;
  }

  /** A schedule by its id (list_schedules shows them). */
  private schedule(id: unknown): Schedule {
    const sc = this.store.schedule(Number(id));
    if (!sc) throw new Error(`No schedule ${String(id)}. Use list_schedules to see ids.`);
    return sc;
  }

  /** A run's repos by name ("owner/name", any project) as the ids a schedule keeps (DISP-296). */
  private withRepoIds(p: Record<string, unknown>) {
    // a prompt run's goal is `prompt` in the tool, prompt_md in the schedule (DISP-307)
    const { repos, prompt, ...rest } = p;
    if (prompt !== undefined) rest.prompt_md = prompt;
    if (!Array.isArray(repos)) return rest;
    const all = this.store.projects().flatMap((pr) => this.store.repos(pr.id));
    return {
      ...rest,
      repo_ids: repos.length ? repos.map((n) => {
        const r = all.find((x) => repoName(x).toLowerCase() === String(n).toLowerCase());
        if (!r) throw new Error(`No GitHub repo ${String(n)}: give "owner/name" (list_projects shows them).`);
        return r.id;
      }) : null,
    };
  }

  private scheduleSummary(sc: Schedule) {
    const v = scheduleView(this.store, sc);
    const key = this.store.project(sc.project_id)!.key;
    return {
      id: v.id, project: key, name: v.name, at_time: v.at_time, time_zone: v.time_zone, days: v.days, scope_md: v.scope_md, max_batches: v.max_batches,
      options: v.options, run_kind: v.run_kind ?? undefined,
      ...(v.run_kind === PROMPT_RUN_KIND ? { prompt: v.prompt_md ?? '', project_keys: v.project_keys, finish: v.finish } : {}),
      repos: v.repo_ids?.map((id) => this.store.repo(id)).filter((r) => !!r).map((r) => repoName(r!)), enabled: v.enabled, paused_by_disable: v.paused_by_disable || undefined, owner: v.owner, next_run: v.next_run,
      last_run: v.last_session ? { session: v.last_session.id, status: v.last_session.status, link: `/s/${v.last_session.id}` } : null, last_error: v.last_error ?? undefined,
      link: `/p/${key}`,
    };
  }

  private projectSummary(p: Project) {
    const open = this.store.items(p.id, { status: OPEN_ITEM_STATUSES });
    return {
      key: p.key, name: p.name, description: p.description, link: `/p/${p.key}`,
      repos: this.store.repos(p.id).map((r) => `${repoName(r)} (${r.default_branch})`),
      importance_scale: p.importance_scale, effort_scale: p.effort_scale, plan_first_default: p.default_force_plan,
      open_backlog: open.filter((i) => i.type === 'backlog').length, open_bugs: open.filter((i) => i.type === 'bug').length,
    };
  }

  async call(s: Session, method: string, p: Record<string, unknown>): Promise<unknown> {
    // projects are the install owner's to change (as over HTTP); a chat no user started acts for the install, like the legacy token
    const owner = this.users.installOwner;
    if (PROJECT_TOOLS.includes(method) && s.started_by !== null && s.started_by !== owner) {
      throw new Error(`Only the install owner (${owner}) can create or change projects. Tell the user to ask them.`);
    }
    switch (method) {
      case 'inspect_github_repo':
        return this.inspectRepo(s, String(p.repo ?? ''), p.project_key ? this.project(p.project_key) : null);

      case 'list_projects':
        return this.store.projects().map((x) => ({ ...this.projectSummary(x), ...this.store.facets(x.id) }));

      case 'create_project': {
        const input = z.object({
          name: z.string().min(1),
          key: z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/).optional(),
          description: z.string().default(''),
          importance_scale: z.array(z.string().min(1)).length(4).default(DEFAULT_IMPORTANCE_SCALE),
          effort_scale: z.array(z.string().min(1)).min(2).max(10).default(DEFAULT_EFFORT_SCALE),
          default_force_plan: z.boolean().default(false),
          repos: z.array(z.string()).default([]),
        }).parse(p);
        const key = input.key ?? suggestKey(input.name, (k) => !!this.store.projectByKey(k));
        if (this.store.projectByKey(key)) throw new Error(`Key ${key} is taken; pick another.`);
        const project = this.store.createProject({ ...input, key });
        this.bus.emit({ t: 'project', key: project.key });
        const added = [];
        for (const r of input.repos) added.push(await this.addRepo(s, project, r, undefined, null));
        return { ...this.projectSummary(project), added_repos: added };
      }

      case 'update_project': {
        const project = this.writable(p.key);
        const patch = z.object({
          name: z.string().min(1).optional(),
          description: z.string().optional(),
          importance_scale: z.array(z.string().min(1)).length(4).optional(),
          effort_scale: z.array(z.string().min(1)).min(2).max(10).optional(),
          default_force_plan: z.boolean().optional(),
        }).parse(p);
        const updated = this.store.updateProject(project.id, patch);
        this.bus.emit({ t: 'project', key: updated.key });
        return this.projectSummary(updated);
      }

      // lock or unlock (DISP-77): the same switch as Settings, so it works while the project is disabled
      case 'set_project_state': {
        const project = this.project(p.key);
        const { disabled } = z.object({ disabled: z.boolean() }).parse(p);
        const by = s.started_by ? `${s.started_by} (Assistant)` : 'Assistant';
        const updated = project.disabled === disabled ? project : setDisabled({ store: this.store, bus: this.bus, sessions: this.sessions }, project, disabled ? by : null);
        return { key: updated.key, disabled: updated.disabled, disabled_by: updated.disabled_by, disabled_at: updated.disabled_at, link: `/p/${updated.key}` };
      }

      case 'add_repo':
        return this.addRepo(s, this.writable(p.project_key), String(p.repo ?? ''), p.default_branch ? String(p.default_branch) : undefined, p.check_command ? String(p.check_command) : null);

      case 'edit_repo': {
        const project = this.writable(p.project_key);
        const repo = this.repo(project, String(p.repo ?? ''));
        const { project_key: _k, repo: _r, ...rest } = p;
        const patch = repoEdit.parse(rest);
        if (!Object.keys(patch).length) throw new Error('Nothing to change: give the settings to change.');
        const updated = await editRepo(this.store, this.github.hosted, repo, patch);
        this.bus.emit({ t: 'project', key: project.key });
        const { id: _i, project_id: _p, placements: _pl, ...settings } = updated as Repo & { placements?: unknown };
        return { repo: repoName(updated), ...settings, link: `/p/${project.key}` };
      }

      case 'remove_repo': {
        const project = this.writable(p.project_key);
        const repo = this.repo(project, String(p.repo ?? ''));
        this.store.deleteRepo(repo.id);
        // as the Settings route does: the data stays on disk, renamed out of the next repo's way (DISP-238)
        if (repo.kind === 'hosted') await this.github.hosted?.retire(repo);
        this.bus.emit({ t: 'project', key: project.key });
        return `Removed ${repoName(repo)} from ${project.key}`;
      }

      // DISP-288: as the Schedules section of Settings; a schedule runs as whoever made it (DISP-63)
      case 'list_schedules': {
        const project = this.project(p.project_key);
        return this.store.schedules(project.id).map((sc) => this.scheduleSummary(sc));
      }

      case 'create_schedule': {
        const project = this.writable(p.project_key);
        const { project_key: _k, ...rest } = p;
        const made = addSchedule(this.store, project, scheduleInput.parse(this.withRepoIds(rest)), this.chatUser(s));
        this.bus.emit({ t: 'project', key: project.key });
        return this.scheduleSummary(made);
      }

      case 'update_schedule': {
        const sc = this.schedule(p.id);
        const project = this.writable(this.store.project(sc.project_id)!.key);
        const { id: _i, ...rest } = p;
        // options given in part keep the schedule's others
        const patch = schedulePatch.parse({ ...this.withRepoIds(rest), ...(rest.options ? { options: { ...sc.options, ...(rest.options as object) } } : {}) });
        if (!Object.values(patch).some((v) => v !== undefined)) throw new Error('Nothing to change: give the fields to change.');
        const updated = changeSchedule(this.store, sc, patch, this.chatUser(s), this.chatUser(s) === this.users.installOwner);
        this.bus.emit({ t: 'project', key: project.key });
        return this.scheduleSummary(updated);
      }

      case 'delete_schedule': {
        const sc = this.schedule(p.id);
        const project = this.writable(this.store.project(sc.project_id)!.key);
        removeSchedule(this.store, sc, this.chatUser(s), this.chatUser(s) === this.users.installOwner);
        this.bus.emit({ t: 'project', key: project.key });
        return `Deleted schedule ${sc.id} (${sc.name}) of ${project.key}`;
      }

      case 'list_items': {
        const project = this.project(p.project_key);
        const status = Array.isArray(p.status) ? (p.status as string[]) : OPEN_ITEM_STATUSES;
        return this.store.items(project.id, { status, type: p.type ? String(p.type) : undefined }).map((i) => ({
          key: i.key, type: i.type, title: i.title, status: i.status,
          importance: project.importance_scale[i.importance - 1], effort: i.effort === null ? null : project.effort_scale[i.effort],
          tags: i.labels, modules: i.modules,
        }));
      }

      case 'create_items': {
        const project = this.writable(p.project_key);
        const items = z.array(z.object({
          type: z.enum(['backlog', 'bug']).default('backlog'),
          title: z.string().min(1).max(200),
          body_md: z.string().default(''),
          importance: z.union([z.number(), z.string()]).optional(),
          effort: z.union([z.number(), z.string()]).nullable().optional(),
          tags: tagList.default([]),
          modules: tagList.default([]),
        })).min(1).parse(p.items);
        const sourceId = p.source_id ? Number(p.source_id) : null;
        if (sourceId && this.store.source(sourceId)?.project_id !== project.id) throw new Error(`Source ${sourceId} is not in ${project.key}`);
        await this.showRulesFirst(s, project);
        // check every item before creating any, so a retry after a bad one files no duplicates (DISP-147)
        const rows = items.map((it, i) => {
          try {
            return {
              type: it.type, title: it.title, body_md: it.body_md, status: it.type === 'bug' ? 'triage' as const : 'backlog' as const,
              importance: this.importance(project, it.importance), effort: this.effort(project, it.effort), source_id: sourceId,
              labels: it.tags, modules: it.modules,
            };
          } catch (e) {
            throw new Error(`Item ${i + 1} ("${it.title}"): ${(e as Error).message}. No items were created.`);
          }
        });
        const created = this.store.db.tx(() => rows.map((r) => this.store.createItem(project.id, r)));
        for (const item of created) this.bus.emit({ t: 'item', item });
        return created.map((item) => ({ key: item.key, title: item.title, link: `/items/${item.id}` }));
      }

      case 'update_item': {
        const it = this.item(p.key);
        const project = this.store.project(it.project_id)!;
        assertWritable(this.store, project);
        const patch: Parameters<Store['updateItem']>[1] = {};
        if (p.title) patch.title = String(p.title);
        if (p.body_md !== undefined) patch.body_md = String(p.body_md);
        if (p.status) {
          if (!(ITEM_STATUSES as readonly string[]).includes(String(p.status))) throw new Error(`Status must be one of ${ITEM_STATUSES.join(', ')}`);
          patch.status = p.status as never;
        }
        if (p.importance !== undefined) patch.importance = this.importance(project, p.importance);
        if (p.effort !== undefined) patch.effort = this.effort(project, p.effort);
        if (p.tags !== undefined) patch.labels = tagList.parse(p.tags);
        if (p.modules !== undefined) patch.modules = tagList.parse(p.modules);
        const updated = this.store.updateItem(it.id, patch);
        this.bus.emit({ t: 'item', item: updated });
        return { key: updated.key, status: updated.status };
      }

      case 'create_source': {
        const project = this.writable(p.project_key);
        const input = z.object({
          kind: z.enum(SOURCE_KINDS).default('retro'),
          title: z.string().min(1),
          body_md: z.string().default(''),
          reporter: z.string().nullable().default(null),
          version_tag: z.string().nullable().default(null),
          skill_name: z.string().nullable().default(null),
        }).parse(p);
        const source = this.store.createSource(project.id, input);
        return { id: source.id, title: source.title, link: `/sources/${source.id}` };
      }

      case 'import_sections': {
        const project = this.writable(p.project_key);
        const sections = p.sections as MdSection[];
        if (!Array.isArray(sections) || !sections.length) throw new Error('No sections to import');
        const src = p.source as { title: string; body_md: string; reporter?: string | null; version_tag?: string | null; dir?: string };
        // the folder of the imported file; the only place a source gets one (DISP-131). It is a folder
        // on the worker this session runs on, and is read there only (DISP-174)
        const baseDir = src.dir && isAbsolute(src.dir) ? src.dir : null;
        // several imports from one file (e.g. one per group) share one source
        const source = this.store.sources(project.id).find((x) => x.title === src.title && x.body_md === src.body_md) ??
          this.store.createSource(project.id, {
            kind: 'manual', title: src.title, body_md: src.body_md, reporter: src.reporter ?? null, version_tag: src.version_tag ?? null, skill_name: null, base_dir: baseDir, base_dir_worker_id: s.worker_id,
          });
        const type = p.type === 'bug' ? 'bug' : 'backlog';
        const status = (ITEM_STATUSES as readonly string[]).includes(String(p.status)) ? (p.status as never) : type === 'bug' ? 'triage' : 'backlog';
        let undetected = 0;
        const perImportance: Record<string, number> = {};
        const created = sections.map((sec) => {
          const { importance, effort } = detectScales(sec, project.importance_scale, project.effort_scale);
          if (importance === null) undetected++;
          const imp = importance ?? 2;
          perImportance[project.importance_scale[imp - 1]] = (perImportance[project.importance_scale[imp - 1]] ?? 0) + 1;
          const item = this.store.createItem(project.id, {
            type, title: sec.title.slice(0, 200), body_md: sec.body, status, importance: imp, effort, source_id: source.id, labels: [],
          });
          this.bus.emit({ t: 'item', item });
          return item.key;
        });
        return {
          created: created.length, first: created[0], last: created.at(-1), by_importance: perImportance,
          importance_not_found_defaulted_to: undetected ? `${project.importance_scale[1]} (${undetected} items)` : undefined,
          source: { id: source.id, link: `/sources/${source.id}` },
        };
      }

      case 'list_sessions': {
        const live = this.store.sessions({ statuses: ['queued', 'running', 'waiting_input', 'idle'] });
        return {
          live: live.map((x) => ({ id: x.id, project: x.project_key, kind: x.kind, title: x.title, status: x.status, waiting: x.waiting_reason, link: `/s/${x.id}` })),
          open_questions: this.store.openInputs().filter((i) => i.session_id !== s.id).length,
        };
      }

      case 'read_session':
        return this.readSession(s, p);

      case 'list_notices': {
        const id = Number(p.session_id);
        const target = Number.isInteger(id) && id > 0 ? this.store.session(id) : undefined;
        if (p.session_id !== undefined && !target) throw new Error(`No session #${String(p.session_id)}`);
        return { notices: this.noticesOf(s, target) };
      }

      case 'propose_session': {
        if (p.type === 'orchestration') {
          // a card the owner starts: an orchestrator that plans the goal over these projects
          const goal = String(p.goal ?? '').trim();
          if (!goal) throw new Error('Give the goal.');
          const keys = Array.isArray(p.project_keys) ? (p.project_keys as unknown[]) : [];
          if (!keys.length) throw new Error('Give project_keys: the projects it may work in.');
          const projects = keys.map((k) => this.writable(k));
          return this.sessions.propose(s, { type: 'orchestration', title: String(p.title ?? '').trim() || goal.split('\n')[0].slice(0, 60), goal, project_keys: [...new Set(projects.map((pr) => pr.key))] });
        }
        const project = this.writable(p.project_key);
        if (p.type === 'planner') return this.sessions.propose(s, { type: 'planner', project_key: project.key, prompt: String(p.prompt ?? '') });
        const keys = Array.isArray(p.item_keys) ? (p.item_keys as unknown[]) : [];
        const ids = keys.map((k) => this.item(k)).map((it) => {
          if (it.project_id !== project.id) throw new Error(`${it.key} is not in ${project.key}`);
          return it.id;
        });
        if (!this.store.repos(project.id).length) throw new Error(`${project.key} has no repo yet; add one first.`);
        return this.sessions.propose(s, {
          type: 'batch', project_key: project.key, title: String(p.title ?? keys.join(', ') ?? 'Batch'),
          item_ids: ids, new_items: [], prompt: String(p.prompt ?? ''), force_plan: !!p.force_plan,
        });
      }

      default:
        throw new Error(`Unknown assistant tool ${method}`);
    }
  }

  /**
   * One session's transcript, for the assistant only (DISP-257). It runs with the owner's approval of
   * exactly this session (`approval`: the local id of the answered request), once.
   */
  private readSession(s: Session, p: Record<string, unknown>) {
    const input = this.store.inputs(s.id).find((i) => i.local_id === String(p.approval ?? ''));
    const asked = input?.payload.kind === 'cross_project' && input.payload.action === 'transcript' ? input.payload : null;
    if (!input || !asked) throw new Error('No approval to read this session: ask the owner first.');
    if (input.answer?.kind !== 'cross_project' || !input.answer.approve) throw new Error('The owner did not approve reading this session.');
    if (asked.session_id !== Number(p.session_id)) throw new Error('This is not the session the owner approved.');
    const target = this.store.session(asked.session_id);
    if (!target) throw new Error(`No session #${asked.session_id}`);
    // stored: a restart does not make it valid again
    if (!this.store.useInput(input.id)) throw new Error('This approval was already used: ask again.');
    const cut = (t: string, max: number) => (t.length > max ? `${t.slice(0, max)}…` : t);
    const who = { user: 'Owner', assistant: 'Claude', error: 'Error', system: 'Dispatch' } as const;
    const lines = this.store.events(target.id).flatMap((e) => {
      const b = e.body;
      if (b.kind === 'tool_use') return [`[${e.created_at}] Tool ${b.name}: ${cut(b.summary, 300)}`];
      return b.kind in who ? [`[${e.created_at}] **${who[b.kind as keyof typeof who]}:** ${cut((b as { text: string }).text.trim(), 4000)}`] : [];
    });
    // the newest part when it is long: why a session stopped is at its end
    let text = '';
    let i = lines.length;
    while (i > 0 && text.length < TRANSCRIPT_MAX) text = `${lines[--i]}\n\n${text}`;
    return {
      session: { id: target.id, title: target.title, kind: target.kind, project: target.project_key, status: target.status, link: `/s/${target.id}` },
      left_out: i > 0 ? 'Older messages were left out: this is the end of the transcript.' : undefined,
      transcript: text.trim(),
      notices: this.noticesOf(s, target),
    };
  }

  /** The notices sent or held back for the chat's user (DISP-267): of one session (an orchestration: with its batches'), or the latest. */
  private noticesOf(s: Session, target?: Session) {
    const filter = !target ? {} : target.kind === 'orchestrator' ? { orchestration_id: target.id } : { session_id: target.id };
    return this.notices({ user: s.started_by ?? this.users.installOwner, limit: target ? 200 : 50, ...filter }).map((n) => ({
      at: n.created_at, title: n.title, body: n.body, source: n.source, session: n.session_id, outcome: n.outcome,
      reason: n.reason ?? undefined, devices: n.devices.length ? n.devices : undefined, replaced_by: n.replaced_by ?? undefined,
    }));
  }

  /** who the chat acts for: its user, or the install owner for a chat no user started */
  private chatUser(s: Session): string {
    return s.started_by ?? this.users.installOwner;
  }

  private async addRepo(s: Session, project: Project, input: string, branch: string | undefined, check: string | null) {
    if (looksLikePath(input)) {
      const { repo, info, already } = await addLocalRepo(this.store, this.hub, project, input, { default_branch: branch, check_command: check });
      this.bus.emit({ t: 'project', key: project.key });
      if (already) return `${info.path} is already in ${project.key}`;
      return { repo: `local: ${repo.local_path}`, default_branch: repo.default_branch, note: mergeNote(info) ?? undefined };
    }
    const { repo, info, already } = await addGithubRepo(this.store, this.github, this.sessions.identity?.(s.started_by, project) ?? null, project, input, { default_branch: branch, check_command: check });
    if (already) return `${info.owner}/${info.name} is already in ${project.key}`;
    this.bus.emit({ t: 'project', key: project.key });
    return { repo: `${repo.github_owner}/${repo.github_name}`, default_branch: repo.default_branch, verified_on_github: info.verified };
  }
}
