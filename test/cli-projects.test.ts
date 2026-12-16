// DISP-271: the CLI creates projects and adds and removes their repos, with the app's own checks.
import { execFile, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer, startWorker, stopWorker, waitFor } from './helpers.ts';
import { fakeGithub } from './github.ts';

const run = promisify(execFile);
const SCRIPT = resolve('skills/dispatch-backlog/scripts/dispatch.mjs');

describe('projects and repos from the CLI (DISP-271)', () => {
  let s: Awaited<ReturnType<typeof startServer>>;
  let worker: ChildProcess;
  let root: string;
  const env = () => ({ ...process.env, DISPATCH_URL: s.base, DISPATCH_TOKEN: '', DISPATCH_PROJECT: '', HOME: root });
  const cli = async (...args: string[]) => (await run(process.execPath, [SCRIPT, ...args], { cwd: root, env: env() })).stdout.trim();
  const fails = (...args: string[]) => run(process.execPath, [SCRIPT, ...args], { cwd: root, env: env() }).then(() => '', (e) => String(e.stderr));
  const repos = async (key: string) => (await s.call('GET', `/projects/${key}`)).data.repos as { github_owner: string; github_name: string; local_path: string | null; default_branch: string; check_command: string | null }[];

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'dsp-cli-proj-'));
    execFileSync('git', ['init', '-q', '-b', 'trunk', join(root, 'decks')]);
    execFileSync('git', ['-C', join(root, 'decks'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init']);
    s = await startServer();
    fakeGithub(s.ctx, {
      repos: {
        get: async ({ owner, repo }: { owner: string; repo: string }) => {
          if (repo !== 'site') throw Object.assign(new Error('Not Found'), { status: 404 });
          return { data: { owner: { login: owner }, name: repo, default_branch: 'develop', description: null, private: false, html_url: `https://github.com/${owner}/${repo}` } };
        },
      },
    });
    worker = startWorker(s.port, { LOCAL_REPO_DIRS: root });
    await waitFor(() => s.ctx.hub.connected, 'worker');
  });
  afterAll(async () => {
    await stopWorker(worker);
    await s.app.close();
  });

  it('creates a project with a key from its name, and prints the key and link', async () => {
    const out = await cli('project', 'create', 'Deck builder', '--description', 'Slides', '--effort-scale', 'S,M,L', '--plan-first');
    expect(out).toBe(`DB  Deck builder  ${s.base}/p/DB`);
    expect((await s.call('GET', '/projects/DB')).data).toMatchObject({ description: 'Slides', effort_scale: ['S', 'M', 'L'], default_force_plan: true });
    expect(await fails('project', 'create', 'Again', '--key', 'DB')).toMatch(/Key DB is taken/);
    expect(await fails('project', 'create', 'Bad', '--key', '1X')).toMatch(/Key: 2–10 capitals/);
  });

  it('adds a local folder and a GitHub repo, and refuses what the app refuses', async () => {
    expect(await cli('repo', 'add', '~/decks', '--project', 'DB', '--check', 'npm test')).toContain(`added: local: ${join(root, 'decks')}  [trunk]  check: npm test`);
    // the default branch comes from GitHub
    expect(await cli('repo', 'add', 'https://github.com/me/site', '--project', 'DB')).toContain('added: me/site  [develop]');
    expect(await cli('repo', 'add', 'me/site', '--project', 'DB')).toContain('already there');

    const outside = mkdtempSync(join(tmpdir(), 'dsp-cli-out-'));
    expect(await fails('repo', 'add', outside, '--project', 'DB')).toMatch(/dispatch: .*outside|not inside|LOCAL_REPO_DIRS/i);
    expect(await fails('repo', 'add', 'me/nothing', '--project', 'DB')).toMatch(/GitHub repo me\/nothing not found/);
    expect((await repos('DB')).map((r) => r.github_name).sort()).toEqual(['decks', 'site']);
    expect(await cli('repo', 'list', '--project', 'DB')).toMatch(/local: .*decks {2}\[trunk\][\s\S]*me\/site {2}\[develop\]/);
  });

  it('edits a repo: its branch and commands, an empty value clears one (DISP-289)', async () => {
    expect(await cli('repo', 'edit', 'me/site', '--project', 'DB', '--branch', 'main', '--check', 'npm test', '--setup', 'npm ci')).toBe('changed: me/site  [main]  check: npm test\n  setup: npm ci');
    expect(await cli('repo', 'edit', 'site', '--project', 'DB', '--check=')).toBe('changed: me/site  [main]\n  setup: npm ci');
    expect(await fails('repo', 'edit', 'site', '--project', 'DB')).toMatch(/nothing to change/);
    expect(await fails('repo', 'edit', 'me/none', '--project', 'DB', '--branch', 'x')).toMatch(/is not a repo of DB/);
  });

  it('makes, pauses, resumes, edits and removes schedules (DISP-288)', async () => {
    const added = await cli('schedule', 'add', 'Nightly', '--project', 'DB', '--at', '02:00', '--days', 'mon,wed,5', '--scope', 'Bugs S-M', '--max', '2', '--auto-merge', 'github');
    expect(added).toMatch(/^added: #(\d+) {2}Nightly {2}02:00 mon,wed,fri {2}on {2}max 2 {2}next: \S+ {2}\(\w+\)\n {2}scope: Bugs S-M$/);
    const id = added.match(/#(\d+)/)![1];
    expect(await cli('schedule', 'pause', id, '--project', 'DB')).toContain('  paused  ');
    expect(await cli('schedule', 'resume', id, '--project', 'DB')).toContain('  on  ');
    expect(await cli('schedule', 'edit', id, '--project', 'DB', '--at', '03:15', '--effort', 'high')).toContain('03:15 mon,wed,fri');
    const [sc] = (await s.call('GET', '/projects/DB/schedules')).data;
    expect(sc.options).toMatchObject({ auto_merge: 'github', effort: 'high' });
    expect(await cli('schedule', 'list', '--project', 'DB')).toMatch(new RegExp(`^#${id} {2}Nightly[\\s\\S]*times are the server's`));
    expect(await fails('schedule', 'add', 'X', '--project', 'DB', '--at', '02:00', '--days', 'someday')).toMatch(/not a weekday/);
    expect(await cli('schedule', 'remove', id, '--project', 'DB')).toMatch(/^removed: #/);
    expect(await cli('schedule', 'list', '--project', 'DB')).toBe('(DB has no schedules)');
  });

  it('removes repos and leaves the folder alone', async () => {
    expect(await cli('repo', 'remove', '~/decks', '--project', 'DB')).toContain('removed local:');
    expect(await cli('repo', 'remove', 'me/site', '--project', 'DB')).toContain('removed me/site');
    expect(await repos('DB')).toEqual([]);
    expect(existsSync(join(root, 'decks', '.git'))).toBe(true);
    expect(await fails('repo', 'remove', 'me/site', '--project', 'DB')).toMatch(/is not a repo of DB/);
  });

  it('creates a project and adds its repos in one command', async () => {
    const out = await cli('project', 'create', 'Site', '--key', 'web', '--repos', '~/decks,me/site');
    expect(out).toMatch(new RegExp(`^WEB  Site  ${s.base}/p/WEB\nadded: local: .*decks  \\[trunk\\]\n  note: Merging pushes[^\n]*\nadded: me/site  \\[develop\\]$`));
  });
});
