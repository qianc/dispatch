import type { ChildProcess } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Session } from '../src/shared/types.ts';
import { startServer, startWorker, stopWorker, waitFor } from './helpers.ts';

// DISP-282: a repo whose default branch requires signed commits gets no session on a worker that cannot sign there.
describe('sessions on repos that require signed commits', () => {
  let s: Awaited<ReturnType<typeof startServer>>;
  let worker: ChildProcess;

  beforeAll(async () => {
    s = await startServer();
    worker = startWorker(s.port);
    await waitFor(() => s.ctx.hub.connected, 'worker');
    await s.call('POST', '/projects', { key: 'SG', name: 'Signed' });
    await s.call('POST', '/projects/SG/repos', { github_owner: 'me', github_name: 'signed' });
    s.ctx.github.requiresSignatures = () => ({ value: true, ask: Promise.resolve(true) });
  });
  afterAll(async () => {
    await stopWorker(worker);
    await s.app.close();
  });

  it('waits with the reason while the worker cannot sign, and starts with the repo marked once it can', async () => {
    const facts = s.ctx.hub.link(s.ctx.hub.connectedIds()[0])!.facts!;
    facts.signing = [{ repo: 'me/signed', ok: false, detail: 'no user.signingkey' }];
    const sent: unknown[] = [];
    const orig = s.ctx.hub.send.bind(s.ctx.hub);
    s.ctx.hub.send = (w, m) => { sent.push(m); return orig(w, m); };
    const b = (await s.call('POST', '/projects/SG/batches', { prompt: 'go' })).data as Session;
    const held = (await s.call('GET', `/sessions/${b.id}`)).data.session as Session;
    expect(held.status).toBe('queued');
    expect(held.waiting_reason).toContain('cannot sign commits for me/signed (no user.signingkey)');
    facts.signing = [{ repo: 'me/signed', ok: true, detail: 'ssh' }];
    s.ctx.sessions.dispatch();
    await waitFor(() => sent.some((m) => (m as { t: string }).t === 'start'), 'start sent');
    expect(sent).toContainEqual(expect.objectContaining({ t: 'start', spec: expect.objectContaining({ signed_repos: ['me/signed'] }) }));
    s.ctx.hub.send = orig;
  });
});
