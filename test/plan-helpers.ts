import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import type { StartSpec, WorkerToServer } from '../src/shared/protocol.ts';
import { DEFAULT_RUN_OPTIONS, type Repo, type WorkerFacts } from '../src/shared/types.ts';
import { Secrets } from '../src/worker/secrets.ts';
import { ServerLink, Slots } from '../src/worker/serverLink.ts';
import type { Workspaces } from '../src/worker/workspace.ts';
import { startServer, waitFor } from './helpers.ts';

export type Server = Awaited<ReturnType<typeof startServer>>;

export const facts = (extra: Partial<WorkerFacts> = {}): WorkerFacts => ({
  os: 'linux', hostname: 'box', slots: 2, free_slots: 2, claude_accounts: [], github_accounts: [], local_repo_dirs: [], caps: ['github_cred', 'self_update', 'plan', 'browser'], ...extra,
});

type Msg = { t: string; spec?: StartSpec; session_id?: number; text?: string };

/** A worker driven by the test: it says these facts, and records what the server sends. */
export async function fakeWorker(s: Server, f: WorkerFacts = facts(), token = 'test-token') {
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/worker`, { headers: { 'x-worker-token': token } });
  const got: Msg[] = [];
  ws.on('message', (d) => got.push(JSON.parse(String(d))));
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ t: 'hello', live: [], facts: f }));
  await waitFor(() => got.some((m) => m.t === 'welcome'), 'the welcome');
  return {
    got,
    /** the start spec of a session, once it came */
    started: (id: number) => waitFor(() => got.find((m) => m.t === 'start' && m.spec!.session_id === id)?.spec, `the start of session ${id}`),
    close: async () => {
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
export function planLink(o: { remoteBase: string; localDirs?: string[]; repoEnvDir?: string; gitEnv?: (r: Repo) => Record<string, string> }) {
  const entry = { name: 'default', url: 'ws://127.0.0.1:1/worker', token: 'dsw_t', local_repo_dirs: o.localDirs ?? [], read_dirs: [], claude_accounts: null, github_accounts: null, releases: [], repo_env_dir: o.repoEnvDir ?? '/nonexistent' };
  const link = new ServerLink(entry, {
    fake: true, opts: { assistantReadDirs: [] } as never, workspacesDir: mkdtempSync(join(tmpdir(), 'dsp-plan-ws-')), slots: new Slots(2),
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
