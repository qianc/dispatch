import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startServer } from './helpers.ts';
import { setup, type Setup } from './orchestrator-helpers.ts';

// DISP-313: a session adds a bug it found to its batch, unless the owner or another session holds it
describe('add_to_batch with found items', () => {
  let s: Awaited<ReturnType<typeof startServer>>;
  type Ref = { id: number; key: string };
  let work: { id: number };
  let bug: Ref;
  let held: Ref;
  beforeAll(async () => {
    s = await startServer();
    await s.call('POST', '/projects', { key: 'FND', name: 'Found' });
    await s.call('POST', '/projects/FND/repos', { github_owner: 'me', github_name: 'fnd' });
  });
  afterAll(() => s.app.close());

  const item = async (title: string, status: string) => (await s.call('POST', '/projects/FND/items', { title, status, type: 'bug' })).data as Ref;
  const batch = async (...items: Ref[]) => (await s.call('POST', '/projects/FND/batches', { item_ids: items.map((i) => i.id) })).data as { id: number };
  const add = (id: number, keys: string[], found?: boolean) => s.ctx.sessions.rpc(id, 'add_to_batch', { keys, found });
  const texts = (id: number) => s.ctx.store.events(id).map((e) => (e.body.kind === 'system' ? e.body.text : ''));
  beforeEach(async () => {
    work = await batch(await item('The work', 'todo'));
    bug = await item('A bug', 'triage');
    held = await item('A held bug', 'hold');
  });

  it('adds a found item and says so in the session', async () => {
    await add(work.id, [bug.key], true);
    expect(s.ctx.store.session(work.id)!.item_ids).toContain(bug.id);
    expect(s.ctx.store.item(bug.id)!.status).toBe('in_progress');
    expect(texts(work.id)).toContain(`Found and added to this batch: ${bug.key}`);
  });

  it('refuses a found item on hold; the owner may still ask for it', async () => {
    await expect(add(work.id, [held.key], true)).rejects.toThrow(`${held.key} is on hold: only the owner takes it off. Leave it filed and name it in your last message.`);
    expect(s.ctx.store.item(held.id)!.status).toBe('hold');
    await add(work.id, [held.key], false);
    expect(s.ctx.store.session(work.id)!.item_ids).toContain(held.id);
    expect(texts(work.id)).toContain(`Added to this batch: ${held.key}`);
  });

  it('refuses a done or canceled item', async () => {
    const done = await item('Fixed before', 'done');
    const canceled = await item('Never mind', 'canceled');
    await expect(add(work.id, [done.key], true)).rejects.toThrow(`${done.key} is done: file a new item that names it.`);
    await expect(add(work.id, [canceled.key], true)).rejects.toThrow(`${canceled.key} is canceled: file a new item that names it.`);
  });

  it('refuses an item of another open session, and takes it once that session ended', async () => {
    const taken = await item('Taken', 'todo');
    const other = await batch(taken);
    await expect(add(work.id, [taken.key], true)).rejects.toThrow(`${taken.key} is in session #${other.id}, which is not finished.`);
    s.ctx.sessions.finish(other.id, 'stopped');
    await add(work.id, [taken.key], true);
    expect(s.ctx.store.session(work.id)!.item_ids).toContain(taken.id);
  });

  it('adds none when one is refused, and takes an item it already has', async () => {
    await expect(add(work.id, [bug.key, held.key], true)).rejects.toThrow(/on hold/);
    expect(s.ctx.store.item(bug.id)!.status).toBe('triage');
    expect(s.ctx.store.session(work.id)!.item_ids).not.toContain(bug.id);
    await add(work.id, [bug.key], true);
    await add(work.id, [bug.key], true);
    expect(s.ctx.store.session(work.id)!.item_ids.filter((i) => i === bug.id)).toHaveLength(1);
  });
});

describe('add_to_batch with items an orchestration plans', () => {
  let t: Setup;
  beforeEach(async () => { t = await setup(); });
  afterEach(() => t.s.app.close());

  it('refuses an item of another unfinished step, not one of its own step', async () => {
    // `approved()`: first (AA, item a) runs; third (AA, item d) has not started
    const p = await t.approved();
    const child = await t.startStep(p.id, p.first.id);
    await expect(t.rpc(child, 'add_to_batch', { keys: [p.d.key], found: true })).rejects.toThrow(`${p.d.key} is planned in step 3 ("Docs") of orchestration #${p.id}.`);
    await t.rpc(child, 'add_to_batch', { keys: [p.a.key], found: true });
  });

  it('takes an item of its own step that is not in its batch, and one of a settled step', async () => {
    const p = await t.approved();
    const child = await t.startStep(p.id, p.first.id);
    t.store.removeSessionItem(child, p.a.id);
    await t.rpc(child, 'add_to_batch', { keys: [p.a.key], found: true });
    expect(t.store.session(child)!.item_ids).toContain(p.a.id);
    t.store.updateStep(p.third.id, { state: 'skipped' });
    await t.rpc(child, 'add_to_batch', { keys: [p.d.key], found: true });
    expect(t.store.session(child)!.item_ids).toContain(p.d.id);
  });
});
