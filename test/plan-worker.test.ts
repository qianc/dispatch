// DISP-317: a planning session on its worker: its folder, its checkouts, and no way to publish code.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { planEnv } from '../src/shared/accounts.ts';
import type { Repo } from '../src/shared/types.ts';
import { startServer, startWorker, stopWorker, waitFor } from './helpers.ts';
import { git, planLink, planSpec, repo, seedRepo } from './plan-helpers.ts';

/** GitHub as a folder: bare repos under acme/, each pushed to from its seed */
function remote(name: string, files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'dsp-plan-remote-'));
  const bare = join(root, 'acme', `${name}.git`);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const seed = seedRepo(files);
  git(seed.dir, 'push', '-q', bare, 'main');
  return {
    base: `file://${root}`, bare,
    commit: (f: Record<string, string>) => {
      const sha = seed.commit(f);
      git(seed.dir, 'push', '-q', bare, 'main');
      return sha;
    },
  };
}

describe('a planning session on its worker', () => {
  let web: ReturnType<typeof remote>;
  let own: ReturnType<typeof seedRepo>;
  let repos: Repo[];
  let w: ReturnType<typeof planLink>;
  const dir = (r: Repo) => w.workspaces.repoDir(7, r);
  const session = () => w.workspaces.sessionDir(7);
  const start = async (rs = repos) => {
    await w.onMessage({ t: 'start', spec: planSpec(rs) });
    await turns(1);
  };
  const send = (text = 'go on', rs = repos) => w.onMessage({ t: 'send', session_id: 7, text, spec: planSpec(rs, { resume: 'sdk-7' }) });
  const turns = (n: number) => waitFor(() => w.idles() === n, `turn ${n}`);
  beforeEach(() => {
    process.env.FAKE_DELAY_MS = '1';
    web = remote('web', { 'page.txt': 'one\n', '.gitignore': 'node_modules\n' });
    own = seedRepo({ 'notes.txt': 'mine\n' });
    repos = [repo(1, 'web', { setup_command: 'touch setup-ran' }), repo(2, 'own', { kind: 'local', github_owner: 'local', local_path: own.dir, worktree_from: 'clone', setup_command: 'touch setup-ran' })];
    const envDir = mkdtempSync(join(tmpdir(), 'dsp-plan-env-'));
    mkdirSync(join(envDir, 'acme', 'web'), { recursive: true });
    writeFileSync(join(envDir, 'acme', 'web', 'node_modules'), 'SECRET=1');
    w = planLink({ remoteBase: web.base, localDirs: [own.dir], repoEnvDir: envDir });
  });
  afterEach(() => {
    delete process.env.FAKE_DELAY_MS;
    w.link.closeAll();
  });

  it('works in the session folder, with its own folder beside the checkouts', async () => {
    await start();
    expect(w.runners.get(7)!.deps.cwd).toBe(session());
    expect(existsSync(join(session(), '_plan'))).toBe(true);
    expect(readFileSync(join(dir(repos[0]), 'page.txt'), 'utf8')).toBe('one\n');
    expect(readFileSync(join(dir(repos[1]), 'notes.txt'), 'utf8')).toBe('mine\n');
  });

  it('also with one repo', async () => {
    await start([repos[0]]);
    expect(w.runners.get(7)!.deps.cwd).toBe(session());
  });

  it("gets the repos' own rules for its prompt", async () => {
    own.commit({ 'CLAUDE.md': 'Use the house style.' });
    await start();
    expect(w.runners.get(7)!.deps.context).toEqual([{ label: `CLAUDE.md from ${dir(repos[1])}`, text: 'Use the house style.' }]);
  });

  it('puts edited checkouts back on the newest default branch before a turn', async () => {
    await start();
    const wt = dir(repos[0]);
    writeFileSync(join(wt, 'page.txt'), 'edited\n');
    writeFileSync(join(wt, 'new.txt'), 'x');
    git(wt, 'add', 'new.txt');
    writeFileSync(join(wt, 'loose.txt'), 'x');
    // a repo that the agent cloned into the checkout
    execFileSync('git', ['init', '-q', join(wt, 'other')]);
    writeFileSync(join(wt, 'other', 'file'), 'x');
    mkdirSync(join(wt, 'node_modules'));
    writeFileSync(join(wt, 'node_modules', 'kept'), 'x');
    writeFileSync(join(session(), '_plan', 'mockup.html'), '<p>');
    const sha = web.commit({ 'page.txt': 'two\n' });
    await send();
    await turns(2);
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(sha);
    expect(git(wt, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(wt, 'node_modules', 'kept'))).toBe(true);
    expect(existsSync(join(session(), '_plan', 'mockup.html'))).toBe(true);
  });

  it('does so for a session that starts again as well', async () => {
    await start();
    const wt = dir(repos[0]);
    writeFileSync(join(wt, 'page.txt'), 'edited\n');
    await w.onMessage({ t: 'close', session_id: 7 });
    const sha = web.commit({ 'page.txt': 'two\n' });
    await send();
    await turns(2);
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(sha);
    expect(git(wt, 'status', '--porcelain')).toBe('');
  });

  it('makes a checkout again that the agent broke, and never touches the repo around it', async () => {
    await start();
    const wt = dir(repos[0]);
    // the worker's folders can lie in a repo themselves: git must not climb up to that one
    git(w.workspaces.root, 'init', '-q');
    writeFileSync(join(w.workspaces.root, 'precious.txt'), 'uncommitted');
    git(w.workspaces.root, 'add', 'precious.txt');
    rmSync(join(wt, '.git'));
    writeFileSync(join(wt, 'page.txt'), 'edited\n');
    await send();
    await turns(2);
    expect(git(wt, 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(wt, 'page.txt'), 'utf8')).toBe('one\n');
    expect(readFileSync(join(w.workspaces.root, 'precious.txt'), 'utf8')).toBe('uncommitted');
    expect(git(w.workspaces.root, 'diff', '--cached', '--name-only')).toBe('precious.txt');

    // a copy of the owner's own repo in place of the checkout: that repo is not reset
    const owned = dir(repos[1]);
    const linked = join(mkdtempSync(join(tmpdir(), 'dsp-plan-linked-')), 'wt');
    git(own.dir, 'worktree', 'add', '-q', '-b', 'side', linked);
    writeFileSync(join(linked, 'staged.txt'), 'x');
    git(linked, 'add', 'staged.txt');
    rmSync(owned, { recursive: true });
    execFileSync('cp', ['-r', linked, owned]);
    await send();
    await turns(3);
    expect(git(linked, 'diff', '--cached', '--name-only')).toBe('staged.txt');
    expect(git(linked, 'branch', '--show-current')).toBe('side');
    expect(git(owned, 'status', '--porcelain')).toBe('');
    // a git that was killed left its lock behind
    writeFileSync(git(wt, 'rev-parse', '--path-format=absolute', '--git-path', 'index.lock'), '');
    const sha = web.commit({ 'page.txt': 'three\n' });
    await send();
    await turns(4);
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(sha);
  });

  it('keeps a checkout whose git entry points to it with a relative path', async () => {
    await start();
    const wt = dir(repos[0]);
    // as git 2.48 and newer write it with worktree.useRelativePaths
    const entry = git(wt, 'rev-parse', '--absolute-git-dir');
    writeFileSync(join(entry, 'gitdir'), `${relative(entry, join(wt, '.git'))}\n`);
    writeFileSync(join(entry, 'kept'), ''); // gone when the checkout is made again
    writeFileSync(join(wt, 'page.txt'), 'edited\n');
    await send();
    await turns(2);
    expect(git(wt, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(entry, 'kept'))).toBe(true);
  });

  it("never resets or removes another session's worktree that its agent linked to", async () => {
    await start();
    // a work session's, of the same clone, with work that is not committed
    const theirs = w.workspaces.repoDir(8, repos[0]);
    git(w.workspaces.cacheDir(repos[0]), 'worktree', 'add', '-q', '-b', 'theirs', theirs, 'origin/main');
    writeFileSync(join(theirs, 'page.txt'), 'their work\n');
    const untouched = () => {
      expect(readFileSync(join(theirs, 'page.txt'), 'utf8')).toBe('their work\n');
      expect(git(theirs, 'branch', '--show-current')).toBe('theirs');
    };
    const wt = dir(repos[0]);
    const fresh = () => {
      expect(lstatSync(wt).isSymbolicLink()).toBe(false);
      expect(git(wt, 'status', '--porcelain')).toBe('');
      expect(git(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
    };
    // the checkout is a link to it
    rmSync(wt, { recursive: true });
    symlinkSync(theirs, wt);
    await send();
    await turns(2);
    untouched();
    fresh();
    // a folder of its own, with their .git
    rmSync(wt, { recursive: true });
    execFileSync('cp', ['-r', theirs, wt]);
    git(theirs, 'add', '-A');
    await send();
    await turns(3);
    untouched();
    expect(git(theirs, 'diff', '--cached', '--name-only')).toBe('page.txt');
    fresh();
    // the session folder itself is the link
    renameSync(session(), `${session()}-moved`);
    symlinkSync(w.workspaces.sessionDir(8), session());
    await send();
    await turns(4);
    untouched();
    expect(lstatSync(session()).isSymbolicLink()).toBe(false);
    fresh();
    // and at the end
    rmSync(wt, { recursive: true });
    symlinkSync(theirs, wt);
    await w.onMessage({ t: 'close', session_id: 7 });
    await w.link.command({ c: 'tidy', session_id: 7, repos, branch: null, merged_repo_ids: [], delete_merged: false, force: true });
    untouched();
    expect(existsSync(session())).toBe(false);
  });

  it('keeps the checkouts, and gives the message, when the newest cannot be fetched', async () => {
    await start();
    const wt = dir(repos[0]);
    const was = git(wt, 'rev-parse', 'HEAD');
    renameSync(web.bare, `${web.bare}-away`);
    await send();
    await turns(2);
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(was);
  });

  it('leaves the checkouts alone when a message comes during a turn', async () => {
    process.env.FAKE_DELAY_MS = '500';
    await start();
    await send('first');
    const wt = dir(repos[0]);
    writeFileSync(join(wt, 'page.txt'), 'a build runs on this\n');
    web.commit({ 'page.txt': 'two\n' });
    expect(w.runners.get(7)!.activity()).toBe('is working');
    await send('and this');
    await turns(3);
    expect(readFileSync(join(wt, 'page.txt'), 'utf8')).toBe('a build runs on this\n');
    // the next turn has the newest again
    await send('next');
    expect(readFileSync(join(wt, 'page.txt'), 'utf8')).toBe('two\n');
    await turns(4);
  });

  it('messages at once: the later ones do not reset what the first one works on', async () => {
    process.env.FAKE_DELAY_MS = '500';
    await start();
    const sends = ['first', 'second', 'third', 'fourth'].map((text) => send(text));
    await expect.poll(() => w.runners.get(7)!.activity(), { interval: 2 }).toBe('is working');
    const file = join(dir(repos[1]), 'notes.txt');
    writeFileSync(file, 'edited in the first turn\n');
    await Promise.all(sends);
    await turns(5);
    expect(readFileSync(file, 'utf8')).toBe('edited in the first turn\n');
    const said = w.sent.flatMap((m) => (m.t === 'event' && m.body.kind === 'assistant' ? [m.body.text] : []));
    expect(said.slice(1)).toEqual(['first', 'second', 'third', 'fourth'].map((text) => `(fake) You said: ${text}`));
  });

  it("never makes a worktree of the owner's repo", async () => {
    const before = git(own.dir, 'worktree', 'list');
    await start();
    await send();
    await turns(2);
    expect(git(own.dir, 'worktree', 'list')).toBe(before);
    expect(git(own.dir, 'branch', '--list')).toBe('* main');
  });

  it('copies no env files and runs no setup by itself', async () => {
    await start();
    for (const r of repos) expect(existsSync(join(dir(r), 'setup-ran'))).toBe(false);
    expect(existsSync(join(dir(repos[0]), 'node_modules'))).toBe(false);
    expect(w.sent.filter((m) => m.t === 'event' && m.body.kind === 'system')).toEqual([]);
  });

  it('tells a session that was reopened that its folder is empty', async () => {
    const heard = () => w.sent.flatMap((m) => (m.t === 'event' && m.body.kind === 'assistant' ? [m.body.text] : [])).at(-1);
    await start();
    writeFileSync(join(session(), '_plan', 'mockup.html'), '<p>');
    // started again with its folder there: nothing to say
    await w.onMessage({ t: 'close', session_id: 7 });
    await send();
    await turns(2);
    expect(heard()).toBe('(fake) You said: go on');
    await w.onMessage({ t: 'close', session_id: 7 });
    await w.link.command({ c: 'tidy', session_id: 7, repos, branch: null, merged_repo_ids: [], delete_merged: false, force: true });
    await send();
    await turns(3);
    expect(heard()).toMatch(/`_plan` is empty.*`restore_page`/);
    expect(existsSync(join(session(), '_plan'))).toBe(true);
    await send();
    await turns(4);
    expect(heard()).toBe('(fake) You said: go on');
  });

  it('removes _plan when the session ends', async () => {
    await start();
    writeFileSync(join(session(), '_plan', 'mockup.html'), '<p>');
    // and what the agent left beside it: its commands run in the session's folder
    writeFileSync(join(session(), 'stray.txt'), 'x');
    await w.onMessage({ t: 'close', session_id: 7 });
    await w.link.command({ c: 'tidy', session_id: 7, repos, branch: null, merged_repo_ids: [], delete_merged: false, force: true });
    expect(existsSync(session())).toBe(false);
    expect(git(w.workspaces.cacheDir(repos[0]), 'worktree', 'list').split('\n')).toHaveLength(1);
  });

  it('has no GitHub access', async () => {
    const gh = mkdtempSync(join(tmpdir(), 'dsp-plan-gh-'));
    const env = planEnv({ GH_TOKEN: 't', GITHUB_TOKEN: 't', DISPATCH_GH_TOKEN: 't', GITHUB_ACCOUNT_X_TOKEN: 't', GH_ENTERPRISE_TOKEN: 't', GITHUB_ENTERPRISE_TOKEN: 't', WORKER_TOKEN: 't', KEPT: 'yes' }, gh);
    expect(Object.values(env)).not.toContain('t');
    expect(env).toMatchObject({ KEPT: 'yes', GH_CONFIG_DIR: gh, GIT_TERMINAL_PROMPT: '0' });

    await start();
    const as = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
    const run = (cwd: string, e: NodeJS.ProcessEnv, ...a: string[]) => spawnSync('git', a, { cwd, env: { ...e, ...as }, encoding: 'utf8', input: a[0] === 'credential' ? 'protocol=https\nhost=github.com\n\n' : undefined });
    // the owner's login as git finds it: a helper in the worker's own config
    const home = mkdtempSync(join(tmpdir(), 'dsp-plan-home-'));
    writeFileSync(join(home, '.gitconfig'), '[credential]\n\thelper = "!f() { echo username=me; echo password=secret; }; f"\n[credential "https://github.com"]\n\thelper = "!f() { echo username=me; echo password=secret; }; f"\n');
    // as the worker's process has it, with its own git settings in GIT_CONFIG_*
    const worker: NodeJS.ProcessEnv = { ...process.env, HOME: home, GITHUB_TOKEN: 't', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_0: '!f() { echo username=x-access-token; echo password=$GITHUB_TOKEN; }; f' };
    delete worker.GIT_CONFIG_GLOBAL;
    const plan = planEnv(worker, gh) as NodeJS.ProcessEnv;
    for (const [r, target] of [[repos[0], web.bare], [repos[1], own.dir]] as const) {
      const wt = dir(r);
      // the worker itself can push: what stops the session is its environment
      expect(run(wt, worker, 'push', 'origin', 'HEAD:refs/heads/control').status, r.github_name).toBe(0);
      const push = run(wt, plan, 'push', 'origin', 'HEAD:refs/heads/x');
      expect(push.status, r.github_name).not.toBe(0);
      expect(run(wt, plan, 'push', '--all').status).not.toBe(0);
      expect(git(target, 'branch', '--list', 'x')).toBe('');
      // reading goes on
      expect(run(wt, plan, 'log', '--oneline').status).toBe(0);
    }
    expect(run(home, worker, 'credential', 'fill').stdout).toContain('password=');
    const cred = run(home, plan, 'credential', 'fill');
    expect(cred.stdout).not.toContain('password=');
    expect(cred.status).not.toBe(0);
  });

  it('has none in a real worker either', async () => {
    const s = await startServer();
    const child = startWorker(s.port, { GITHUB_TOKEN: 'gh-worker-token', GIT_AUTHOR_NAME: '' });
    try {
      await waitFor(() => s.ctx.hub.connected, 'the worker');
      await s.call('POST', '/projects', { key: 'AA', name: 'Alpha' });
      const { data } = await s.call('POST', '/plans', { topic: '[fake:env]', project_keys: ['AA'] });
      expect(data.kind).toBe('plan');
      const said = await waitFor(() => s.ctx.store.events(data.id).flatMap((e) => (e.body.kind === 'assistant' ? [e.body.text] : []))[0], 'the answer');
      expect(said).toContain('GH_TOKEN=\nGITHUB_TOKEN=\nDISPATCH_GH_TOKEN=\n');
    } finally {
      await stopWorker(child);
      await s.app.close();
    }
  });
});
