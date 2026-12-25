# Planning Sessions, Part 2: Plans, Phases and Finish. Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A planning session ends in reviewed documents in the repos, full items for phase 1 and a phase list that Dispatch keeps, with one confirmation.

**Architecture:** A plan is a record in SQLite that belongs to a planning session. The agent edits it with tools; the server holds the rules (what may change, what needs the owner). Finish is a proposal that the owner confirms; carrying it out is a list of recorded steps, so it can stop anywhere and go on. The documents of a project go out as a **documents batch**: an ordinary `work` session without an agent turn, whose branch a new worker command writes. Pull requests, reviews, auto-merge, conflicts and tidy-up then work as they do for every batch.

**Tech Stack:** Node 24 type stripping, Fastify, `node:sqlite`, zod, React 19, react-query, Tailwind, Claude Agent SDK, vitest, Playwright. No new package.

**Spec:** `docs/superpowers/specs/2026-12-25-planning-sessions-design.md`, "Part 2" and "Constraints". Part 3 gets its own plan.

**Item:** DISP-317.

## Decisions this plan adds to the design

- **Documents batch.** The design says the documents belong to the planning session. A planning session has no project and no branch, and all review and merge code needs both. So each project gets one `work` session, titled `Plan documents: <plan title>`, linked from the plan. It is `idle` once its branch is pushed, so an open review shows in Needs you as usual. If the owner writes to it, an agent starts on that branch, e.g. to solve a conflict. It ends by itself (`completed`) when all its reviews are merged.
- **Abandoned drafts.** A plan without phases is not listed. A draft with phases is listed as "Draft" until every phase is dropped.
- **What waits for part 3:** the look ahead, the handover, a phase's orchestrator that details an outline, and its agent seeing the phase list each turn. Until then the phase's goal, outline and notes go into the orchestration's goal text.

Update the design's "Finish plan" with the first point, in Task 4.

## Global Constraints

- Work only in this worktree. The checkout a worker runs from is live: change nothing in it. Do not push, merge or deploy, and do not touch a real Dispatch server.
- Migration: `073_plans.sql`. It also makes a draft plan for each existing row of `plan_sessions`.
- **Nothing is written to a repo or a tracker before the owner presses a button in Finish.** No agent tool can press it.
- **The server, not the prompt, enforces:** the agent cannot remove, drop or merge a phase, cannot change one that is running, done or dropped, and cannot set a phase's status.
- Statuses, exactly: `outline`, `ready`, `running`, `done`, `dropped`. Transitions as in the design's table. At most one phase of a plan is `running`. A plan closes when it has phases and all are `done` or `dropped`.
- Only the session's starter edits a plan, finishes it and starts phases; others on the install may read it. Every new `/api` route is in `ROUTE_ACCESS`, and in `SESSION_ROUTES` when its scope is `sessions`; project writes are in `PROJECT_WRITES`, and a disabled project is refused before anything is made.
- Document paths come from an agent: relative, no `..`, no `.git` part, never through a symlink, and only inside the plan's folder of that repo.
- Default folder: `docs/plans/<YYYY-MM-DD>-<slug>/`. The agent may give another one when the repo's instructions say so.
- GitHub is written to as the session's starter (`credOf`), never with another account. Commits are signed where the repo needs it, as batches' commits are.
- UI text follows the app: plain words, sentence case, touch targets of at least 44 px on the phone.
- Commit messages start with `DISP-317:`. Run `node scripts/check-private.mjs --staged` before each commit. Neutral names in fixtures (`acme`, `example.com`).

## Review Focus

1. **Create fails halfway** (worker gone after the first repo, GitHub refuses a push, one item is bad) or is pressed twice at once: what was made is kept and shown, pressing again goes on, nothing is made twice. Task 5.
2. **The agent or a second device changes the plan while the Finish card is open:** Create refuses with "The plan changed", and makes nothing. Task 5.
3. **A later phase gets lost:** the agent sends a shorter phase list, or renames one so that it looks new. The missing phase stays, and the owner sees a card. Task 2.
4. **The owner merges, closes or deletes a documents branch by hand:** a merged one lets a waiting phase start; a closed one stops the wait and says so, and the phase does not start. Task 6.
5. **An old worker:** it does not know the new command. Finish says "update the worker" before anything is made. Task 4.

## Shared types

In `src/shared/types.ts` (Task 1; `PlanFinish` in Task 5):

```ts
export const PHASE_STATUSES = ['outline', 'ready', 'running', 'done', 'dropped'] as const;
export type PhaseStatus = (typeof PHASE_STATUSES)[number];
export interface PhaseNote { id: number; text: string; author: 'agent' | 'owner'; done: boolean; created_at: string }
export interface PlanPhase {
  id: number; plan_id: number; position: number; title: string; goal: string; outline_md: string; done_when: string;
  status: PhaseStatus; dropped_reason: string | null; notes: PhaseNote[]; item_ids: number[];
  items: { key: string; title: string; status: ItemStatus }[];
  orchestration_id: number | null;
  /** "Create and start": it starts by itself once the documents are merged */
  start_when_merged: boolean;
}
export interface Plan {
  id: number; session_id: number; title: string; summary_md: string;
  project_keys: string[]; main_repo_id: number | null;
  /** draft: not finished yet; open: finished at least once; closed: every phase done or dropped */
  state: 'draft' | 'open' | 'closed';
  /** goes up with every change; the owner's actions name the one they saw */
  version: number;
  phases: PlanPhase[];
  documents: PlanDocuments[];
  proposal: PlanFinish | null;
  removal: PhaseRemoval | null;
  can_edit: boolean;
}
export interface PhaseRemoval { id: number; phase_id: number; into_phase_id: number | null; reason: string } // drop, or merge into another
export interface PlanDocuments { project_key: string; session_id: number; prs: { id: number; repo: string; state: PullRequest['state']; blocked: string | null }[] }
// BusEvent gets: { t: 'plan'; plan_id: number }
```

---

### Task 1: The plan and its phases as a record

**Files:** create `src/server/migrations/073_plans.sql`, `src/server/planRecord.ts`, `src/server/routes/planRecords.ts`, `test/plan-record.test.ts`; modify `types.ts`, `store.ts`, `plans.ts` (a plan row in the same transaction as the session), `app.ts`, `access.ts`, `sessionGuard.ts`.

**Tables:** `plans` (session_id unique), `plan_phases` (plan_id, position, …, `orchestration_id`), `plan_phase_notes`, `plan_phase_items` (phase_id, item_id unique), `plan_documents` (plan_id, project_id, session_id), `plan_finishes` and `plan_finish_steps` (Task 5), `phase_removals`. Foreign keys cascade from the session, except items.

**Produces:** `class PlanRecords` with
`view(planId, caller): Plan` · `ofSession(sessionId): Plan | undefined` · `list(caller): Plan[]` ·
`edit(planId, patch, by: 'agent' | 'owner')` · `setPhase(phaseId, patch, by)` · `addPhase(planId, input, by, position?)` · `reorder(planId, phaseIds, by)` · `note(phaseId, text, by)` · `noteDone(noteId, done)` · `move(phaseId, to: PhaseStatus, opts: { reason?: string })` · `text(plan): string` (the phase list with goals, status and open notes, for prompts and documents).

Routes: `GET /api/plan-records`, `GET /api/plan-records/:id`, `PATCH /api/plan-records/:id`, `POST|PATCH /api/plan-records/:id/phases[/:phaseId]`, `POST …/phases/:phaseId/notes`, `PATCH /api/phase-notes/:id`, `POST …/phases/:phaseId/status` `{ to, reason?, version }`. All writes refuse an old `version` with 409 "The plan changed since you opened it. Read it again."

- [ ] **Step 1: Failing tests** in `test/plan-record.test.ts`:
  - each allowed transition of the design's table works, and every other pair is refused (table test over all 25 pairs); `dropped` needs a reason
  - `ready → running` is refused while another phase runs: "Phase 1 is still running."
  - when a phase becomes `done`, the first later `outline` phase becomes `ready`, a `dropped` one is passed over; the last one closes the plan; `dropped → outline` in a closed plan opens it again
  - editing or moving a `running`, `done` or `dropped` phase as the agent is refused; the owner may edit notes on any phase
  - a person who is not the starter reads the plan and gets 403 on every write
  - after migration 073 a database with one planning session has one draft plan for it, titled as the session
- [ ] **Step 2:** `npx vitest run test/plan-record.test.ts`: FAIL.
- [ ] **Step 3: Implement.** One place decides on transitions (`move`); every other method goes through it or leaves `status` alone.
- [ ] **Step 4:** the new tests, `test/access*.test.ts` and the route-table tests PASS.
- [ ] **Step 5: Commit** `DISP-317: a plan and its phases are a record`

### Task 2: The agent keeps the plan, and cannot lose a phase

**Files:** modify `src/worker/mcp.ts` (planTools), `src/worker/prompts.ts` (planPrompt), `src/shared/protocol.ts` (RpcMethod), `src/server/plans.ts` (rpc), `src/server/sessions.ts` (turn text), `src/worker/fakeRunner.ts`; test `test/plan-tools.test.ts`.

**Tools:** `set_plan_info { title?, summary?, main_repo? }` · `set_phases { phases: { id?, title, goal, outline, done_when }[] }` (the whole list, in order; a phase without `id` is new) · `note_phase { phase, text }` · `close_note { note_id }` · `propose_phase_removal { phase, into?, reason }`.

- `set_phases` with a phase missing from the list changes nothing and answers: `Phase 3 "Remove the old path" is not in your list. You cannot remove a phase: put it back, or use propose_phase_removal.`
- Each change adds a system line to the chat: `Noted on phase 3: …`, `Added phase 4: …`, `Phases reordered.`
- `propose_phase_removal` makes a card. The owner's answer: `POST /api/phase-removals/:id` `{ accept }`. Accept drops the phase with the reason; with `into`, its goal, outline and notes are first added to the other phase. One card at a time.
- Before **every** turn of a planning session, the server puts `PlanRecords.text` in front of the message for the agent: header `The plan as it stands now (kept by Dispatch):`. The owner's message in the chat stays as typed. It also covers a resumed session and one that reopens.
- The prompt: write down the plan early and keep it current; when a thought about another phase comes up, call `note_phase` at once; the present line "A plan often has phases…" goes.

- [ ] **Step 1: Failing tests:** the missing-phase answer, exactly, and that nothing changed; the same title without its `id` counts as missing plus new; accept with `into` keeps the notes; the text goes with the 1st, the 2nd and a resumed turn, and is not in the stored user message; no tool sets a status.
- [ ] **Step 2:** run, FAIL. **Step 3:** implement. **Step 4:** run, PASS; also `test/plan-prompt.test.ts`.
- [ ] **Step 5: Commit** `DISP-317: the agent keeps the plan's phases, and cannot drop one`

### Task 3: See and edit the plan

**Files:** create `web/src/pages/Plan.tsx`, `web/src/components/planRecord.tsx`; modify `main.tsx`, `Session.tsx` (a third tab, `Plan`), `Projects.tsx`, `Layout.tsx`, `live.ts`, `api.ts`; tests `test/plan-record-ui.test.ts`, `e2e/plan-phases.spec.ts`.

- `/plans/:id`: title, summary, phases with status mark, goal, outline, done when, notes, items; links to the chat, the pages and the documents. The starter edits text, adds notes and phases, and drops a phase (a reason is asked). Edits go through the app's own forms; what is typed survives a view change (`drafts.ts`).
- The `Plan` tab of the session shows the same component, and the removal card is in the chat and on the plan.
- `Plans`: a group in the desktop menu, a section at the top of Projects on the phone. One line per plan: title, projects, and the phase that counts now ("2 of 3 · ready to start"). Closed plans are behind "Show closed".
- [ ] **Step 1: Failing tests:** unit: the one-line summary for each state. e2e (phone and desktop): a plan by the fake agent appears under Projects, a note is added on phase 3, a phase is dropped with a reason and stays visible.
- [ ] **Step 2–4:** FAIL, implement, PASS. Look at both widths and themes yourself.
- [ ] **Step 5: Commit** `DISP-317: plans have a page, and a place in the menu`

### Task 4: The worker writes documents to a branch

**Files:** modify `protocol.ts`, `src/worker/serverLink.ts`, `src/worker/workspace.ts`, `src/worker/main.ts` (capability `docs`), `sessions.ts` (`startDocuments`); create `src/shared/planDocs.ts`; tests `test/commit-docs.test.ts` (real git), `test/plan-docs.test.ts`.

**Interfaces:**
```ts
// WorkerCommand
| { c: 'commit_docs'; spec: DocsSpec; repo: Repo; folder: string; files: { path: string; data: string /* base64 */ }[]; message: string; github?: GithubCred | null; signed?: boolean }
export interface DocsSpec { session_id: number; branch: string; project_key: string }
// answers { sha: string | null }  null: the branch already has exactly these files
// Sessions
startDocuments(project: Project, input: { title: string; worker_id: number; auto_merge: RunOptions['auto_merge'] }, startedBy: string): Session // kind work, no turn, no items
```
`planDocs.ts`: `mainDocument(plan, parts)`, `partDocument(plan, project, part, mainAddress)`, `docsFolder(date, title)`, `docPathProblem(path): string | null`. Pure functions. The phase list comes from the record, below a line that says Dispatch keeps it.

- `commit_docs` prepares the session's checkout with the code that batches use (`prepare`), replaces the content of `folder` with `files`, commits only when something changed, and pushes as `push_branch` does. A local repo whose branch lives in the owner's folder needs no push.
- The rest of the repo is never touched: the commit is refused when it would hold a path outside `folder`.
- The batch's initial prompt says what the branch is for, so an agent that the owner starts by writing to it knows.
- [ ] **Step 1: Failing tests** with real repos of all three kinds (GitHub stand-in, local, hosted): the files are on the branch and nowhere else; the same call again makes no commit; a changed plan adds one commit; `../x`, `/x`, `.git/x`, and a `folder` that is a symlink in the repo are refused; a dirty owner's checkout is not changed; a signed repo gets a signed commit. `startDocuments`: the session is idle, has no agent run, its review shows up after `syncSession`, writing to it starts an agent on its branch, and it does not hold back a queued batch of the project for longer than its open review does for any batch.
- [ ] **Step 2–4:** FAIL, implement, PASS.
- [ ] **Step 5:** change the design's "Finish plan" (decision 1 above). **Commit** `DISP-317: Dispatch writes a plan's documents to a branch`

### Task 5: Finish plan

**Files:** create `src/server/planFinish.ts`, `web/src/components/planFinish.tsx`, `test/plan-finish.test.ts`; modify `mcp.ts`, `plans.ts`, `prompts.ts`, `routes/planRecords.ts`, `attention.ts` (a waiting proposal is what the session needs), `Session.tsx`, `Plan.tsx`, `fakeRunner.ts`, `e2e/plan-finish.spec.ts`.

**Interfaces:**
```ts
export interface PlanFinish {
  id: number; plan_version: number;
  documents: { repo_id: number; repo: string; main: boolean; folder: string; body_md: string; pages: { name: string; version: number; path: string }[] }[];
  items: { project_key: string; item: ProposedItem; page?: string }[]; // phase 1, or the phase that is ready
  steps: { kind: 'documents' | 'item' | 'start'; label: string; state: 'left_out' | 'waiting' | 'made' | 'failed'; error: string | null; url: string | null }[];
}
```
- Tool `propose_finish { documents: { repo, folder?, body, pages? }[], items: { project_key, type, title, description, importance, effort?, tags?, modules?, page? }[] }`. Refused with a reason when: the plan has no phases; there is no main repo document; a repo or project is not in the plan; the ready phase would have no items; an importance or effort is not in the project's scale; a page or version does not exist.
- **Finish plan** (button on the session and the plan) sends the agent a fixed message that asks for `propose_finish`. When a proposal is current, it opens the summary at once.
- Routes: `POST /api/plan-records/:id/finish` (ask for it), `POST /api/plan-finishes/:id/create` `{ version, leave_out: string[], start: boolean }`, `DELETE /api/plan-finishes/:id` (Keep planning).
- `create` checks everything first (every project enabled, the worker connected with capability `docs`, GitHub access for each repo), then runs the steps one after the other: documents per repo, then a review for each, then items, then start. Each step stores its result in the transaction that makes it, or, for a push or a pull request, looks for what is there before it makes one. One run at a time per plan.
- Items get status `backlog`, a line that names the plan and phase, and the address of their page and document. They are linked to the phase.
- The summary is the design's, and each document and item opens from there. While it runs it shows each step; after a failure: what was made, what was not and why, and **Continue**.
- After the first full Create the plan is `open` and its first phase `ready`. Finishing again shows only what differs: changed documents, and items not made yet. Items that exist are never changed.
- Documents with images or pages above 10 MB in total for one repo go in several `commit_docs` calls, one commit each.

- [ ] **Step 1: Failing tests:** Review Focus 1 and 2, with a failure injected at every step in turn: after **Continue** there is exactly one branch, one review and one item each; two `create` calls at the same time make one set; an old `version` gives 409 and makes nothing; left out means not made, and offered again next time; a second finish after one changed document gives one step; a disabled project or an old worker is refused before the first step; nothing but `create` writes to a repo or a tracker.
- [ ] **Step 2–4:** FAIL, implement, PASS. e2e: the whole way on the phone with the fake agent, one failure and Continue.
- [ ] **Step 5: Commit** `DISP-317: finish a plan with documents and items`

### Task 6: Start a phase, and see that one is ready

**Files:** create `src/server/planPhases.ts`, `test/plan-start.test.ts`; modify `app.ts` (wiring), `orchestrator.ts` (tells when an orchestration ends), `github.ts` (`onPrChange` gets the session), `routes/planRecords.ts`, `routes/sessions.ts` (inbox), `web/src/pages/Inbox.tsx`, `orchestration.tsx` (the form takes a phase), `shared/types.ts` (`orchestrationInput.phase_id`).

- **Start** opens the orchestration form with title, projects and a goal made of the phase's goal, outline, done when, open notes, item keys and document addresses. Starting with `phase_id` links the two and sets `running`, in one transaction. "Create and start" starts it with the owner's defaults.
- A phase does not start while its plan has documents that are not merged: "Merge the plan's documents first", with links. With `start_when_merged` it starts by itself at the last merge. When a review is closed without a merge, the wait ends, the phase stays `ready`, and the plan and one push say why.
- The orchestration ends: goal met → the phase offers **Mark phase done** (part 3 makes this automatic); not fully met → the same with "not fully met: …"; stopped → the phase is `ready` again. A phase without an orchestration whose items are all done or canceled also offers it. Nothing marks a phase done but the owner.
- Marking a phase done updates the phase list in the documents: the next Start or Finish has them as changed.
- A phase that becomes `ready` after another one was done shows in Needs you, with one push to the starter. **Later** takes it out for good; no more pushes.
- A documents batch completes itself when all its reviews are merged.
- When a plan closes: of each page the newest version and every version with comments or in a document stay, the rest go.

- [ ] **Step 1: Failing tests:** Review Focus 4; start is refused with open documents; two presses of Start make one orchestration; a server restart between the merge and the start still starts it, once; stop gives `ready`; one push per phase, none after Later; the starter was removed from `AUTH_USERS`: nothing starts by itself; page pruning keeps exactly those versions.
- [ ] **Step 2–4:** FAIL, implement, PASS. e2e: phase 1 done, phase 2 in Needs you, Later.
- [ ] **Step 5: Commit** `DISP-317: start a phase of a plan, and hear when the next one is ready`

### Task 7: The whole way, and the documents

- [ ] `e2e/plan-whole.spec.ts`, phone: a plan with three phases over two projects, a note on phase 3 made while phase 1 is discussed, Finish, merge, phase 1 with its items, mark done, phase 2 ready, the note still on phase 3. This is the design's "done when" for part 2.
- [ ] README ("Planning sessions"): plans, phases, Finish, documents batch, what still comes in part 3.
- [ ] Screenshots of each new screen, phone and desktop, in a folder outside the repo.
- [ ] Typecheck, build, `npm test`, full e2e with `--trace off`.
- [ ] **Commit** `DISP-317: plans end to end`

## After the plan: check with a real agent

Only after the owner agreed to a deploy (back up first: migration 073; server first, then worker):

1. Plan a real change of two or three phases over two projects. Talk mostly about phase 1 and drop one remark about phase 3: it is on phase 3.
2. Finish. The documents read well on their own: somebody who did not see the chat can build phase 1.
3. Create, merge, start phase 1.
