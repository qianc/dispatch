import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/server/app.ts';
import { loadConfig } from '../src/server/config.ts';
import { NO_RULES } from '../src/server/github.ts';

/**
 * A file database as Dispatch left it before migration `before` (e.g. '051'): every migration up to
 * it, replayed and recorded. Not durable on purpose (DISP-196): each statement is its own transaction,
 * and with the default journal and fsync a busy WSL can take over 20 s for the replay. The caller
 * adds its rows and closes it; `new Db(file)` then runs the rest.
 */
export function dbBeforeMigration(before: string, prefix = 'dispatch-mig-'): { file: string; raw: DatabaseSync } {
  const file = join(mkdtempSync(join(tmpdir(), prefix)), 'd.db');
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF');
  raw.exec('CREATE TABLE _migrations (name TEXT PRIMARY KEY)');
  const dir = join(import.meta.dirname, '../src/server/migrations');
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.sql') && f < before).sort()) {
    raw.exec(readFileSync(join(dir, name), 'utf8'));
    raw.prepare('INSERT INTO _migrations (name) VALUES (?)').run(name);
  }
  return { file, raw };
}

export async function waitFor<T>(fn: () => T | Promise<T>, what: string, timeoutMs = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export async function startServer(env: Record<string, string> = {}) {
  const cfg = loadConfig({ WORKER_TOKEN: 'test-token', DISABLE_AUTH: '1', WEB_DIST: '/nonexistent', ...env });
  const { app, ctx, routes } = await buildApp(cfg, { dbFile: ':memory:' });
  // an orchestration's news for the owner goes out at once, not batched (a test of batching sets it)
  ctx.orchestrator.batchMs = 0;
  // no test token may ask GitHub for branch rules (DISP-282, DISP-285): no default branch has a rule here
  ctx.github.branchRules = () => ({ value: NO_RULES, ask: Promise.resolve(NO_RULES) });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const call = async <T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; data: T }> => {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: (await res.json().catch(() => null)) as T };
  };
  return { app, ctx, routes, port, base, call };
}

/** The install owner of a test server (auth off: the single local user). */
export const OWNER = 'local';

/**
 * Several people behind a sign-in proxy (AUTH_USERS=alice,bob; alice is the install owner). This
 * machine is the proxy, so `call(…, as('bob'))` is bob signed in.
 */
export function startMultiUser(env: Record<string, string> = {}) {
  return startServer({ DISABLE_AUTH: '', AUTH_MODE: 'proxy', TRUSTED_PROXIES: '127.0.0.1', AUTH_USERS: 'alice,bob', ...env });
}

/** Headers for a request as `user` (through the proxy of `startMultiUser`). */
export const as = (user: string): Record<string, string> => ({ 'remote-user': user });

/** This process's env without the shell's GitHub accounts (GITHUB_ACCOUNTS, GITHUB_ACCOUNT_*, GITHUB_TOKEN). */
function envWithoutGithub(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'GITHUB_TOKEN' && !k.startsWith('GITHUB_ACCOUNT')));
}

export function startWorker(port: number, env: Record<string, string> = {}): ChildProcess {
  const child = spawn(process.execPath, ['src/worker/main.ts'], {
    // WINDOWS_PATH off: test workers need no Windows tools, and asking Windows for its PATH is slow
    // when many test workers start at once. REPO_ENV_DIR: none of this machine's own env files.
    // WORKER_CONFIG: not this machine's worker config (it would connect to the real servers).
    // WORKSPACES_DIR: a fresh folder, never this machine's own (a start moves an old layout there, DISP-62)
    // GitHub accounts: none of the shell's (a Dispatch session sets GITHUB_ACCOUNTS); a test passes its own (DISP-154)
    env: { ...envWithoutGithub(), WORKER_CONFIG: '', WORKSPACES_DIR: mkdtempSync(join(tmpdir(), 'dsp-worker-ws-')), SERVER_WS_URL: `ws://127.0.0.1:${port}/worker`, WORKER_TOKEN: 'test-token', RUNNER: 'fake', FAKE_DELAY_MS: '20', WINDOWS_PATH: 'off', REPO_ENV_DIR: '/nonexistent/dispatch-repo-env', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (d) => process.env.DEBUG_WORKER && process.stderr.write(d));
  return child;
}

export function stopWorker(child: ChildProcess) {
  return new Promise<void>((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill('SIGKILL');
  });
}
