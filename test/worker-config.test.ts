import { mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadWorkerConfig, serverAppUrl, serverGithubAccount } from '../src/worker/config.ts';

describe('GitHub account per server', () => {
  it("uses the project's account, else the first one the server is allowed, else the worker's default", () => {
    expect(serverGithubAccount({ github_accounts: ['ey'] }, 'other')).toBe('other');
    expect(serverGithubAccount({ github_accounts: ['ey', 'personal'] }, null)).toBe('ey');
    expect(serverGithubAccount({ github_accounts: ['ey'] }, undefined)).toBe('ey');
    expect(serverGithubAccount({ github_accounts: null }, null)).toBeNull();
    expect(serverGithubAccount({ github_accounts: [] }, null)).toBeNull();
  });
});

describe('the address agents report to', () => {
  it("is the web address of the server that started the session", () => {
    expect(serverAppUrl('wss://dispatch.example.com/worker')).toBe('https://dispatch.example.com');
    expect(serverAppUrl('ws://192.0.2.1:3000/worker')).toBe('http://192.0.2.1:3000');
    expect(serverAppUrl('wss://example.com/dispatch/worker/')).toBe('https://example.com/dispatch');
  });
});

describe('worker config', () => {
  it("without a file, today's environment is a config with one server", () => {
    const cfg = loadWorkerConfig({ SERVER_WS_URL: 'ws://192.0.2.1:3000/worker', WORKER_TOKEN: 't0k', LOCAL_REPO_DIRS: '~/projects:/srv/repos', ASSISTANT_READ_DIRS: '~/notes', MAX_CONCURRENT_SESSIONS: '2' });
    expect(cfg).toEqual({
      max_concurrent: 2,
      servers: [{
        name: 'default', url: 'ws://192.0.2.1:3000/worker', token: 't0k',
        local_repo_dirs: [join(homedir(), 'projects'), '/srv/repos'], read_dirs: [join(homedir(), 'notes')],
        claude_accounts: null, github_accounts: null, releases: [],
        repo_env_dir: join(homedir(), '.config', 'dispatch', 'repo-env'),
      }],
    });
    expect(loadWorkerConfig({ WORKER_TOKEN: 'x' }).max_concurrent).toBe(3);
    expect(() => loadWorkerConfig({})).toThrow(/WORKER_TOKEN/);
  });

  it('reads several servers from WORKER_CONFIG, tokens inline or from a file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsp-wcfg-'));
    writeFileSync(join(dir, 'work.token'), 'dsw_work_secret\n');
    writeFileSync(join(dir, 'worker.json'), JSON.stringify({
      max_concurrent: 4,
      servers: [
        { name: 'home', url: 'wss://dispatch.example.com/worker', token: 'dsw_home', local_repo_dirs: ['~/projects'], read_dirs: [] },
        { name: 'work', url: 'wss://dispatch.work.example/worker', token_file: join(dir, 'work.token'), local_repo_dirs: ['/srv/work'], claude_accounts: ['work'], github_accounts: ['work'] },
      ],
    }));
    const cfg = loadWorkerConfig({ WORKER_CONFIG: join(dir, 'worker.json') });
    expect(cfg.max_concurrent).toBe(4);
    expect(cfg.servers.map((s) => [s.name, s.token, s.claude_accounts])).toEqual([['home', 'dsw_home', null], ['work', 'dsw_work_secret', ['work']]]);
    expect(cfg.servers[1].read_dirs).toEqual([]);
  });

  it('reads the command that updates a server, per server or from the environment (DISP-112)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsp-wcfg-'));
    writeFileSync(join(dir, 'worker.json'), JSON.stringify({
      servers: [
        { name: 'home', url: 'wss://dispatch.example.com/worker', token: 'a', server_update_command: '~/bin/deploy-dispatch.sh' },
        { name: 'work', url: 'wss://dispatch.work.example/worker', token: 'b' },
      ],
    }));
    // the environment's command is for the one server of the environment, never for a server of the file
    const cfg = loadWorkerConfig({ WORKER_CONFIG: join(dir, 'worker.json'), SERVER_UPDATE_COMMAND: 'other.sh' });
    expect(cfg.servers.map((s) => s.server_update_command)).toEqual(['~/bin/deploy-dispatch.sh', undefined]);
    expect(loadWorkerConfig({ WORKER_TOKEN: 'x', SERVER_UPDATE_COMMAND: ' ./deploy.sh ' }).servers[0].server_update_command).toBe('./deploy.sh');
    expect(loadWorkerConfig({ WORKER_TOKEN: 'x' }).servers[0].server_update_command).toBeUndefined();
  });

  it('refuses bad names, duplicate names and servers without a token', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsp-wcfg-'));
    const write = (o: unknown) => {
      writeFileSync(join(dir, 'w.json'), JSON.stringify(o));
      return () => loadWorkerConfig({ WORKER_CONFIG: join(dir, 'w.json') });
    };
    expect(write({ servers: [{ name: 'Home', url: 'ws://x', token: 't' }] })).toThrow(/name/);
    expect(write({ servers: [{ name: 'a', url: 'ws://x', token: 't' }, { name: 'a', url: 'ws://y', token: 't' }] })).toThrow(/twice/);
    expect(write({ servers: [{ name: 'a', url: 'ws://x' }] })).toThrow(/token/);
    expect(write({ servers: [] })).toThrow(/at least one/);
  });

  it('reads the releases a server may start, from the file or RELEASES', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsp-wcfg-'));
    writeFileSync(join(dir, 'w.json'), JSON.stringify({ servers: [{ name: 'a', url: 'ws://x', token: 't', releases: [
      { repo: 'me/app', label_prefix: 'rel:', command: './release.sh {version} --yes', notes: 'The credential is here.' },
      { repo: '~/projects/tool/', label_prefix: 'convert:', channels: [
        { name: 'beta', default: true, command: './release.sh {version} --commit {commit} --yes' }, { name: 'edge', pre: 'edge', labels: false, changelog: 'CHANGELOG-edge.md' }] },
    ] }, { name: 'b', url: 'ws://y', token: 't' }] }));
    const cfg = loadWorkerConfig({ WORKER_CONFIG: join(dir, 'w.json'), HOME: '/home/me' });
    expect(cfg.servers[0].releases).toEqual([
      { repo: 'me/app', label_prefix: 'rel:', command: './release.sh {version} --yes', notes: 'The credential is here.', channels: [] },
      { repo: '/home/me/projects/tool', label_prefix: 'convert:', command: null, notes: null, channels: [
        { name: 'beta', default: true, pre: null, labels: true, command: './release.sh {version} --commit {commit} --yes', changelog: null },
        { name: 'edge', default: false, pre: 'edge', labels: false, command: null, changelog: 'CHANGELOG-edge.md' },
      ] },
    ]);
    expect(cfg.servers[1].releases).toEqual([]);
    const env = loadWorkerConfig({ WORKER_TOKEN: 't', RELEASES: '[{"repo":"app"}]' });
    expect(env.servers[0].releases).toEqual([{ repo: 'app', label_prefix: 'rel:', command: null, notes: null, channels: [] }]);
    // a channel's pre-release name goes into a pattern: words only
    expect(() => loadWorkerConfig({ WORKER_TOKEN: 't', RELEASES: '[{"repo":"app","channels":[{"name":"edge","pre":"e.*"}]}]' })).toThrow();
    expect(() => loadWorkerConfig({ WORKER_TOKEN: 't', RELEASES: '[{"repo":"app","label_prefix":""}]' })).toThrow();
    // a release line's tag prefix and version file (DISP-309); the version file stays inside the repo
    const line = loadWorkerConfig({ WORKER_TOKEN: 't', RELEASES: '[{"repo":"me/server","label_prefix":"skill-rel:","tag_prefix":"skill-v","version_file":"skill/VERSION"}]' });
    expect(line.servers[0].releases[0]).toMatchObject({ tag_prefix: 'skill-v', version_file: 'skill/VERSION' });
    expect(() => loadWorkerConfig({ WORKER_TOKEN: 't', RELEASES: '[{"repo":"app","version_file":"../VERSION"}]' })).toThrow();
    expect(() => loadWorkerConfig({ WORKER_TOKEN: 't', RELEASES: '[{"repo":"app","tag_prefix":"a*"}]' })).toThrow();
  });
});
