import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startServer } from './helpers.ts';
import { setup, type Setup } from './orchestrator-helpers.ts';

// DISP-275: a session gives back an item it could not work on, so another session can take it
describe('release_from_batch', () => {
  let s: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => {
    s = await startServer();
    await s.call('POST', '/projects', { key: 'RFB', name: 'Release' });
    await s.call('POST', '/projects/RFB/repos', { github_owner: 'me', github_name: 'rfb' });
  });
  afterAll(() => s.app.close());

  const item = async (title: string, status = 'todo') => (await s.call('POST', '/projects/RFB/items', { title, status })).data as { id: number; key: string };
  const status = async (id: number) => (await s.call('GET', `/items/${id}`)).data.status;

  it('takes the item out of the batch, gives back its old status, and leaves the reason', async () => {
    const a = await item('Blocked one', 'backlog');
    const b = await item('Keep this');
    const work = (await s.call('POST', '/projects/RFB/batches', { item_ids: [a.id, b.id] })).data;
    expect(await status(a.id)).toBe('in_progress');
    const res = await s.ctx.sessions.rpc(work.id, 'release_from_batch', { key: a.key, reason: 'Waits for the ACME 2.0 release.' });
    expect(res).toEqual({ released: a.key, status: 'backlog', batch: [b.key] });
    expect(s.ctx.store.session(work.id)!.item_ids).toEqual([b.id]);
    expect(await status(a.id)).toBe('backlog');
    expect(s.ctx.store.comments(a.id).map((c) => c.body_md)).toEqual([`Released from session #${work.id}: Waits for the ACME 2.0 release.`]);
    // free for a new batch, without a change in the app
    expect(s.ctx.sessions.movedOn(s.ctx.store.item(a.id)!, true)).toBe(false);
    const next = (await s.call('POST', '/projects/RFB/batches', { item_ids: [a.id] })).data;
    expect(s.ctx.store.session(next.id)!.item_ids).toEqual([a.id]);
  });

  // DISP-290
  it('puts the item on hold or in the backlog when the agent says so', async () => {
    const a = await item('Needs a decision');
    const work = (await s.call('POST', '/projects/RFB/batches', { item_ids: [a.id] })).data;
    await expect(s.ctx.sessions.rpc(work.id, 'release_from_batch', { key: a.key, reason: 'x', status: 'done' })).rejects.toThrow(/backlog, todo, hold/);
    expect(await s.ctx.sessions.rpc(work.id, 'release_from_batch', { key: a.key, reason: 'Which provider?', status: 'hold' })).toMatchObject({ status: 'hold' });
    expect(await status(a.id)).toBe('hold');
  });

  it('an item added later goes back to its own status; one already worked on goes to todo', async () => {
    const a = await item('Start');
    const held = await item('On hold', 'hold');
    const work = (await s.call('POST', '/projects/RFB/batches', { item_ids: [a.id] })).data;
    await s.ctx.sessions.rpc(work.id, 'add_to_batch', { keys: [held.key] });
    await s.ctx.sessions.rpc(work.id, 'release_from_batch', { key: held.key, reason: 'x' });
    expect(await status(held.id)).toBe('hold');
    // a retry takes the item while it is in progress: there is no older status to give back
    const retry = s.ctx.store.createSession({ ...s.ctx.store.session(work.id)!, status: 'queued', worker_id: s.ctx.store.defaultWorkerId(), retry_of: work.id });
    await s.ctx.sessions.rpc(retry.id, 'release_from_batch', { key: a.key, reason: 'x' });
    expect(await status(a.id)).toBe('todo');
  });

  it('refuses an item outside its batch, a closed one, no reason, and a session without a batch', async () => {
    const a = await item('Mine');
    const other = await item('Not mine');
    const work = (await s.call('POST', '/projects/RFB/batches', { item_ids: [a.id] })).data;
    const release = (key: string, reason = 'blocked', id = work.id) => s.ctx.sessions.rpc(id, 'release_from_batch', { key, reason });
    await expect(release(other.key)).rejects.toThrow(`${other.key} is not in the batch of session #${work.id}.`);
    expect(await status(other.id)).toBe('todo');
    await expect(release(a.key, ' ')).rejects.toThrow(/Give the reason/);
    await s.call('PATCH', `/items/${a.id}`, { status: 'done' });
    await expect(release(a.key)).rejects.toThrow(`${a.key} is done: a closed item is not released.`);
    expect(s.ctx.store.session(work.id)!.item_ids).toEqual([a.id]);
    const planner = s.ctx.store.createSession({ ...s.ctx.store.session(work.id)!, kind: 'planner', worker_id: s.ctx.store.defaultWorkerId(), item_ids: [] });
    await expect(release(a.key, 'x', planner.id)).rejects.toThrow(/Only a work session has a batch/);
  });
});

describe('release_from_batch by an orchestrator', () => {
  let t: Setup;
  beforeEach(async () => { t = await setup(); });
  afterEach(() => t.s.app.close());

  it('releases an item of a step batch that stopped, not of one that runs', async () => {
    const p = await t.approved();
    const child = await t.startStep(p.id, p.first.id);
    t.status(child, 'running');
    await expect(t.rpc(p.id, 'release_from_batch', { key: p.a.key, reason: 'plan canceled' })).rejects.toThrow(`Session #${child} still runs with ${p.a.key}`);
    await expect(t.rpc(p.id, 'release_from_batch', { key: p.d.key, reason: 'x' })).rejects.toThrow(`${p.d.key} is not in the batch of a step`);
    t.status(child, 'failed');
    await t.rpc(p.id, 'release_from_batch', { key: p.a.key, reason: 'plan canceled' });
    expect(t.store.item(p.a.id)!.status).toBe('backlog');
    expect(t.store.session(child)!.item_ids).toEqual([]);
    expect(t.store.comments(p.a.id).at(-1)!.body_md).toBe(`Released from session #${child} by orchestration #${p.id}: plan canceled`);
  });
});
