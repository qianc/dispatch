# Planning Sessions, Part 3: Working Phase by Phase. Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each phase of a plan is built by its own orchestrator, which cannot finish before it has handed over and looked at every phase that is left; the next phase starts from that.

**Architecture:** An orchestration that works on a phase gets the plan in front of every turn, one more tool (`note_phase`), and a `finish` that needs a handover and a look ahead. The server checks both and keeps them on the plan. What the look ahead wants to change is a card that the owner answers. Between two phases Dispatch writes the documents again from the record, with the code that Finish uses; no agent is needed for that.

**Tech Stack:** Node 24 type stripping, Fastify, `node:sqlite`, zod, React 19, react-query, Tailwind, Claude Agent SDK, vitest, Playwright. No new package.

**Spec:** `docs/superpowers/specs/2026-12-25-planning-sessions-design.md`, "Part 3", "Constraints", and the parts of "Part 2" it builds on.

**Item:** DISP-317.

## Decisions this plan adds to the design

- **When a phase is done.** The design: when its orchestration finished with its goal met. The owner reads the summary first and may still write to re-plan, so it is done when the owner presses **Mark complete** on a finished orchestration whose goal is met. **Mark phase done** on the plan does the same, and completes the orchestration too: one press, in either place.
- **Goal met** means that no step failed, was skipped or was not started, and that the handover names nothing that is left.
- **What is left goes to the later phase as a note**, not into its outline: a note cannot collide with a change that waits for the owner.
- **An unanswered change holds back only its own phase.** That phase cannot start before the owner answered. Changes to phases further on may wait.
- **The documents.** "Start" offers **Update the documents and start** first when they are behind, and **Start without** second. The notice of part 2 stays a notice: it does not block. After the last phase the closed plan offers **Update the documents** once more, else its last handover would only be in Dispatch.
- **Items of a phase** are those its orchestrator has in its steps. Follow-ups it files outside its steps are not the phase's.
- **An orchestration that goes on after its phase is done** is an ordinary one: its `finish` needs no look ahead and changes nothing in the plan.

Write the first five into the design in the task that builds them.

## Global Constraints

- Work only in this worktree. The checkout a worker runs from is live: change nothing in it. Do not push, merge or deploy, and do not touch a real Dispatch server.
- Migration: `074_phase_handover.sql`. Only adds. A phase that runs while it is applied must be able to end.
- **The server, not the prompt, enforces:** `finish` of a phase's orchestration without a handover, or with a phase missing from the look ahead, is refused and changes nothing. No agent tool changes a phase's text from an orchestration, marks a phase done, answers a change, or starts a phase.
- A phase never starts by itself after another one ended. The only start without the form is the one the owner asked for ("…and start"), and only with the text they approved.
- **No phase may be forgotten:** while a plan is open there is always a running phase, a ready phase, or something in Needs you that says what the owner must decide.
- Orchestrations without a phase, and scheduled runs, behave exactly as today: same tools, same prompt, same `finish`.
- Only the plan session's starter answers changes, ends and starts phases. Every new `/api` route is in `ROUTE_ACCESS` (`sessions`) and in `SESSION_ROUTES`; project writes in `PROJECT_WRITES`.
- UI text follows the app: plain words, sentence case, touch targets of at least 44 px on the phone.
- Commit messages start with `DISP-317:`. Run `node scripts/check-private.mjs --staged` before each commit. Neutral names in fixtures (`acme`, `example.com`).
- No regular expression is built from text that comes from an agent, a page or a message (CodeQL fails the pull request).

## Review Focus

1. **A phase that runs while this is deployed, or a worker that is not updated yet:** its agent has no way to give a handover. `finish` works as before, and the owner can mark the phase done. Task 2.
2. **The plan moves while the orchestrator finishes:** the owner adds, drops or edits a phase during its last turn. A new or an edited phase is named in the refusal, with its text (after the review: `finish` counts only for what the orchestrator was given); a change to a phase that is edited after `finish` shows both texts, and accepting it takes only what was on the screen. Tasks 1, 2.
3. **The owner completes an orchestration whose goal was not met, and forgets the plan:** the phase stays in Needs you with its three choices. Task 3.
4. **The owner writes to phase 1's orchestrator after phase 2 started:** it goes on as an ordinary orchestration; phase 1 stays done, phase 2 keeps running, the handover stays. Task 3.
5. **Updating the documents fails halfway, or its review is closed, on "Update the documents and start":** the phase does not start, the plan says why, Continue makes nothing twice, and the options the owner picked in the form are used when it starts later. Task 5.

## Shared types

In `src/shared/types.ts` (Task 1):

```ts
/** What a phase's orchestrator leaves for whoever goes on */
export interface Handover { built: string; differs: string; next: string; left: string } // differs, next, left may be ''
export interface PhaseLook { phase_id: number; why: string }                              // looked at, stays as it is
/** A change of a later phase that an orchestrator proposes; null: that part stays */
export interface PhaseChange {
  id: number; phase_id: number; from_phase_id: number; why: string;
  title: string | null; goal: string | null; outline_md: string | null; done_when: string | null;
  close_notes: number[];
  /** the parts it changes that say something else now than when it was proposed */
  moved: ('title' | 'goal' | 'outline_md' | 'done_when')[];
}
// PlanPhase gets: handover: Handover | null; looked: PhaseLook[]
// PlanPhase.ended becomes: { met: boolean; text: string; choose: boolean } | null   // choose: not met, the owner picks what happens
// Plan gets: changes: PhaseChange[]            // those that wait for the owner
// InboxPhase gets: kind: 'next' | 'choose'; changes: number
// StartSpec.orchestration gets: phase?: { plan_title: string; position: number; count: number }
```

---

### Task 1: The handover and the look ahead as a record

**Files:** create `src/server/migrations/074_phase_handover.sql`, `test/plan-handover.test.ts`; modify `types.ts`, `src/server/planRecord.ts`, `routes/planRecords.ts`, `access.ts`, `sessionGuard.ts`, `plans.ts` (system lines).

**Tables:** `plan_phases` gets `handover TEXT` and `start_input TEXT` (Task 5). New `phase_looks`: `id, plan_id, phase_id, from_phase_id, verdict ('keep'|'change'), why, title, goal, outline_md, done_when, base TEXT (JSON of the four parts then), close_notes TEXT, state ('kept'|'open'|'accepted'|'declined'|'replaced')`; at most one `open` per phase (unique index).

**Interfaces, `PlanRecords`:**
```ts
export const lookInput: ZodType<{ phase: number; keep: boolean; why: string; title?: string; goal?: string; outline?: string; done_when?: string; close_notes?: number[] }>;
export const handoverInput: ZodType<{ built: string; differs?: string; next?: string; left?: string }>; // each at most 4000 characters
handOver(phaseId: number, handover: unknown, looks: unknown, gaps: string): void   // all or nothing, in one transaction
answerChange(changeId: number, accept: boolean, version: number): PlanPhase
```
Route: `POST /api/phase-changes/:id` `{ accept: boolean, version: number }`.

`handOver` refuses, naming **everything** that is wrong in one answer, so that the agent needs one more call and not five:
- a phase that is `outline` or `ready` and not in `looks`: `Phase 3 "Remove the old path" (id 12) is not in your look ahead.` followed by its goal, outline and open notes;
- a phase that is not in the plan, is in the list twice, or is done, dropped or running;
- `keep: false` with nothing changed, and `keep: true` with a change or with `close_notes`;
- `close_notes` that are not open notes of that phase;
- `built` empty; `gaps` not empty and `left` empty: `Step 2 was skipped. Say in handover.left what is left of this phase.`

A second `handOver` of the same phase replaces the handover and its looks; open changes from the first become `replaced`. Dropping or merging a phase declines its open change. Accepting writes the parts, closes the notes, adds `Changed phase 3: …` to the planning chat; declining adds `You kept phase 3 as it was`. An accepted change counts as the owner's own edit (`approveMore`).

- [ ] **Step 1: Failing tests** in `test/plan-handover.test.ts`: each refusal above, and two of them at once in one answer, with nothing kept; keep and change stored; second handover replaces; accept with an old `version` is 409 `STALE_PLAN`; `moved` after the owner edited the outline, and accept then writes the proposed text; accept of a change to a dropped phase 409; a person who is not the starter gets 403; a database with a running phase migrates and `handover` is null.
- [ ] **Step 2:** `npx vitest run test/plan-handover.test.ts`: FAIL.
- [ ] **Step 3: Implement.** Accepting goes through `setPhase` and `noteDone`, so their rules hold.
- [ ] **Step 4:** the new tests, `test/plan-record.test.ts` and the route-table tests: PASS.
- [ ] **Step 5: Commit** `DISP-317: a phase keeps its handover, and what its orchestrator says of the later ones`

### Task 2: A phase's orchestrator sees the plan, and cannot finish without looking ahead

**Files:** modify `src/server/orchestrator.ts` (`rpc`, `finish`), `src/server/sessions.ts` (`withPlan`, `spec`), `src/server/plans.ts` (`planText`), `app.ts`, `src/shared/protocol.ts`, `src/shared/planText.ts`, `src/worker/mcp.ts` (`orchestratorTools`), `src/worker/prompts.ts` (`orchestratorPrompt`), `src/worker/serverLink.ts` (capability `phases`), `src/worker/fakeRunner.ts`; tests `test/phase-orchestrator.test.ts`, `test/plan-prompt.test.ts`.

**Interfaces:**
- `Orchestrator` gets `phases: { of(sessionId): PlanPhase | null; handOver(phaseId, handover, looks, gaps): void } | null`, set in `app.ts`. `of` answers only for a phase that is `running`.
- Tools, only when `spec.orchestration.phase` is set: `note_phase { phase, text }` (as in the planning session: a phase that has not started), and `finish { result, handover: { built, differs?, next?, left? }, look_ahead: { phase, keep, why, title?, goal?, outline?, done_when?, close_notes? }[] }`.

**Behaviour:**
- Every turn of an orchestration whose phase is `running` has the plan in front, as the planning session has: same header, and the line `You work on phase 2 (id 11). The others are not yours to build.` after it. The chat and the queue keep the message as it was. `resume_note` too.
- `finish`: the checks of today first (approved, no step busy), then `handOver` in the same transaction that sets the orchestration to `done`. When it is refused, the orchestration stays in `run`.
- **An older worker:** when the session's worker does not report the capability `phases` and neither argument came, `finish` works as today and the phase has no handover.
- After the phase is done or dropped, `phases.of` is null: no plan in front, `finish` as today.
- The prompt gets one section, only for a phase: it is one phase of a plan; read the plan's documents and the handover first; for a phase with no items ask what is open, file them, then `set_plan`; `note_phase` at once when something belongs to a later phase; before `finish`, read every remaining phase with its notes against what was built, and say for each keep or change and why; what the handover is for, and that whoever reads it has not seen this chat.
- `allFinished`'s event text for a phase: `All steps are finished. Write your summary for the owner, look at every phase that is left, and call finish with the handover and the look ahead.`

- [ ] **Step 1: Failing tests:** the plan is in front of the first, a later, a woken and a resumed turn, and not in the stored messages; `finish` without a look ahead, with one phase missing, and with a phase the owner added during the turn is refused and the orchestration stays in `run`; a full one ends it and keeps both; the old-worker case; an orchestration without a phase has neither the tools nor the text (compare its prompt and tool list with today's); reopened by the owner while its phase runs, the second `finish` replaces the first; `note_phase` on its own phase is refused with the reason.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS, with all `test/orchestrator*.test.ts`.
- [ ] **Step 5: Commit** `DISP-317: a phase's orchestrator sees the plan, and looks ahead before it finishes`

### Task 3: A phase ends

**Files:** modify `src/server/planPhases.ts`, `planRecord.ts`, `routes/planRecords.ts`, `routes/sessions.ts` (inbox), `access.ts`, `sessionGuard.ts`, `src/shared/attention.ts`; test `test/phase-end.test.ts`.

**Interfaces:** `POST /api/plan-records/:id/phases/:phaseId/end` `{ how: 'done' | 'go_on' | 'move', into?: number | null, version: number }`, for a `running` phase whose orchestration ended. `PlanPhases.end(phaseId, input)`. The status route stays for a phase without an orchestration.

**Behaviour:**
- **Met:** the owner completes the orchestration, or presses Mark phase done: the phase is `done`, the orchestration session `completed`, the next phase `ready` with its one push. Whichever comes first does both. `settle` finds it again after a restart.
- **Not met** (`ended.choose`): nothing by itself, also when the orchestration session is completed. The owner picks:
  - `go_on`: the orchestrator gets `Go on with this phase. What is left:` with `handover.left`, or the step gaps, and `Plan it with set_plan, and finish again.` The phase stays `running`.
  - `move`: `handover.left` becomes a note on phase `into`, headed `Left over from phase 1:`; items that are not done or canceled move with it; the phase is `done`. `into: null` adds a new outline right after this phase, titled `Left over from phase 1`, with the text as its outline.
  - `done`: the phase is `done`; what is left stays in its handover.
- **Needs you:** an ended phase with a choice, once its orchestration session is final, is an `InboxPhase` of kind `choose`: `Phase 1 ended, but its goal is not fully met: choose what happens`. It has no Later. While the session is still open the orchestration's own card is there, and its text says that the choice is on the plan.
- The next phase's push and card say how many changes wait: `Phase 2 is ready: Move both apps. Claude proposes 2 changes.`

- [ ] **Step 1: Failing tests:** Review Focus 3 and 4; both orders of completing and marking done give one `done` phase, one completed session and one push; each choice, `move` to a phase that was dropped meanwhile is 409; a restart between completing and the phase's end; the three choices refused while the orchestration works; a stopped orchestration still gives `ready`; the property over random sequences of owner and agent actions (at least 200, seeded): an open plan always has a running phase, a ready phase or an inbox entry.
- [ ] **Step 2:** FAIL. **Step 3:** implement; update the design ("Part 3", the bullet on when a phase is done). **Step 4:** PASS, with `test/plan-start.test.ts`; its assertion that nothing but the owner's button marks a phase done changes to the rule above.
- [ ] **Step 5: Commit** `DISP-317: a phase ends when its orchestration is completed, or as its owner chooses`

### Task 4: The next phase starts from the handover

**Files:** modify `src/server/planPhases.ts` (`phaseGoal`, `begin`), `orchestrator.ts` (steps to items), `planFinish.ts` (`propose`), `src/worker/prompts.ts` (`planPrompt`); tests in `test/plan-start.test.ts`, `test/plan-finish.test.ts`.

**Behaviour:**
- `phaseGoal(plan, phase, documents)` gets, after "Done when": `What the phase before it left for you (phase 1, "Sign-in service"):` with built, differs and next. It is the last `done` phase by position; earlier ones are in the documents. A phase without items gets `It has no items yet. Ask me what is open, file the items it needs, then plan them.`
- `begin` refuses while a change to this phase waits: `Answer Claude's change to phase 2 first.` "…and start" gives up with the same words.
- When the owner approves a plan or a change of it, and when `amend_plan` adds a step: the items of its steps that belong to no phase become this phase's.
- `propose_finish` asks for items only while no phase has started. After that they may be given and are made as today; without them it is no error. `FINISH_ASK` and the planning prompt say so.

- [ ] **Step 1: Failing tests:** the goal of phase 2 with a handover, without one, and with phase 1 dropped; the refusal and the give-up; items linked at approval, an item of another phase stays there, a follow-up outside the steps is not linked; a second Finish after phase 1 without items.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `DISP-317: the next phase starts from the handover`

### Task 5: Dispatch writes the documents again between phases

**Files:** modify `src/shared/planDocs.ts` (`mainDocument`), `src/server/planFinish.ts`, `planPhases.ts`, `planRecord.ts`, `routes/planRecords.ts`, `access.ts`, `sessionGuard.ts`; tests `test/plan-docs.test.ts`, `test/plan-documents-again.test.ts`, one case in `test/plan-finish-git.test.ts`.

**Interfaces:** `POST /api/plan-records/:id/documents` `{ version: number, start?: OrchestrationInput }`. `PlanFinishes.again(planId, input): Promise<number>`.

**Behaviour:**
- A `done` phase in the main document has `**What was built:**`, `**What differs from the plan:**`, `**What the next phase must know:**` and `**Left undone:**`, each only when it says something.
- `again` makes a proposal from the documents of the last Finish that was made, with a step for each repo in `behind`, no items, and carries it out with `create`. No agent takes part. Refused when nothing is behind, when Dispatch is making something, or when a proposal of Claude that fits an open plan as it is waits: `Claude's proposal is not answered yet: create it, or put it away.` An older one, and any on a closed plan, gives way. It works on a closed plan.
- With `start`: as "Create and start". What the owner chose in the form is kept in `plan_phases.start_input` until the phase starts, and is used at the start; Later cancels the start and keeps the options. The goal is made again at that moment unless the owner changed it in the form; then it is theirs.
- `behind` counts as before; a closed plan has it too, so its page can offer the last update.

- [ ] **Step 1: Failing tests:** Review Focus 5, with a failure at every step in turn; the options of the form (model, cost limit, max batches) are those of the orchestration that starts after the merge, also after a restart; the owner's changed goal is kept, an unchanged one has the new addresses; the documents of a phase with and without a handover; a repo removed since; a closed plan; with real git: phase 1's handover is in the merged README, and an owner's file in the folder stays.
- [ ] **Step 2:** FAIL. **Step 3:** implement; update the design ("The record in Dispatch is the truth" and "Order"). **Step 4:** PASS.
- [ ] **Step 5: Commit** `DISP-317: Dispatch writes a plan's documents again between phases`

### Task 6: See it and answer it

**Files:** create `web/src/components/planChange.tsx`; modify `planRecord.tsx`, `planPhase.tsx`, `web/src/planRecord.ts`, `orchestration.tsx`, `Session.tsx`, `Inbox.tsx`, `sessions.ts` (title); tests `test/plan-record-ui.test.ts`, `e2e/plan-ahead.spec.ts`.

- **Changes**, above the phases on the plan page, one card each: `Claude proposes to change phase 3 "Remove the old path"`, why, then each part that changes: the new text, with the present one behind **What it says now**. A part in `moved` says `You changed this after Claude proposed it.` Buttons **Change phase 3** and **Keep it as it is**. The phase itself shows `A change waits for you` with a jump to the card.
- **An ended phase:** met: **Mark phase done**. Not met: the text, what is left, and three buttons: **Go on with it**, **Move the rest to a later phase** (a sheet with the later phases and "A new phase after this one"), **Call it done**. All need no confirm but the last two, which cannot be undone.
- **A done phase** shows its handover, and under it `Looked at the later phases:` with one line per phase and why.
- **Start:** when documents are behind, the form's main button is **Update the documents and start** and the second **Start without**. A line says that Dispatch merges them when their checks pass, and starts then. Else one Start button as today.
- **A closed plan** with documents behind: `Update the documents` in the documents section, with a line on why.
- **On the orchestration's page**, once finished: `2 changes to later phases wait for you` with a link to the plan. When its goal is not met, Mark complete stays, and a line says the choice is on the plan.
- **Needs you:** the `choose` card, and the number of changes on the next phase's card.
- A planning session is titled as its plan: a new plan title is also the session's, unless the owner renamed the session.

- [ ] **Step 1: Failing tests:** unit: the lines for each `ended` and inbox kind. e2e (phone and desktop) with the fake agent: finish with one keep and one change, accept it, mark done, phase 2 ready with the changed text; not met, move the rest to phase 3, the note is there.
- [ ] **Step 2–4:** FAIL, implement, PASS. Look at both widths and both themes yourself.
- [ ] **Step 5: Commit** `DISP-317: the owner answers what a phase says of the later ones`

### Task 7: The whole way, and the documents

- [ ] `e2e/plan-ahead.spec.ts`, phone, one test for the design's "done when": three phases, phase 1 finishes (refused once without a look ahead), its change to phase 3 is accepted, the documents are updated and merged, phase 2 starts by itself from the handover with the options that were picked.
- [ ] README ("Planning sessions"): how a phase ends, the look ahead, the three choices, the documents between phases. Take out what it says is still to come.
- [ ] Screenshots of each new screen, phone and desktop, in a folder outside the repo.
- [ ] Typecheck, build, `npm test`, full e2e with `--trace off`.
- [ ] **Commit** `DISP-317: phase by phase, end to end`

## After the plan: check with a real agent

Only after the owner agreed to a deploy (back up first: migration 074; server first, then worker):

1. Finish a phase of a real plan. Its look ahead names every later phase, and its reasons fit what was built.
2. Read the handover without the chat: phase 2 could start from it.
3. Update the documents and start phase 2. It asks what is open, files its items, and proposes steps that use the handover.
