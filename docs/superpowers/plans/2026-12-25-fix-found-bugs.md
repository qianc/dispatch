# Sessions fix the bugs they find: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A work session that finds a small bug tracks it, adds it to its batch and fixes it, and the server keeps it away from items it may not take.

**Architecture:** `add_to_batch` gets a `found` flag for items a session adds by itself. The server refuses such an item when it is on hold, closed, or held elsewhere. The work prompt changes from "file, do not fix" to "track, then fix when small".

**Tech Stack:** as the rest of the repo (Node 24 type stripping, zod, vitest).

**Spec:** `docs/superpowers/specs/2026-12-25-fix-found-bugs-design.md`

## Global Constraints

- `add_to_batch` without `found` works exactly as today: the owner may ask for any item, also one on hold.
- Only work sessions change. The release, planner, orchestrator and discussion prompts stay as they are.
- Run `node scripts/check-private.mjs --staged` before each commit. Commit messages start with the plan's item key (`DISP-313: …`), as the repo's history does.

## Review Focus

1. Several keys in one call, one of them refused: nothing is added, no status changes. (Task 1)
2. The same item added twice, or an item already in this batch: no refusal, no second entry. (Task 1)
3. An item in the session's own orchestration step: not refused as "planned". (Task 1)
4. An item whose other session has ended: free to take. (Task 1)
5. A step prompt that says "leave X alone" while the session finds a bug in X: the prompt says the instruction wins. (Task 2)

---

### Task 1: Server guard for found items

**Files:**
- Modify: `src/server/sessions.ts` (`case 'add_to_batch'`, about line 1587)
- Modify: `src/worker/mcp.ts` (`add_to_batch`, about line 570)
- Test: `test/found-items.test.ts` (create)

**Interfaces:**
- Consumes: `store.sessionsForItem(itemId, 'work')`, `store.liveOrchestrations()`, `FINAL_STATUSES`.
- Produces: RPC `add_to_batch` with params `{ keys: string[]; found?: boolean }`; `private foundBlock(s: Session, it: Item): string | null` in `Sessions`.

- [ ] **Step 1: Write the failing tests** in `test/found-items.test.ts`, with `startServer()` for the first five and `setup()` from `orchestrator-helpers.ts` for the last two. `add(id, keys, found)` is `s.ctx.sessions.rpc(id, 'add_to_batch', { keys, found })`.

```ts
it('adds a found item and says so in the session', async () => {
  await add(work.id, [bug.key], true);
  expect(store.session(work.id)!.item_ids).toContain(bug.id);
  expect(store.item(bug.id)!.status).toBe('in_progress');
  expect(texts(work.id)).toContain(`Found and added to this batch: ${bug.key}`);
});
it('refuses a found item on hold; the owner may still ask for it', async () => {
  await expect(add(work.id, [held.key], true)).rejects.toThrow(`${held.key} is on hold: only the owner takes it off.`);
  await add(work.id, [held.key], false);
  expect(store.session(work.id)!.item_ids).toContain(held.id);
  expect(texts(work.id)).toContain(`Added to this batch: ${held.key}`);
});
it('refuses a done or canceled item', async () => {
  await expect(add(work.id, [done.key], true)).rejects.toThrow(`${done.key} is done: file a new item that names it.`);
});
it('refuses an item of another open session, and takes it once that session ended', async () => {
  await expect(add(work.id, [taken.key], true)).rejects.toThrow(`${taken.key} is in session #${other.id}, which is not finished.`);
  s.ctx.sessions.finish(other.id, 'stopped');
  await add(work.id, [taken.key], true);
});
it('adds none when one is refused, and takes an item it already has', async () => {
  await expect(add(work.id, [bug.key, held.key], true)).rejects.toThrow(/on hold/);
  expect(store.item(bug.id)!.status).toBe('triage');
  await add(work.id, [bug.key], true);
  await add(work.id, [bug.key], true);
  expect(store.session(work.id)!.item_ids.filter((i) => i === bug.id)).toHaveLength(1);
});
it('refuses an item that an open orchestration plans for another step', async () => {
  // `approved()`: first (AA, item a) runs; third (AA, item d) has not started
  const child = await t.startStep(p.id, p.first.id);
  await expect(t.rpc(child, 'add_to_batch', { keys: [p.d.key], found: true })).rejects.toThrow(`${p.d.key} is planned in step 3 ("Docs") of orchestration #${p.id}.`);
});
it("does not refuse its own step's item", async () => {
  await t.rpc(child, 'add_to_batch', { keys: [p.a.key], found: true });
});
```

- [ ] **Step 2: Run them**: `npx vitest run test/found-items.test.ts`. Expected: FAIL, the refusals do not happen and the event text is "Added to this batch".

- [ ] **Step 3: Implement.** `foundBlock` returns the first reason that applies, in this order: hold, done or canceled, another work session not in `FINAL_STATUSES` (id other than `s.id`), a step of a live orchestration that has the item, whose state is not `done` or `skipped` and whose `child_session_id` is not `s.id`. An item already in `s.item_ids` returns null. Each message ends with ` Leave it filed and name it in your last message.`, except the done one. In `add_to_batch`, with `p.found === true`, throw the reasons (joined by a space) before `addSessionItems`. The event text starts with `Found and added to this batch: ` when `found`.

- [ ] **Step 4: The tool.** In `src/worker/mcp.ts` add `found: z.boolean().optional().describe('True when you found the bug yourself; leave it out when the owner asked for the item')`. Change the description's first sentence to: `Add existing items to this batch: when the owner asks you to also work on them (e.g. "also look at 100"), or, with found: true, when you fix a bug you found.`

- [ ] **Step 5: Run** `npx vitest run test/found-items.test.ts test/sessions.test.ts test/release-from-batch.test.ts && npm run typecheck`. Expected: PASS.

- [ ] **Step 6: Commit**: `DISP-313: add_to_batch takes found items, and refuses those held elsewhere`.

### Task 2: The work prompt

**Files:**
- Modify: `src/worker/prompts.ts:101`, `src/worker/mcp.ts:582`, `README.md` (feature list, after "Mark items and start a batch")
- Test: `test/found-items-prompt.test.ts` (create; build the spec as `test/prompt-comments.test.ts` does)

**Interfaces:**
- Consumes: the `found` flag of Task 1.

- [ ] **Step 1: Write the failing test**

```ts
it('a work session tracks a bug it finds, then fixes a small one', () => {
  const text = workPrompt(spec([]));
  expect(text).not.toContain('instead of fixing it');
  for (const part of ['`list_items`, also with status hold and in_review', '`add_comment`', '`create_item`', '`found: true`', '"Also fixed"', 'do not build it', 'that instruction wins']) expect(text).toContain(part);
});
it('keeps the rule on correcting item text', () => {
  expect(workPrompt({ ...spec([]), agents_edit_items: true })).toContain('correct it with `update_item`');
  expect(workPrompt(spec([]))).not.toContain('correct it with `update_item`');
});
it('a release still files instead of fixing', () => {
  // the release spec of test/releases.test.ts
  expect(releasePrompt(releaseSpec)).toContain('file it with `create_item` instead of fixing it');
});
```

- [ ] **Step 2: Run it**: `npx vitest run test/found-items-prompt.test.ts`. Expected: the first test FAILS on "instead of fixing it".

- [ ] **Step 3: Replace the line** with these three. The `agents_edit_items` addition stays at the end of the third.

```
- When you find a bug while you work, track it first. Look for an open item that covers it (`list_items`, also with status hold and in_review). If there is one, `add_comment` with what you saw; if not, file it with `create_item`. Then fix it in this batch when all of these hold: it is in a repo of this checkout; the fix is small and clear (no plan of its own, no change of data model, public API or dependencies); it needs no decision from the owner; you can verify it in this session. Before you start such a fix, call `add_to_batch` with its key and `found: true`. Name the key in the commit, and list the fix under "Also fixed" in the PR body and in your last message. If one of these does not hold, or Dispatch refuses the item, leave it filed and say why in your last message. The batch's own items come first. If the instructions of this batch tell you to leave something alone, that instruction wins.
- An improvement you think of is not a bug: file it with `create_item`, and do not build it.
- Use `get_item` / `add_comment` (dispatch MCP server) to read or annotate items.
```

- [ ] **Step 4: Align the rest.** The work session's `create_item` description becomes: `File a new backlog item or bug you found. It is linked to this session. To fix it here, add it with add_to_batch (found: true) before you start.` README gets one bullet: a session that finds a bug files it or comments on the item that covers it, and fixes it in the same PR when it is small; bigger ones, and items on hold or held elsewhere, stay filed.

- [ ] **Step 5: Run** `npm run typecheck && npm test`. Expected: PASS.

- [ ] **Step 6: Commit**: `DISP-313: sessions fix the small bugs they find, in the same batch`.

- [ ] **Step 7: Try it for real** (after the deploy, with the owner's yes): a batch in a test project whose file under change has a planted one-line bug, and a second bug whose item is on hold. Expected: the first is fixed under "Also fixed"; the second is only commented on.
