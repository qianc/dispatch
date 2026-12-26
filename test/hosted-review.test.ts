import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_RUN_OPTIONS, type Repo, type RunOptions } from '../src/shared/types.ts';
import { startServer, OWNER } from './helpers.ts';
import { fakeGithub } from './github.ts';

const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: ENV, encoding: 'utf8' }).trim();

/**
 * A server with a hosted repo (one commit on main), a work session on it, and the session's branch
 * pushed into the server's repo, as a worker would. `gh` is a folder standing in for github.com.
 */
async function setup(opts: { upstream?: boolean; check?: string; options?: Partial<RunOptions>; startedBy?: string } = {}) {
  const gh = mkdtempSync(join(tmpdir(), 'dsp-hrgh-'));
  const upstream = join(gh, 'me', 'app.git');
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', upstream]);
  const s = await startServer({ DATA_DIR: mkdtempSync(join(tmpdir(), 'dsp-hrd-')), GITHUB_GIT_BASE: gh });
  await s.call('POST', '/projects', { key: 'HV', name: 'Hosted review' });
  const seed = mkdtempSync(join(tmpdir(), 'dsp-hrs-'));
  git(seed, 'init', '--quiet', '-b', 'main');
  writeFileSync(join(seed, 'a.txt'), 'one\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '--quiet', '-m', 'one');
  const p = s.ctx.store.projectByKey('HV')!;
  let repo: Repo = s.ctx.store.addRepo(p.id, { github_owner: 'hosted', github_name: 'app', default_branch: 'main', check_command: opts.check ?? null, kind: 'hosted', upstream_owner: opts.upstream ? 'me' : null, upstream_name: opts.upstream ? 'app' : null });
  await s.ctx.hosted.importFrom(repo, seed, {});
  repo = s.ctx.store.repo(repo.id)!;
  const item = (await s.call('POST', '/projects/HV/items', { title: 'Add b' })).data;
  const session = s.ctx.store.createSession({ started_by: opts.startedBy ?? OWNER, worker_id: s.ctx.store.defaultWorkerId(),
    project_id: p.id, kind: 'work', title: 'Add b', status: 'idle', force_plan: false, branch: 'dispatch/hv-1-add-b',
    initial_prompt: '', source_id: null, item_ids: [item.id], options: { ...DEFAULT_RUN_OPTIONS, ...opts.options },
  });
  // the worker's push of the session branch
  const w = mkdtempSync(join(tmpdir(), 'dsp-hrw-'));
  git(w, 'clone', '--quiet', s.ctx.hosted.dir(repo), '.');
  git(w, 'checkout', '--quiet', '-b', session.branch!);
  writeFileSync(join(w, 'b.txt'), 'two\n');
  git(w, 'add', '.');
  git(w, 'commit', '--quiet', '-m', 'Add b (HV-1)');
  git(w, 'push', '--quiet', 'origin', session.branch!);
  return { s, repo, session, item, upstream, w };
}

describe('review and merge of hosted repos in Dispatch', () => {
  it('shows the pushed branch for review and its diff, with no worker online', async () => {
    const { s, session } = await setup();
    try {
      const [row] = await s.ctx.github.syncSession(session);
      expect(row).toMatchObject({ number: -session.id, state: 'open', local: true, mergeable: true, head_ref: session.branch });
      const detail = (await s.call('GET', `/prs/${row.id}`)).data;
      expect(detail.files.map((f: { filename: string }) => f.filename)).toEqual(['b.txt']);
      expect(detail.base_ref).toBe('main');
      expect(s.ctx.hub.connected).toBe(false);
    } finally {
      await s.app.close();
    }
  });

  it('a branch the batch did not change is not offered for review when main was rewritten (DISP-33)', async () => {
    const { s, repo, session } = await setup();
    try {
      const bare = s.ctx.hosted.dir(repo);
      // a second session that changed nothing: its branch is the old main
      const s2 = s.ctx.store.createSession({ started_by: OWNER, worker_id: s.ctx.store.defaultWorkerId(), project_id: repo.project_id, kind: 'work', title: 'Nothing', status: 'idle', force_plan: false, branch: 'dispatch/hv-2-nothing', initial_prompt: '', source_id: null, item_ids: [], options: DEFAULT_RUN_OPTIONS });
      git(bare, 'branch', s2.branch!, 'main');
      // main rewritten: the same tree, a new SHA
      const rewritten = git(bare, 'commit-tree', 'main^{tree}', '-m', 'one, rewritten');
      git(bare, 'update-ref', 'refs/heads/main', rewritten);
      const st = await s.ctx.hosted.branchStatus(repo, s2.branch!);
      expect(st).toMatchObject({ exists: true, ahead: 1, behind: 1, merged: false, differs: false });
      expect(await s.ctx.github.syncSession(s2)).toEqual([]);
      // the session that did change something is still offered
      expect(await s.ctx.hosted.branchStatus(repo, session.branch!)).toMatchObject({ differs: true });
      expect(await s.ctx.github.syncSession(session)).toEqual([expect.objectContaining({ state: 'open', head_ref: session.branch })]);
    } finally {
      await s.app.close();
    }
  });

  it('auto-merge does not ask to update a branch whose tree main already has (DISP-33)', async () => {
    const { s, repo, session } = await setup({ options: { auto_merge: 'local', base_check: true } });
    try {
      s.ctx.store.updateSession(session.id, { status: 'running' }); // offered while the agent works
      const [row] = await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
      expect(row).toMatchObject({ state: 'open' });
      s.ctx.store.updateSession(session.id, { status: 'idle' });
      // main gets the same change another way: behind by one, but no diff
      const bare = s.ctx.hosted.dir(repo);
      git(bare, 'update-ref', 'refs/heads/main', git(bare, 'commit-tree', `${session.branch}^{tree}`, '-p', 'main', '-m', 'b, elsewhere'));
      expect(await s.ctx.hosted.branchStatus(repo, session.branch!)).toMatchObject({ behind: 1, differs: false });
      const asked: number[] = [];
      s.ctx.github.onBehind = (_s, _r, n) => asked.push(n);
      await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
      expect(asked).toEqual([]);
      expect(s.ctx.store.pr(row.id)).toMatchObject({ state: 'merged' });
    } finally {
      await s.app.close();
    }
  });

  it('merges on the server: the default branch gets the work, the items are done', async () => {
    const { s, repo, session, item } = await setup();
    try {
      const [row] = await s.ctx.github.syncSession(session);
      const r = await s.call('POST', `/prs/${row.id}/merge`, { how: 'local', method: 'squash' });
      expect(r.status).toBe(200);
      expect(r.data).toMatchObject({ ok: true, pr: { state: 'merged' } });
      expect((await s.ctx.hosted.readFile(repo, 'b.txt')).toString()).toBe('two\n');
      expect((await s.call('GET', `/items/${item.id}`)).data.status).toBe('done');
    } finally {
      await s.app.close();
    }
  });

  for (const [method, how] of [['squash', 'a squash merge'], ['merge', 'a merge commit']] as const) {
    it(`new commits after ${how} open the review again, as in local repos (DISP-319)`, async () => {
      const { s, session, w } = await setup();
      try {
        const [row] = await s.ctx.github.syncSession(session);
        expect((await s.call('POST', `/prs/${row.id}/merge`, { how: 'local', method })).data).toMatchObject({ ok: true });
        // the session is reopened and commits more on its branch
        writeFileSync(join(w, 'c.txt'), 'three\n');
        git(w, 'add', '.');
        git(w, 'commit', '--quiet', '-m', 'Add c (HV-1)');
        git(w, 'push', '--quiet', 'origin', session.branch!);
        const [again] = await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
        expect(again).toMatchObject({ id: row.id, state: 'open', head_sha: git(w, 'rev-parse', 'HEAD') });
      } finally {
        await s.app.close();
      }
    });

    it(`a branch with nothing new after ${how} stays merged (DISP-319)`, async () => {
      const { s, session } = await setup();
      try {
        const [row] = await s.ctx.github.syncSession(session);
        expect((await s.call('POST', `/prs/${row.id}/merge`, { how: 'local', method })).data).toMatchObject({ ok: true });
        expect(await s.ctx.github.syncSession(s.ctx.store.session(session.id)!)).toEqual([expect.objectContaining({ id: row.id, state: 'merged' })]);
        expect(s.ctx.store.prs({ session_id: session.id })).toHaveLength(1);
      } finally {
        await s.app.close();
      }
    });
  }

  describe('open again after a squash merge (DISP-327)', () => {
    /** The review was squashed into main, and the session commits `files` on its branch. */
    const again = async (files: Record<string, string>) => {
      const all = await setup();
      const { s, repo, session, w } = all;
      const bare = s.ctx.hosted.dir(repo);
      const sync = async () => (await s.ctx.github.syncSession(s.ctx.store.session(session.id)!))[0];
      const commit = async (more: Record<string, string>) => {
        for (const [path, text] of Object.entries(more)) writeFileSync(join(w, path), text);
        git(w, 'add', '.');
        git(w, 'commit', '--quiet', '-m', 'More (HV-1)');
        git(w, 'push', '--quiet', '--force', 'origin', session.branch!);
        return sync();
      };
      const merge = async (id: number) => (await s.call('POST', `/prs/${id}/merge`, { how: 'local', method: 'squash' })).data;
      const shown = async (id: number) => ((await s.call('GET', `/prs/${id}`)).data.files as { filename: string; patch: string }[]).map((f) => [f.filename, f.patch.split('\n').filter((l) => /^[+-]/.test(l)).join(' ')]);
      const first = await sync();
      expect(await merge(first.id)).toMatchObject({ ok: true });
      const row = await commit(files);
      expect(row).toMatchObject({ id: first.id, state: 'open' });
      return { ...all, bare, sync, commit, merge, shown, row, main: (path: string) => git(bare, 'show', `main:${path}`) };
    };

    it('shows only what is new, also once that is merged', async () => {
      const t = await again({ 'c.txt': 'three\n' });
      try {
        expect(await t.shown(t.row.id)).toEqual([['c.txt', '+three']]);
        expect(await t.merge(t.row.id)).toMatchObject({ ok: true });
        expect(await t.shown(t.row.id)).toEqual([['c.txt', '+three']]);
        // and once more
        const row = await t.commit({ 'd.txt': 'four\n' });
        expect(row.state).toBe('open');
        expect(await t.shown(row.id)).toEqual([['d.txt', '+four']]);
      } finally { await t.s.app.close(); }
    });

    it('a change of what was merged is no conflict', async () => {
      const t = await again({ 'b.txt': 'two, better\n' });
      try {
        expect(t.row.mergeable).toBe(true);
        expect(await t.shown(t.row.id)).toEqual([['b.txt', '-two +two, better']]);
        expect(await t.merge(t.row.id)).toMatchObject({ ok: true });
        expect(t.main('b.txt')).toBe('two, better');
      } finally { await t.s.app.close(); }
    });

    it('what main changed since stays, and is a conflict where the branch changed it too', async () => {
      const t = await again({ 'c.txt': 'three\n' });
      try {
        const m = mkdtempSync(join(tmpdir(), 'dsp-hrm-'));
        git(m, 'clone', '--quiet', t.bare, '.');
        const onMain = (path: string, text: string) => {
          writeFileSync(join(m, path), text);
          git(m, 'add', '.');
          git(m, 'commit', '--quiet', '-m', 'On main');
          git(t.bare, 'fetch', '--quiet', m, 'HEAD:main');
        };
        onMain('b.txt', 'two on main\n');
        expect(await t.sync()).toMatchObject({ mergeable: true });
        expect(await t.shown(t.row.id)).toEqual([['c.txt', '+three']]);
        expect(await t.commit({ 'b.txt': 'two on the branch\n' })).toMatchObject({ mergeable: false });
        expect(await t.merge(t.row.id)).toMatchObject({ ok: false });
        expect(t.main('b.txt')).toBe('two on main');
      } finally { await t.s.app.close(); }
    });

    it('a merge that is not in main any more does not count: all of the branch is shown and merged', async () => {
      const t = await again({ 'c.txt': 'three\n' });
      try {
        git(t.bare, 'update-ref', 'refs/heads/main', git(t.bare, 'rev-parse', 'main^'));
        const row = await t.sync();
        expect((await t.shown(row.id)).map(([path]) => path)).toEqual(['b.txt', 'c.txt']);
        expect(await t.merge(row.id)).toMatchObject({ ok: true });
        expect([t.main('b.txt'), t.main('c.txt')]).toEqual(['two', 'three']);
      } finally { await t.s.app.close(); }
    });

    it('main merged into the branch: as any review', async () => {
      const t = await again({ 'c.txt': 'three\n' });
      try {
        git(t.w, 'fetch', '--quiet', 'origin', 'main');
        git(t.w, 'merge', '--quiet', '--no-edit', 'FETCH_HEAD');
        const row = await t.commit({ 'd.txt': 'four\n' });
        expect((await t.shown(row.id)).map(([path]) => path)).toEqual(['c.txt', 'd.txt']);
      } finally { await t.s.app.close(); }
    });
  });

  it('a squash merge names the items in its message, not the branch (DISP-248)', async () => {
    const { s, repo, session } = await setup();
    try {
      const [row] = await s.ctx.github.syncSession(session);
      expect((await s.call('POST', `/prs/${row.id}/merge`, { how: 'local', method: 'squash' })).status).toBe(200);
      expect(git(s.ctx.hosted.dir(repo), 'log', '-1', '--format=%s', 'main')).toBe('Merge HV-1: Add b');
    } finally {
      await s.app.close();
    }
  });

  it('a branch fast-forwarded into main by hand is merged, and its page still shows its files (DISP-248)', async () => {
    const { s, repo, session, item, w } = await setup();
    try {
      const [row] = await s.ctx.github.syncSession(session);
      const bare = s.ctx.hosted.dir(repo);
      git(bare, 'update-ref', 'refs/heads/main', git(bare, 'rev-parse', session.branch!));
      git(w, 'push', '--quiet', 'origin', '--delete', session.branch!);
      const [merged] = await s.ctx.github.syncSession(session);
      expect(merged).toMatchObject({ id: row.id, state: 'merged' });
      expect((await s.call('GET', `/items/${item.id}`)).data.status).toBe('done');
      const detail = (await s.call('GET', `/prs/${row.id}`)).data;
      expect(detail.files.map((f: { filename: string }) => f.filename)).toEqual(['b.txt']);
    } finally {
      await s.app.close();
    }
  });

  it('a review whose branch was deleted unmerged is closed, not open for good (DISP-248)', async () => {
    const { s, session, item, w } = await setup();
    try {
      await s.call('PATCH', `/items/${item.id}`, { status: 'in_progress' });
      await s.ctx.github.syncSession(session);
      expect((await s.call('GET', `/items/${item.id}`)).data.status).toBe('in_review');
      git(w, 'push', '--quiet', 'origin', '--delete', session.branch!);
      const [row] = await s.ctx.github.syncSession(session);
      expect(row.state).toBe('closed');
      expect((await s.call('GET', `/items/${item.id}`)).data.status).toBe('todo');
    } finally {
      await s.app.close();
    }
  });

  it('one PR merged and the other closed after it: the items are done (DISP-241)', async () => {
    const { s, session, item, w } = await setup();
    try {
      await s.call('PATCH', `/items/${item.id}`, { status: 'in_progress' });
      await s.ctx.github.syncSession(session);
      // the session's other repo: its review merged while this one was still open
      const other = s.ctx.store.addRepo(session.project_id!, { github_owner: 'hosted', github_name: 'other', default_branch: 'main', check_command: null, kind: 'hosted' });
      s.ctx.store.upsertPr({ session_id: session.id, repo_id: other.id, number: -session.id, url: '', title: 'Add b', state: 'merged', mergeable: true, mergeable_state: 'clean', head_ref: session.branch!, head_sha: null });
      expect((await s.call('GET', `/items/${item.id}`)).data.status).toBe('in_review');
      git(w, 'push', '--quiet', 'origin', '--delete', session.branch!); // this one is dropped
      await s.ctx.github.syncSession(session);
      expect((await s.call('GET', `/items/${item.id}`)).data.status).toBe('done');
    } finally {
      await s.app.close();
    }
  });

  it('an idle session with no open PR and nothing new for 14 days is not polled (DISP-241)', async () => {
    const { s, session } = await setup();
    try {
      const sync = vi.spyOn(s.ctx.github, 'syncSession');
      await s.ctx.github.syncAll();
      expect(sync).toHaveBeenCalledTimes(1); // open review, recent
      const old = new Date(Date.now() - 15 * 86400_000).toISOString();
      s.ctx.store.db.run('UPDATE sessions SET updated_at = ? WHERE id = ?', old, session.id);
      await s.ctx.github.syncAll();
      expect(sync).toHaveBeenCalledTimes(2); // its review is still open
      s.ctx.store.db.run("UPDATE pull_requests SET state = 'merged' WHERE session_id = ?", session.id);
      await s.ctx.github.syncAll();
      expect(sync).toHaveBeenCalledTimes(2);
    } finally {
      await s.app.close();
    }
  });

  it('with a check command, the merge goes to the session worker (which runs the check)', async () => {
    const { s, session } = await setup({ check: 'npm test' });
    try {
      const [row] = await s.ctx.github.syncSession(session);
      const asked: string[] = [];
      s.ctx.hub.cmd = (async (_w: unknown, cmd: { c: string }) => { asked.push(cmd.c); return { ok: false, output: 'Check failed (npm test)' }; }) as typeof s.ctx.hub.cmd;
      const r = await s.call('POST', `/prs/${row.id}/merge`, { how: 'local', method: 'merge' });
      expect(asked).toEqual(['merge_local']);
      expect(r.data).toMatchObject({ ok: false, output: 'Check failed (npm test)' });
    } finally {
      await s.app.close();
    }
  });

  it('while the check and merge run, the inbox shows the session as merging, not waiting on you (DISP-31)', async () => {
    const { s, session } = await setup({ check: 'npm test' });
    try {
      const [row] = await s.ctx.github.syncSession(session);
      expect((await s.call('GET', '/inbox')).data.idle[0].attention.kind).toBe('review');
      let during: string | undefined;
      s.ctx.hub.cmd = (async () => {
        during = (await s.call('GET', '/inbox')).data.idle[0].attention.kind;
        return { ok: false, output: 'Check failed (npm test)' };
      }) as typeof s.ctx.hub.cmd;
      await s.call('POST', `/prs/${row.id}/merge`, { how: 'local', method: 'merge' });
      expect(during).toBe('merging');
      expect((await s.call('GET', '/inbox')).data.idle[0].attention.kind).toBe('review');
    } finally {
      await s.app.close();
    }
  });

  it('shows the running check\'s progress in the session, and estimates the next run from this one (DISP-5)', async () => {
    const { s, session } = await setup({ check: 'npm test' });
    try {
      const [row] = await s.ctx.github.syncSession(session);
      const live: unknown[] = [];
      s.ctx.bus.on((e) => e.t === 'check' && live.push(e.checks));
      const progress = (units: number, elapsed_ms: number) => ({ stage: 'vitest run', current: `test/${units}.test.ts`, passed: units * 2, failed: 0, skipped: 0, units, total: null, elapsed_ms });
      let during: any;
      s.ctx.hub.cmd = (async (_w: unknown, _cmd: unknown, _t: unknown, onProgress?: (d: unknown) => void) => {
        onProgress!(progress(1, 1000));
        onProgress!(progress(2, 2000));
        during = (await s.call('GET', `/sessions/${session.id}`)).data.checks;
        return { ok: false, output: 'Check failed (npm test)', check: { ok: true, duration_ms: 4000, units: 4 } };
      }) as typeof s.ctx.hub.cmd;
      await s.call('POST', `/prs/${row.id}/merge`, { how: 'local', method: 'merge' });
      expect(during).toEqual([expect.objectContaining({ session_id: session.id, pr_id: row.id, repo: 'app', command: 'npm test', expected: null, progress: progress(2, 2000) })]);
      expect(live.at(-1)).toEqual([]); // the view goes away when the check is over
      expect((await s.call('GET', `/sessions/${session.id}`)).data.checks).toEqual([]);
      // the next run knows how long it takes
      s.ctx.hub.cmd = (async (_w: unknown, _cmd: unknown, _t: unknown, onProgress?: (d: unknown) => void) => {
        onProgress!(progress(1, 1000));
        during = s.ctx.github.checks.of(session.id);
        return { ok: false, output: 'Check failed (npm test)' };
      }) as typeof s.ctx.hub.cmd;
      await s.call('POST', `/prs/${row.id}/merge`, { how: 'local', method: 'merge' });
      expect(during[0].expected).toEqual({ duration_ms: 4000, units: 4 });
    } finally {
      await s.app.close();
    }
  });

  it('pushes the merged default branch to the upstream; a failed push is told once', async () => {
    const { s, repo, session, upstream } = await setup({ upstream: true });
    try {
      const [row] = await s.ctx.github.syncSession(session);
      await s.call('POST', `/prs/${row.id}/merge`, { how: 'local', method: 'merge' });
      expect(git(upstream, 'rev-parse', 'refs/heads/main')).toBe(git(s.ctx.hosted.dir(repo), 'rev-parse', 'refs/heads/main'));
      // the upstream disappears: the next merge is still done here, and the owner hears about the push
      execFileSync('rm', ['-rf', upstream]);
      const s2 = s.ctx.store.createSession({ started_by: OWNER, worker_id: s.ctx.store.defaultWorkerId(), project_id: repo.project_id, kind: 'work', title: 'More', status: 'idle', force_plan: false, branch: 'dispatch/hv-2-more', initial_prompt: '', source_id: null, item_ids: [], options: DEFAULT_RUN_OPTIONS });
      const w = mkdtempSync(join(tmpdir(), 'dsp-hrw2-'));
      git(w, 'clone', '--quiet', s.ctx.hosted.dir(repo), '.');
      git(w, 'checkout', '--quiet', '-b', s2.branch!);
      writeFileSync(join(w, 'c.txt'), 'c\n');
      git(w, 'add', '.');
      git(w, 'commit', '--quiet', '-m', 'c');
      git(w, 'push', '--quiet', 'origin', s2.branch!);
      const [row2] = await s.ctx.github.syncSession(s2);
      const r = await s.call('POST', `/prs/${row2.id}/merge`, { how: 'local', method: 'merge' });
      expect(r.data).toMatchObject({ ok: true });
      expect((await s.ctx.hosted.readFile(repo, 'c.txt')).toString()).toBe('c\n');
      expect(s.ctx.notifier.sent.filter((n) => n.title.includes('not pushed to GitHub'))).toHaveLength(1);
    } finally {
      await s.app.close();
    }
  });

  it('refusals of a move to GitHub are 404 and 400, not 500 (DISP-116)', async () => {
    const { s, session } = await setup(); // no upstream linked
    try {
      const [row] = await s.ctx.github.syncSession(session);
      const unknown = await s.call('POST', '/prs/99999/github-pr');
      expect(unknown.status).toBe(404);
      expect(unknown.data).toMatchObject({ error: 'Unknown PR' });
      const unlinked = await s.call('POST', `/prs/${row.id}/github-pr`);
      expect(unlinked.status).toBe(400);
      expect(unlinked.data.error).toContain('has no GitHub repo to open a PR on');
      s.ctx.store.upsertPr({ session_id: session.id, repo_id: row.repo_id, number: row.number, url: row.url, title: row.title, state: 'closed', mergeable: row.mergeable, mergeable_state: row.mergeable_state, head_ref: row.head_ref, head_sha: row.head_sha });
      const closed = await s.call('POST', `/prs/${row.id}/github-pr`);
      expect(closed.status).toBe(400);
      expect(closed.data).toMatchObject({ error: 'Only an open review of a hosted repo can move to GitHub.' });
    } finally {
      await s.app.close();
    }
  });

  it('opens a PR on the upstream instead; merged there, it comes back into the hosted repo', async () => {
    const { s, repo, session, upstream, w } = await setup({ upstream: true });
    try {
      // the upstream starts like the hosted repo
      await s.ctx.hosted.pushUpstream(repo, upstream, ['refs/heads/main'], {});
      let merged = false;
      const created: unknown[] = [];
      const pr = () => ({ number: 12, html_url: 'https://github.com/me/app/pull/12', title: 'Add b', state: merged ? 'closed' : 'open', merged_at: merged ? 'now' : null, mergeable: true, mergeable_state: 'clean', head: { ref: session.branch, sha: 'x' }, base: { ref: 'main' }, body: '' });
      fakeGithub(s.ctx, {
        pulls: {
          create: async (a: unknown) => { created.push(a); return { data: pr() }; },
          get: async () => ({ data: pr() }),
          list: async () => ({ data: created.length ? [pr()] : [] }),
        },
        checks: { listForRef: async () => ({ data: { check_runs: [] } }) },
        repos: { compareCommits: async () => ({ data: { behind_by: 0 } }) },
      });
      const [row] = await s.ctx.github.syncSession(session);
      const r = await s.call('POST', `/prs/${row.id}/github-pr`);
      expect(r.status).toBe(200);
      expect(created).toEqual([expect.objectContaining({ owner: 'me', repo: 'app', head: session.branch, base: 'main' })]);
      expect(git(upstream, 'branch', '--list')).toContain(session.branch);
      expect(r.data).toMatchObject({ number: 12, local: false });
      expect(s.ctx.store.pr(row.id)!.state).toBe('closed'); // the review in Dispatch gave way to the PR

      // merged on GitHub: simulate GitHub's merge in the upstream, then sync
      const u = mkdtempSync(join(tmpdir(), 'dsp-hru-'));
      git(u, 'clone', '--quiet', upstream, '.');
      git(u, 'merge', '--quiet', '--no-ff', '-m', 'Merge PR 12', `origin/${session.branch}`);
      git(u, 'push', '--quiet', 'origin', 'main');
      merged = true;
      await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
      expect((await s.ctx.hosted.readFile(repo, 'b.txt')).toString()).toBe('two\n');
      expect(s.ctx.store.prs({ session_id: session.id }).find((p) => p.number === 12)?.state).toBe('merged');

      // new commits after that: the review in Dispatch stays closed, it moved to GitHub (DISP-319)
      writeFileSync(join(w, 'c.txt'), 'three\n');
      git(w, 'add', '.');
      git(w, 'commit', '--quiet', '-m', 'Add c (HV-1)');
      git(w, 'push', '--quiet', 'origin', session.branch!);
      await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
      expect(s.ctx.store.pr(row.id)!.state).toBe('closed');
    } finally {
      await s.app.close();
    }
  });

  it('auto-merge of an upstream PR in a repo with a generate command merges here, pushes upstream, and deploys once (DISP-207)', async () => {
    const { s, repo, session, upstream } = await setup({ upstream: true, options: { auto_merge: 'local' } });
    try {
      s.ctx.store.updateRepo(repo.id, { generate_command: 'npm run gen', deploy_command: 'npm run deploy' });
      await s.ctx.hosted.pushUpstream(repo, upstream, ['refs/heads/main'], {});
      const bare = s.ctx.hosted.dir(repo);
      const head = git(bare, 'rev-parse', `refs/heads/${session.branch}`);
      // GitHub closes the PR as merged once its head is on the upstream's main
      const merged = () => { try { git(upstream, 'merge-base', '--is-ancestor', head, 'refs/heads/main'); return true; } catch { return false; } };
      const pr = () => ({ number: 12, html_url: 'https://github.com/me/app/pull/12', title: 'Add b', state: merged() ? 'closed' : 'open', merged_at: merged() ? 'now' : null, mergeable: true, mergeable_state: 'clean', head: { ref: session.branch, sha: head }, base: { ref: 'main' }, body: '' });
      let opened = false;
      fakeGithub(s.ctx, {
        pulls: {
          create: async () => { opened = true; return { data: pr() }; },
          get: async () => ({ data: pr() }),
          list: async () => ({ data: opened ? [pr()] : [] }),
        },
        checks: { listForRef: async () => ({ data: { check_runs: [] } }) },
        repos: { compareCommits: async () => ({ data: { behind_by: 0 } }) },
      });
      // the worker's merge: into the hosted repo's main
      const worker: string[] = [];
      s.ctx.hub.cmd = (async (w: number, cmd: { c: string; branch: string }) => {
        worker.push(cmd.c);
        const m = mkdtempSync(join(tmpdir(), 'dsp-hrm-'));
        git(m, 'clone', '--quiet', bare, '.');
        git(m, 'merge', '--quiet', '--no-ff', '-m', 'merge', `origin/${cmd.branch}`);
        // as routes/git.ts lets it through: main moves only during the server's merge job on this worker (DISP-224)
        const allow = s.ctx.hosted.mayPushDefault(repo, w) ? { DISPATCH_ALLOW_DEFAULT: '1' } : {};
        execFileSync('git', ['push', '--quiet', 'origin', 'main'], { cwd: m, env: { ...ENV, ...allow } });
        return { ok: true };
      }) as typeof s.ctx.hub.cmd;
      const deploys: unknown[] = [];
      s.ctx.hub.send = ((_w: unknown, m: { t: string }) => { if (m.t === 'deploy') deploys.push(m); return true; }) as typeof s.ctx.hub.send;

      // the review moves to GitHub while the agent still works (else it would be merged here first)
      s.ctx.store.updateSession(session.id, { status: 'running' });
      const [row] = await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
      expect((await s.call('POST', `/prs/${row.id}/github-pr`)).status).toBe(200);
      expect(worker).toEqual([]);
      s.ctx.store.updateSession(session.id, { status: 'idle' });
      for (let i = 0; i < 3; i++) await s.ctx.github.syncSession(s.ctx.store.session(session.id)!); // the poller
      expect(worker).toEqual(['merge_local']);
      expect(git(upstream, 'rev-parse', 'refs/heads/main')).toBe(git(bare, 'rev-parse', 'refs/heads/main'));
      expect(s.ctx.store.prs({ session_id: session.id }).find((p) => p.number === 12)?.state).toBe('merged');
      expect(deploys).toHaveLength(1);
    } finally {
      await s.app.close();
    }
  });
});

describe('a merge takes the commit that was reviewed (DISP-232)', () => {
  it('a hosted review whose branch moved on after it was opened is refused (409), and main stays', async () => {
    const { s, repo, session, w } = await setup();
    try {
      const [row] = await s.ctx.github.syncSession(session);
      const reviewed = row.head_sha!;
      // the agent's next turn pushes another commit within the poll window
      writeFileSync(join(w, 'c.txt'), 'unreviewed\n');
      git(w, 'add', '.');
      git(w, 'commit', '--quiet', '-m', 'later');
      git(w, 'push', '--quiet', 'origin', session.branch!);
      const bare = s.ctx.hosted.dir(repo);
      const main = git(bare, 'rev-parse', 'refs/heads/main');
      const r = await s.call('POST', `/prs/${row.id}/merge`, { how: 'local', method: 'merge', sha: reviewed });
      expect(r.status).toBe(409);
      expect(git(bare, 'rev-parse', 'refs/heads/main')).toBe(main);
      expect(s.ctx.store.pr(row.id)!.state).toBe('open');
      // once the page shows the new head, it merges
      const [now] = await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
      expect(now.head_sha).not.toBe(reviewed);
      expect((await s.call('POST', `/prs/${row.id}/merge`, { how: 'local', method: 'merge', sha: now.head_sha })).status).toBe(200);
      expect((await s.ctx.hosted.readFile(repo, 'c.txt')).toString()).toBe('unreviewed\n');
    } finally {
      await s.app.close();
    }
  });

  it('a merge on the worker gets the reviewed commit, and a moved branch is refused (409)', async () => {
    const { s, session } = await setup({ check: 'npm test' });
    try {
      const [row] = await s.ctx.github.syncSession(session);
      const sent: { c: string; sha?: string }[] = [];
      s.ctx.hub.cmd = (async (_w: unknown, cmd: { c: string; sha?: string }) => {
        sent.push(cmd);
        return { ok: false, moved: true, output: 'moved' };
      }) as typeof s.ctx.hub.cmd;
      const r = await s.call('POST', `/prs/${row.id}/merge`, { how: 'local', method: 'merge', sha: row.head_sha });
      expect(r.status).toBe(409);
      expect(sent).toEqual([expect.objectContaining({ c: 'merge_local', sha: row.head_sha })]);
      expect(s.ctx.store.pr(row.id)!.state).toBe('open');
    } finally {
      await s.app.close();
    }
  });
});

describe('auto-merge safety in hosted repos', () => {
  it('nothing merges or deploys for a starter taken off AUTH_USERS (DISP-226)', async () => {
    const { s, repo, session } = await setup({ startedBy: 'bob', options: { auto_merge: 'local' } });
    try {
      s.ctx.store.updateRepo(repo.id, { deploy_command: 'npm run deploy' });
      const sent: string[] = [];
      s.ctx.hub.send = ((_w: unknown, m: { t: string }) => { sent.push(m.t); return true; }) as typeof s.ctx.hub.send;
      const main = git(s.ctx.hosted.dir(repo), 'rev-parse', 'refs/heads/main');
      s.ctx.cfg.authUsers = [OWNER]; // the owner takes bob off the list
      const [row] = await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
      expect(row.state).toBe('open');
      expect(git(s.ctx.hosted.dir(repo), 'rev-parse', 'refs/heads/main')).toBe(main);
      expect(sent).not.toContain('deploy');
      expect(s.ctx.store.pr(row.id)!.blocked).toMatch(/bob may no longer use this install/);
      // back on the list: the next sync merges
      s.ctx.cfg.authUsers = [OWNER, 'bob'];
      await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
      expect(s.ctx.store.pr(row.id)!.state).toBe('merged');
      expect(sent).toContain('deploy');
    } finally {
      await s.app.close();
    }
  });

  it('a failed merge on the worker is tried once per head, not at every poll (DISP-233)', async () => {
    const { s, session, w } = await setup({ check: 'npm test', options: { auto_merge: 'local' } });
    try {
      let runs = 0;
      s.ctx.hub.cmd = (async (_w: unknown, cmd: { c: string }) => {
        if (cmd.c === 'merge_local') runs++;
        return { ok: false, output: '1 test failed' };
      }) as typeof s.ctx.hub.cmd;
      for (let i = 0; i < 3; i++) await s.ctx.github.syncSession(s.ctx.store.session(session.id)!); // the poller
      expect(runs).toBe(1);
      const pr = s.ctx.store.prs({ session_id: session.id })[0];
      expect(pr.blocked).toBe('local merge failed: 1 test failed');
      expect(s.ctx.notifier.sent.filter((n) => n.body.includes('1 test failed'))).toHaveLength(1);
      // the agent pushes a fix: the new head is tried
      writeFileSync(join(w, 'b.txt'), 'three\n');
      git(w, 'commit', '--quiet', '-am', 'fix');
      git(w, 'push', '--quiet', 'origin', session.branch!);
      for (let i = 0; i < 2; i++) await s.ctx.github.syncSession(s.ctx.store.session(session.id)!);
      expect(runs).toBe(2);
      // the owner merges by hand: not held back by the remembered failure
      await s.ctx.github.merge(pr.id, 'local', 'merge');
      expect(runs).toBe(3);
    } finally {
      await s.app.close();
    }
  });
});

describe('hosted repos elsewhere in the app', () => {
  it('a squash keeps the commit it merged, also one pushed since the last look: the branch is cleaned up (DISP-318)', async () => {
    const { s, repo, session, w } = await setup();
    try {
      const [row] = await s.ctx.github.syncSession(session);
      writeFileSync(join(w, 'c.txt'), 'three\n');
      git(w, 'add', '.');
      git(w, 'commit', '--quiet', '-m', 'one more');
      git(w, 'push', '--quiet', 'origin', session.branch!);
      const head = git(w, 'rev-parse', 'HEAD');
      expect(row.head_sha).not.toBe(head);
      await s.call('POST', `/prs/${row.id}/merge`, { how: 'local', method: 'squash' });
      expect(s.ctx.store.pr(row.id)).toMatchObject({ state: 'merged', head_sha: head });
      expect(await s.ctx.github.deleteRemoteBranch(repo, session.branch!, session, [head])).toBe('deleted');
    } finally {
      await s.app.close();
    }
  });

  it('repo file links read from the server, and merged branches are deleted there', async () => {
    const { s, repo, session } = await setup();
    try {
      const r = await fetch(`${s.base}/api/projects/HV/file?path=a.txt`);
      expect(r.status).toBe(200);
      expect(await r.text()).toBe('one\n');
      const [row] = await s.ctx.github.syncSession(session);
      await s.call('POST', `/prs/${row.id}/merge`, { how: 'local', method: 'merge' });
      expect(await s.ctx.github.deleteRemoteBranch(repo, session.branch!, session, [])).toBe('deleted');
      expect(await s.ctx.hosted.branchStatus(repo, session.branch!)).toMatchObject({ exists: false });
    } finally {
      await s.app.close();
    }
  });
});
