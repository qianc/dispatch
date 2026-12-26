import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import WebSocket from 'ws';
import type { StartSpec, WorkerCommand, WorkerToServer } from '../src/shared/protocol.ts';
import { DEFAULT_RUN_OPTIONS, type Repo, type WorkerFacts } from '../src/shared/types.ts';
import { Secrets } from '../src/worker/secrets.ts';
import { ServerLink, Slots } from '../src/worker/serverLink.ts';
import type { Workspaces } from '../src/worker/workspace.ts';
import { fakeGithub } from './github.ts';
import { startServer, waitFor } from './helpers.ts';
import { projects } from './orchestrator-helpers.ts';
import { planTools } from '../src/worker/mcp.ts';

export type Server = Awaited<ReturnType<typeof startServer>>;

export const facts = (extra: Partial<WorkerFacts> = {}): WorkerFacts => ({
  os: 'linux', hostname: 'box', slots: 2, free_slots: 2, claude_accounts: [], github_accounts: [], local_repo_dirs: [], caps: ['github_cred', 'self_update', 'plan', 'docs', 'docs_edits', 'phases', 'browser'], ...extra,
});

type Msg = { t: string; spec?: StartSpec; session_id?: number; text?: string };

/** A worker driven by the test: it says these facts, and records what the server sends. `onCmd` answers its commands. */
export async function fakeWorker(s: Server, f: WorkerFacts = facts(), token = 'test-token', onCmd?: (cmd: WorkerCommand) => unknown) {
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/worker`, { headers: { 'x-worker-token': token } });
  const got: Msg[] = [];
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    got.push(m);
    if (m.t !== 'cmd' || !onCmd) return;
    const answer = (r: object) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ t: 'cmd_result', req_id: m.req_id, ...r }));
    void (async () => onCmd(m.cmd))().then((data) => answer({ ok: true, data }), (e: Error) => answer({ ok: false, error: e.message }));
  });
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ t: 'hello', live: [], facts: f }));
  await waitFor(() => got.some((m) => m.t === 'welcome'), 'the welcome');
  return {
    got,
    /** the start spec of a session, once it came */
    started: (id: number) => waitFor(() => got.find((m) => m.t === 'start' && m.spec!.session_id === id)?.spec, `the start of session ${id}`),
    close: async () => {
      if (ws.readyState === WebSocket.CLOSED) return;
      const gone = new Promise((r) => ws.once('close', r));
      ws.close();
      await gone;
    },
  };
}

const AS = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
export const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, ...AS }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export const repo = (id: number, name: string, extra: Partial<Repo> = {}): Repo => ({
  id, project_id: id, github_owner: 'acme', github_name: name, default_branch: 'main', check_command: null, local_path: null, worktree_from: null, setup_command: null, ...extra,
});

/** A new repo with one commit; `commit` adds one to it. */
export function seedRepo(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'dsp-plan-repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  const commit = (f: Record<string, string>, message = 'change') => {
    for (const [name, text] of Object.entries(f)) writeFileSync(join(dir, name), text);
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', message);
    return git(dir, 'rev-parse', 'HEAD');
  };
  commit(files, 'init');
  return { dir, commit };
}

/** A worker's link to a server that the test plays, with the fake runner over real git repos. */
export function planLink(o: { remoteBase: string; localDirs?: string[]; repoEnvDir?: string; gitEnv?: (r: Repo) => Record<string, string>; fake?: boolean }) {
  const entry = { name: 'default', url: 'ws://127.0.0.1:1/worker', token: 'dsw_t', local_repo_dirs: o.localDirs ?? [], read_dirs: [], claude_accounts: null, github_accounts: null, releases: [], repo_env_dir: o.repoEnvDir ?? '/nonexistent' };
  const link = new ServerLink(entry, {
    fake: o.fake ?? true, opts: { assistantReadDirs: [] } as never, workspacesDir: mkdtempSync(join(tmpdir(), 'dsp-plan-ws-')), slots: new Slots(2),
    claudeAccounts: () => [], githubAccounts: [], remoteBase: o.remoteBase, secrets: new Secrets(), gitEnv: o.gitEnv ?? (() => ({})),
  });
  const sent: WorkerToServer[] = [];
  const inner = link as unknown as {
    ws: unknown;
    onMessage: (m: unknown) => Promise<void>;
    workspaces: Workspaces;
    runners: Map<number, { activity(): string | null; deps: { cwd: string; context?: { label: string; text: string }[] } }>;
  };
  inner.ws = { readyState: WebSocket.OPEN, send: (d: string) => sent.push(JSON.parse(d)) };
  const idles = () => sent.filter((m) => m.t === 'status' && m.status === 'idle').length;
  return { link, sent, idles, onMessage: (m: unknown) => inner.onMessage(m), workspaces: inner.workspaces, runners: inner.runners };
}

/** A planning session's spec over these repos (one project). */
export const planSpec = (repos: Repo[], extra: Partial<StartSpec> = {}): StartSpec => ({
  session_id: 7, kind: 'plan', project_key: '', project_name: '', importance_scale: [], effort_scale: [], title: 'Shared sign-in', branch: null,
  repos, items: [], source: null, prompt: 'Shared sign-in', force_plan: false, options: { ...DEFAULT_RUN_OPTIONS, model: 'opus' }, claude_account: null,
  github_account: null, resume: null, resume_note: null,
  plan: { projects: [{ key: 'AA', name: 'Alpha', description: '', repos: repos.map((r) => ({ dir: r.dir ?? r.github_name, setup_command: r.setup_command })) }] },
  ...extra,
});

/** A planning session over AA and BB on this server, with its tools and a folder of its own. */
export async function planned(s: Server, headers: Record<string, string> = {}, o: { facts?: WorkerFacts; onCmd?: (cmd: WorkerCommand) => unknown } = {}) {
  if (!s.ctx.store.projectByKey('AA')) await projects(s, headers);
  const w = await fakeWorker(s, o.facts, undefined, o.onCmd);
  const { data } = await s.call('POST', '/plans', { topic: 'Shared sign-in', project_keys: ['AA', 'BB'] }, headers);
  if (!data.id) throw new Error(JSON.stringify(data));
  const id = data.id as number;
  await w.started(id);
  s.ctx.store.updateSession(id, { status: 'idle', sdk_session_id: `sdk-${id}` });
  const dir = mkdtempSync(join(tmpdir(), 'dsp-plan-dir-'));
  const rpc = (method: string, p: unknown = {}) => s.ctx.sessions.rpc(id, method, p);
  return {
    id, dir, w, rpc,
    file: (name: string, data: string | Buffer) => writeFileSync(join(dir, name), data),
    /** a tool call as the agent makes it: its text, and whether it failed */
    use: (name: string, p: unknown = {}) => useTool(planTools(rpc as never, dir), name, p),
    /** publish through the server only, without the worker's check in a browser */
    publish: (name: string, data: string | Buffer, extra: Record<string, unknown> = {}) =>
      rpc('publish_page', { name, data: Buffer.from(data).toString('base64'), ...extra }) as Promise<{ page: string; version: number; id: number }>,
  };
}

export async function useTool(tools: { name: string; handler: (p: never, extra: unknown) => Promise<unknown> }[], name: string, p: unknown = {}) {
  const r = (await tools.find((t) => t.name === name)!.handler(p as never, {})) as { isError?: boolean; content: { type: string; text?: string; data?: string; mimeType?: string }[] };
  return { failed: !!r.isError, text: r.content.map((c) => c.text ?? '').join('\n'), content: r.content };
}

/**
 * The worker's own `commit_docs` over real git, for `planWorld`: the repos me/aa and me/bb, with these
 * files in aa. What the worker refuses is only seen with this one: the fake one writes anything.
 */
export function realDocs(files: Record<string, string>) {
  const base = mkdtempSync(join(tmpdir(), 'dsp-plan-gh-'));
  const at = (name: string) => join(base, 'me', `${name}.git`);
  for (const name of ['aa', 'bb']) {
    const { dir } = seedRepo({ 'a.txt': 'one\n' });
    for (const [path, text] of Object.entries(name === 'aa' ? files : {})) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    git(dir, 'add', '-f', '.');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'files');
    git(base, 'clone', '-q', '--bare', dir, at(name));
  }
  const { link } = planLink({ remoteBase: base, localDirs: [base], gitEnv: () => AS, fake: false });
  return {
    contains: (name: string, ref: string, sha: string) => { try { return !!git(at(name), 'merge-base', '--is-ancestor', sha, ref) || true; } catch { return false; } },
    /** where the repo is: also as a local one */
    dir: at,
    docs: (cmd: WorkerCommand) => link.command(cmd),
    git: (name: string, ...a: string[]) => git(at(name), ...a),
    /** the files on the newest branch of the plan's documents, with their text; {} without a branch */
    branch: (name: string) => {
      const [ref] = git(at(name), 'for-each-ref', '--format=%(refname:short)', '--sort=-version:refname', 'refs/heads/dispatch').split('\n').filter(Boolean);
      return Object.fromEntries(ref ? git(at(name), 'ls-tree', '-r', '--name-only', ref).split('\n').map((f) => [f, git(at(name), 'show', `${ref}:${f}`)]) : []);
    },
  };
}

/**
 * A planning session whose worker and GitHub remember what was made in them: branches with their
 * files, and pull requests. `trip` makes one operation fail: before it did anything, or after (the
 * work is done, and its answer is lost). Operations: `commit_docs aa`, `pulls.create aa`, `item <title>`, …
 */
export async function planWorld(s: Server, o: { facts?: WorkerFacts; headers?: Record<string, string>; docs?: (cmd: WorkerCommand) => Promise<unknown>; contains?: (repo: string, base: string, sha: string) => boolean } = {}) {
  const branches = new Map<string, { commits: number; files: Map<string, string> }>();
  const prs: { number: number; repo: string; head: string; title: string; state: string; merged_at: string | null; sha?: string }[] = [];
  const ops: string[] = [];
  /** `mergeable` null: GitHub still works it out, so nothing merges by itself */
  const world = { trip: (_op: string): 'before' | 'after' | null => null, mergeable: true as boolean | null };
  const op = async <T>(name: string, fn: () => T | Promise<T>): Promise<T> => {
    ops.push(name);
    const at = world.trip(name);
    if (at === 'before') throw new Error(`${name} failed`);
    const out = await fn();
    if (at === 'after') throw new Error(`${name} lost`);
    return out;
  };
  const onCmd = (cmd: WorkerCommand) => op(`${cmd.c} ${'repo' in cmd ? cmd.repo?.github_name : ''}`, () => {
    if (o.docs && (cmd.c === 'commit_docs' || cmd.c === 'branch_status')) return o.docs(cmd);
    if (cmd.c !== 'commit_docs') return { ok: true };
    const key = `${cmd.repo.github_name}@${cmd.spec.branch}`;
    const b = branches.get(key) ?? { commits: 0, files: new Map() };
    const next = new Map(b.files);
    for (const p of cmd.replaces ?? []) next.delete(`${cmd.folder}/${p}`);
    for (const f of cmd.files) next.set(`${cmd.folder}/${f.path}`, Buffer.from(f.data, 'base64').toString());
    const flat = (m: Map<string, string>) => JSON.stringify([...m].sort());
    if (flat(next) === flat(b.files)) return { sha: null, head: `sha${b.commits}` };
    branches.set(key, { commits: b.commits + 1, files: next });
    return { sha: `sha${b.commits + 1}`, head: `sha${b.commits + 1}` };
  });
  /** the commit a branch is at; a review that ended stays where it was */
  const tip = (pr: (typeof prs)[number]) => pr.sha ?? `sha${branches.get(`${pr.repo}@${pr.head}`)?.commits ?? 1}`;
  const end = (pr: (typeof prs)[number], merged: boolean) => Object.assign(pr, { sha: tip(pr), state: 'closed', merged_at: merged ? '2026-01-02T00:00:00Z' : null });
  const gh = (pr: (typeof prs)[number]) => ({ data: { ...pr, html_url: `https://github.com/me/${pr.repo}/pull/${pr.number}`, mergeable: world.mergeable, mergeable_state: world.mergeable === null ? 'unknown' : 'clean', head: { ref: pr.head, sha: tip(pr) } } });
  const calls = fakeGithub(s.ctx, {
    pulls: {
      list: (a: { repo: string; head: string }) => op(`pulls.list ${a.repo}`, () => ({ data: prs.filter((p) => p.repo === a.repo && a.head === `me:${p.head}`).map((p) => gh(p).data) })),
      get: async (a: { pull_number: number }) => gh(prs.find((p) => p.number === a.pull_number)!),
      create: (a: { repo: string; head: string; title: string }) => op(`pulls.create ${a.repo}`, () => {
        if (prs.some((p) => p.repo === a.repo && p.head === a.head && p.state === 'open')) throw new Error('A pull request already exists');
        prs.push({ number: 50 + prs.length, repo: a.repo, head: a.head, title: a.title, state: 'open', merged_at: null });
        return gh(prs.at(-1)!);
      }),
      merge: (a: { repo: string; pull_number: number }) => op(`pulls.merge ${a.repo}`, () => {
        end(prs.find((p) => p.number === a.pull_number)!, true);
        return { data: { merged: true } };
      }),
    },
    // nothing here is ahead of a review that ended, but what was pushed after it
    repos: { compareCommits: async (a: { repo: string; base: string; head: string }) => ({ data: { status: o.contains?.(a.repo, a.base, a.head) ? 'behind' : 'ahead', behind_by: 0 } }) },
    paginate: async () => [],
    checks: { listForRef: async () => ({ data: { check_runs: [] } }) },
  });
  const create = s.ctx.store.createItem.bind(s.ctx.store);
  s.ctx.store.createItem = ((projectId: number, input: { title: string }) => {
    ops.push(`item ${input.title}`);
    if (world.trip(`item ${input.title}`)) throw new Error(`item ${input.title} failed`);
    return create(projectId, input as never);
  }) as never;
  const p = await planned(s, o.headers, { facts: o.facts, onCmd });
  const plan = () => s.ctx.records.view(s.ctx.records.ofSession(p.id)!.id, { user: s.ctx.store.session(p.id)!.started_by, legacy: false });
  /** the plan with two phases, whose main repo is aa */
  const phases = async () => {
    await p.rpc('set_plan_info', { title: 'Shared sign-in', summary: 'Why', main_repo: 'aa' });
    await p.rpc('set_phases', { phases: [{ title: 'Sign-in service', goal: 'One service' }, { title: 'Move both apps', goal: 'Both use it' }] });
  };
  /** what the agent gives: a document for aa and for bb, and an item in each */
  const proposal = (extra: Record<string, unknown> = {}) => ({
    documents: [{ repo: 'aa', body: 'The main plan.' }, { repo: 'bb', body: 'The part of bb.' }],
    items: [{ project_key: 'AA', type: 'backlog', title: 'Token store', description: 'Store the tokens.', importance: 3 }, { project_key: 'BB', type: 'bug', title: 'Login page', description: 'Show it.', importance: 2 }],
    ...extra,
  });
  const propose = (extra?: Record<string, unknown>) => p.use('propose_finish', proposal(extra));
  /** press Create, and wait until it stopped */
  const create_ = async (body: Record<string, unknown> = {}, headers = o.headers) => {
    const now = plan();
    const r = await s.call('POST', `/plan-finishes/${now.proposal!.id}/create`, { version: now.version, leave_out: [], start: false, ...body }, headers);
    await s.ctx.finishes.settled(now.id);
    return r;
  };
  const items = (key: string) => s.ctx.store.items(s.ctx.store.projectByKey(key)!.id);
  /** every review's state on GitHub reaches Dispatch, as the poll brings it */
  const sync = async () => {
    for (const d of plan().documents) await s.ctx.github.syncSession(s.ctx.store.session(d.session_id)!);
    await settle();
  };
  /** the owner merges or closes a review on GitHub, and Dispatch has not read it yet */
  const unseen = (what: 'merge' | 'close', repo: string) => void end(prs.find((x) => x.repo === repo && x.state === 'open')!, what === 'merge');
  const onGitHub = async (what: 'merge' | 'close', repo: string) => {
    unseen(what, repo);
    await sync();
  };
  /** what waits for the current turn of the event loop has run */
  const settle = () => new Promise((r) => setTimeout(r, 5));
  return { ...p, sync, onGitHub, unseen, settle, world, branches, prs, ops, calls, plan, phases, proposal, propose, create: create_, items };
}
