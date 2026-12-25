# Finalize list: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner notes manual tests on a session, moves it out of Needs you, and works through the tests later on a Finalize page.

**Architecture:** One table, `manual_tests`, tied to a session. The Finalize page is derived: open tests of sessions that have ended, with no extra flag. Moving a session is the existing `finish`; reopening it is the existing `send`. The web app gets one component file, one page, and a hook that reads the text selection.

**Tech Stack:** as the rest of the repo (Fastify, `node:sqlite`, zod, React 19, react-query, Tailwind, vitest, Playwright). No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-25-finalize-list-design.md`

## Global Constraints

- Nothing on this list sends a push, and it adds nothing to the Needs you badge.
- Only who may drive a session (`canDrive`) may read or change its tests. Agents get no tool and no prompt text about them.
- Tests exist on sessions of kind `work` and `orchestrator` only.
- The live stream goes to every signed-in person: its event carries the session id only, never a quote or a note.
- UI words: "Test later", "Move to Finalize", "Finalize", "It failed", "Reopen the session", "File a bug".
- New routes go in `ROUTE_ACCESS` (writes `sessions`, reads `read`), `SESSION_ROUTES` (writes, `drive`) and `PROJECT_WRITES`; existing tests fail when one is missing.
- Run `node scripts/check-private.mjs --staged` before each commit. Commit messages start with the plan's item key (`DISP-314: …`).

## Review Focus

1. "It failed" when the send is refused (an open question, a lost GitHub login): the error shows, the owner's text is not lost, the test stays open. (Tasks 2 and 4)
2. A double tap on "File a bug", or a phone and a desktop at once: one bug. (Task 2)
3. A selection that spans two messages, or lies in the owner's own message: no button, no wrong quote. (Task 3)
4. A session that gets a new open pull request after it was reopened: no Move to Finalize until that merges. (Task 2)
5. A very long selection, or one of spaces only: cut at 2000 characters; no button. (Task 3)

---

### Task 1: Table, store and types

**Files:**
- Create: `src/server/migrations/071_manual_tests.sql`, `test/manual-tests.test.ts`
- Modify: `src/shared/types.ts`, `src/server/store.ts`

**Interfaces — Produces:**

```ts
// src/shared/types.ts
export type ManualTestState = 'open' | 'passed' | 'failed';
export interface ManualTest { id: number; session_id: number; event_id: number | null; quote: string; note: string; state: ManualTestState; item: { id: number; key: string } | null; created_at: string; closed_at: string | null }
export interface FinalizeGroup { session: Pick<Session, 'id' | 'title' | 'kind' | 'project_key' | 'ended_at'>; /** where a bug can go */ project_keys: string[]; tests: ManualTest[] }
export const manualTestInput; // zod: { event_id: int|null = null, quote: string max 2000 = '', note: string max 4000 = '' }, trimmed, one of quote/note not empty
// LiveEvent: | { t: 'manual_tests'; session_id: number }

// src/server/store.ts
manualTest(id: number): ManualTest | undefined;
manualTests(sessionId: number): ManualTest[];             // oldest first
openManualTests(sessionId: number): number;               // count
endedWithOpenTests(): Session[];                          // status in FINAL_STATUSES, newest ended_at first
createManualTest(sessionId: number, t: { event_id: number | null; quote: string; note: string }): ManualTest;
updateManualTest(id: number, patch: { quote?: string; note?: string; state?: ManualTestState; item_id?: number }): ManualTest;
deleteManualTest(id: number): void;
```

- [ ] **Step 1: Write the failing store tests**: a created test reads back `state: 'open'`, `item: null`, `closed_at: null`; `state: 'passed'` sets `closed_at`, back to `open` clears it; `endedWithOpenTests()` has a completed session with an open test, and leaves out an idle one with an open test and a completed one whose tests are all passed; deleting a session deletes its tests; `item_id` gives `item: { id, key }`.
- [ ] **Step 2: Run** `npx vitest run test/manual-tests.test.ts`. Expected: FAIL, `createManualTest` is not a function.
- [ ] **Step 3: Migration**

```sql
-- Manual tests the owner notes on a session, done after its work is merged (the Finalize page).
CREATE TABLE manual_tests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  -- the message it quotes; null: written by hand
  event_id INTEGER,
  quote TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  -- open | passed | failed (a bug was filed: item_id)
  state TEXT NOT NULL DEFAULT 'open',
  item_id INTEGER REFERENCES items(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  closed_at TEXT
);
CREATE INDEX manual_tests_session ON manual_tests(session_id);
CREATE INDEX manual_tests_open ON manual_tests(session_id) WHERE state = 'open';
```

- [ ] **Step 4: Implement** the types and the store methods, beside the item image methods.
- [ ] **Step 5: Run** the test file and `npm run typecheck`. Expected: PASS.
- [ ] **Step 6: Commit**: `DISP-314: manual tests of a session, in the store`.

### Task 2: The API

**Files:**
- Create: `src/server/routes/manualTests.ts`, `src/server/attention.ts`
- Modify: `src/server/app.ts`, `src/server/access.ts`, `src/server/sessionGuard.ts`, `src/server/projectLock.ts`, `src/server/routes/sessions.ts`
- Test: `test/manual-tests-api.test.ts` (create)

**Interfaces:**
- Consumes: Task 1; `sessions.finish`, `sessions.send`, `sessions.agentSource(s, projectId)`, `orchestrator.ownerWrote(id)`, `assertCanDrive`, `assertWritable`, `itemInput`.
- Produces:

```ts
// src/server/attention.ts: the closure of routes/sessions.ts, moved so both route files use it
export function sessionAttention(ctx: Pick<Ctx, 'store' | 'orchestrator' | 'github'>, s: Session, prs: PullRequest[]): Attention | null;

GET    /api/manual-tests                 -> FinalizeGroup[]      // sessions the caller drives; all their tests, closed ones too
GET    /api/sessions/:id/manual-tests    -> { tests: ManualTest[]; can_move: boolean }   // 403 when the caller may not drive it
POST   /api/sessions/:id/manual-tests    manualTestInput -> ManualTest
PATCH  /api/manual-tests/:id             { quote?, note?, state?: 'open' | 'passed' } -> ManualTest
DELETE /api/manual-tests/:id             -> { ok: true }
POST   /api/manual-tests/:id/fail        { how: 'reopen', saw } | { how: 'bug', saw, title, project_key? } -> ManualTest
POST   /api/sessions/:id/finalize        -> Session
// GET /api/inbox: each idle session also has open_tests: number and can_move: boolean
```

- [ ] **Step 1: Write the failing tests.**

| Test | Asserts |
|---|---|
| add to an idle, a running and a completed session | 200 each; the completed one is in `GET /manual-tests` at once |
| add to a `planner` session | 400 `Only work sessions and orchestrators have manual tests.` |
| `event_id` of another session, or of a `user` event | 400 `That message is not one of Claude's in this session.` |
| empty quote and note | 400 |
| finalize an idle session with a merged PR and an open test | session `completed`; gone from `/inbox` `idle`; in `/manual-tests` |
| finalize with no open test | 409 `Add a test first, or mark the session as complete.` |
| finalize with an open PR, while running, or waiting for an answer | 409 `This session is not ready to move: it still runs, or has something open.`; status unchanged |
| finalize an orchestrator in phase `run`; then in phase `done` | 409; then `completed` |
| tick, untick | `passed`, then `open`; the session leaves and returns to `/manual-tests` |
| PATCH a failed test | 409 `This test failed and has a bug: <KEY>.` |
| fail with `reopen` on a completed session | a `user` event with the text below; the session is no longer final; the test is `open`; the session is not in `/manual-tests` |
| fail with `reopen` while the session is `waiting_input` | the error of `sessions.send`; test `open`; no new event |
| fail with `reopen` on a finished orchestrator | its phase is `run` again |
| fail with `bug` | item of type `bug`, status `triage`, source of kind `agent_session` for this session; test `failed` with `item.key` |
| fail with `bug` twice | the second is 409; one item |
| fail with `bug` on an orchestrator without `project_key`, with one outside its projects, with one inside | 400; 400; the bug is in that project |
| disabled project | 423 on each write |
| `as('bob')` on alice's session | 403 on every write and on the session's GET; `GET /manual-tests` is `[]` |
| the bus after a write | `{ t: 'manual_tests', session_id }` and no other key |

- [ ] **Step 2: Run** `npx vitest run test/manual-tests-api.test.ts`. Expected: FAIL with 404s.
- [ ] **Step 3: Implement.** `can_move`: status `idle` and attention kind `merged`, `turn` or `finished`, the ones where "Mark as complete" shows today. A session ends through `finish(id, 'completed')` only. In `SESSION_ROUTES` and `PROJECT_WRITES` add `byTest` finders for `/api/manual-tests/:id…`. `reopen` calls `sessions.send`, then `ownerWrote` for an orchestrator, as `POST /messages` does. `bug` creates the item and closes the test in one `db.tx`, after it checked `state === 'open'` and `assertWritable(project)`, then emits `item`.

The message to the session, and the bug's body with the last line replaced by `From session [#ID](/s/ID).`; lines with nothing to say are left out:

```
A manual test of this work failed.

Test: <quote>
My note: <note>
What I saw: <saw>

Find the cause and fix it. The earlier work is merged, so start from the newest default branch.
```

- [ ] **Step 4: Check the reopened branch.** In a test with a real local repo (as `test/batch-no-changes.test.ts` sets one up): merge a session's branch, complete it, let the janitor remove the worktree and branch, then `reopen`. Assert the turn runs in a checkout that contains the merge commit, and that a new commit there opens a new branch for review. If it does not, stop and report: that is a fault in reopening merged sessions, to settle with the owner before Task 4.
- [ ] **Step 5: Run** `npm run typecheck && npm test`. Expected: PASS, with the route tables' own tests.
- [ ] **Step 6: Commit**: `DISP-314: API for manual tests, moving to Finalize and failing a test`.

### Task 3: Noting tests in a session

**Files:**
- Create: `web/src/components/manualTests.tsx`, `web/src/quote.ts`, `test/quote.test.ts`, `test/manual-tests-ui.test.ts`
- Modify: `web/src/components/transcript.tsx` (`workEvent`), `web/src/pages/Session.tsx`, `web/src/components/nextSteps.tsx`, `web/src/pages/Inbox.tsx`, `web/src/live.ts`, `web/src/api.ts`

**Interfaces:**
- Consumes: Task 2's routes.
- Produces:

```ts
// web/src/quote.ts
export function cleanQuote(text: string): string;   // trim, 3+ newlines to 2, cut at 2000 characters
export function useQuote(): { event_id: number; text: string } | null;  // follows `selectionchange`
// web/src/components/manualTests.tsx
export function SelectionButton(props: { onPick: (q: { event_id: number; text: string }) => void }): ReactNode;
export function TestSheet(props: { sessionId: number; quote: { event_id: number; text: string } | null; test?: ManualTest; open: boolean; onClose: () => void }): ReactNode;
export function SessionTests(props: { session: Session }): ReactNode;
export function TestRow(props: { test: ManualTest; projectKeys: string[]; sessionId: number }): ReactNode;   // completed in Task 4
// NextSteps gets openTests?: number and canMove?: boolean
// query keys: ['manual-tests'], ['session-tests', sessionId]
```

- [ ] **Step 1: Write the failing tests.** `cleanQuote`: `'  a\n\n\n\nb '` gives `'a\n\nb'`; 2500 characters give 2000; spaces give `''`. Static renders: `NextSteps` with `canMove` and `openTests: 2` shows "Move to Finalize"; with `openTests: 0` it does not; `SessionTests` lists a quote and its note, and offers "Add a test".
- [ ] **Step 2: Run** `npx vitest run test/quote.test.ts test/manual-tests-ui.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The assistant message's `div` in `workEvent` gets `data-event-id={e.id}`. `useQuote` gives a value only when both ends of the selection are inside the same `[data-event-id]` and `cleanQuote` is not empty.
  - `SelectionButton` is one fixed button above the message box, on every width, so it does not fight the phone's own selection menu. It takes the quote on `pointerdown` and calls `preventDefault`, because a tap can clear the selection.
  - `SessionTests` sits under the transcript, above the next steps, for `work` and `orchestrator` sessions that `drive` allows, also when they have ended. With no tests it is only a small "Add a test" button.
  - `NextSteps` puts "Move to Finalize" beside "Mark as complete" and posts to `/finalize`. The Inbox passes `open_tests` and `can_move`; the session page takes them from `['session-tests', id]`.
  - `live.ts`: `manual_tests` invalidates `['manual-tests']`, `['session-tests', session_id]` and `['inbox']`. The `session` case also invalidates the first two where it invalidates `['sessions']`.
- [ ] **Step 4: Run** `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 5: Commit**: `DISP-314: note manual tests on a session and move it to Finalize`.

### Task 4: The Finalize page

**Files:**
- Create: `web/src/pages/Finalize.tsx`, `e2e/finalize.spec.ts`
- Modify: `web/src/main.tsx` (route `/finalize`), `web/src/nav.ts`, `web/src/components/Layout.tsx`, `web/src/pages/Inbox.tsx`, `web/src/components/manualTests.tsx`, `test/manual-tests-ui.test.ts`, `test/nav.test.ts`, `README.md`

**Interfaces:**
- Consumes: `FinalizeGroup`, `TestRow`, the `['manual-tests']` query.
- Produces: `openTestCount(groups: FinalizeGroup[] | undefined): number` in `manualTests.tsx`.

- [ ] **Step 1: Write the failing tests.** Static render of `Finalize` with one group of an open and a passed test: the heading "Finalize", the session title as a link to `/s/ID`, "completed" with `timeAgo(ended_at)`, a checkbox labelled with the test's text, and a folded "Done (1)". With no groups: "Nothing to finalize." `openTestCount` counts open tests only. `trackLocation('/finalize', '')` gives the tab `/`.
- [ ] **Step 2: Run** `npx vitest run test/manual-tests-ui.test.ts test/nav.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - A test row: checkbox, quote, note, an edit and delete menu, and "It failed". That opens a sheet with "What did you see?" and the two choices. "File a bug" also asks for a title, filled with the first line of what the owner saw (80 characters at most), and for a project when `project_keys` has more than one. An error shows in the sheet, which keeps the text.
  - Reopening goes to `/s/ID`. A filed bug stays in place, under Done, with a link to the item.
  - The desktop menu gets a "Finalize" row at the top of its scrolling part, and the Inbox a row after its last section. Both show the count in `text-faint` and only when it is above 0. The Inbox still says "Nothing needs you right now." when only this row is left.
- [ ] **Step 4: Browser tests** in `e2e/finalize.spec.ts`, each at the phone viewport and at 1280×800. Make a batch with the fake runner and take it to an idle turn end, as `e2e/flow.spec.ts` does. Select text with a `Range` over part of Claude's last message.
  - select, "Test later", add a note, save, "Move to Finalize": the session is gone from Needs you and listed on `/finalize` with the quote and the note;
  - tick it: the session leaves the page;
  - "It failed", "Reopen the session": the session page shows the message, and `/finalize` does not list the session;
  - "It failed", "File a bug": the test shows the item's key, and the item page has what the owner saw;
  - a selection from one message into the next: no "Test later" button.
- [ ] **Step 5: Run** `npm run build && npx playwright test --trace off e2e/finalize.spec.ts`, then `npm run typecheck && npm test && npx playwright test --trace off`. Expected: PASS.
- [ ] **Step 6: README**: one bullet in the feature list: note manual tests on a session, move it to Finalize, tick them off later; a failed one reopens the session or becomes a bug; it never sends a push.
- [ ] **Step 7: Commit**: `DISP-314: the Finalize page`.
