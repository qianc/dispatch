# Planning Sessions, Part 1: Session and Pages. Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner plans a change over several repos in one chat, on the phone, with interactive mockups and architecture pages to click through and comment on in place.

**Architecture:** A new session kind `plan` runs like an orchestrator (no project of its own, checkouts of every repo in its projects) but may run commands, with no GitHub credentials. The worker drives an installed Chrome with `playwright-core` for the tools `look` and `publish_page`. Pages are files on the server with rows in SQLite, shown in a sandboxed frame. A small script that the server adds to each page reports taps to the app as drafts.

**Tech Stack:** Node 24 type stripping, Fastify, `node:sqlite`, zod, React 19, react-query, Tailwind, Claude Agent SDK, `playwright-core` (new runtime dependency), vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-25-planning-sessions-design.md`, "Part 1" and "Constraints". Parts 2 and 3 get their own plans.

**Item:** DISP-317.

## Global Constraints

- Start from `main` after DISP-314 is merged: it owns migration 071 and changes `janitor.onFinished`. This plan's migration is `072_plan_sessions.sql`.
- The checkout a worker runs from is live: change nothing in it. Work only in a worktree. Do not push, merge or deploy.
- `playwright-core` goes from dev to runtime dependencies at the version `@playwright/test` uses (`^1.64.1`). No other new package. Look up its API in the docs before you use it.
- A page is one HTML file or one image (PNG, JPEG, GIF, WebP), at most 10 MB per version. All versions are kept in part 1; pruning when a plan closes belongs to part 2.
- Page content, and every message from a page, is untrusted text. It never starts an action; it only fills in a draft that the owner sees and sends.
- Only the session's starter comments, edits drafts and sends. Others on the install may read pages and sent comments, never drafts.
- Every new `/api` route is in `ROUTE_ACCESS`, and in `SESSION_ROUTES` when its scope is `sessions`.
- UI text follows the app: plain words, sentence case, touch targets of at least 44 px on the phone.
- Commit messages start with `DISP-317:`. Run `node scripts/check-private.mjs --staged` before each commit. Use neutral names in fixtures (`acme`, `example.com`).

## Review Focus

1. **A page that tries to get out** (reads cookies, calls `/api`, loads a remote image, navigates itself or the top window, opens a popup): nothing leaves and Dispatch is not touched. Task 4.
2. **The owner writes while a turn runs**: the checkouts are not reset under the agent's running command. Task 2.
3. **Sending comments fails** (the session waits for an answer, the worker is gone): the drafts stay. Task 5.
4. **A comment on something the next version no longer has**: the comment stays readable on its version, and nothing breaks in the new one. Task 6.
5. **A worker that is too old or has no browser**: the start form says so; no session starts there as a plain work session. Task 1.

## Shared types

In `src/shared/types.ts` (Task 1 adds the kind; Task 4 the pages; Task 5 the comments):

```ts
export const SESSION_KINDS = [/* as now */ 'plan'] as const;
export const planSessionInput = z.object({ // `planInput` is the orchestrator's
  topic: z.string().trim().min(1, 'Say what you want to plan.').max(10_000),
  project_keys: z.array(z.string()).min(1, 'Pick at least one project.'),
  model: z.enum(ORCHESTRATOR_MODELS).optional(),
  effort: z.enum(EFFORTS).optional(),
});
export interface PlanPage { id: number; session_id: number; name: string; kind: 'html' | 'image'; versions: PageVersion[] } // newest first
export interface PageVersion { id: number; page_id: number; version: number; note: string; size: number; created_at: string }
export interface PagePin { selector: string | null; text: string; view: string; x: number; y: number; width: number } // x, y: 0..1 in the element (image: in the image)
export interface PageComment {
  id: number; version_id: number; pin: PagePin; text: string;
  state: 'draft' | 'sent' | 'handled' | 'declined';
  reply: string | null; handled_version_id: number | null; created_at: string;
}
// BusEvent gets: { t: 'pages'; session_id: number }
```

---

### Task 1: Start a planning session

**Files:**
- Create: `src/server/migrations/072_plan_sessions.sql`, `src/server/plans.ts` (class `Plans`), `src/server/routes/plans.ts`
- Modify: `src/shared/types.ts`, `src/shared/protocol.ts`, `src/server/{sessions,store,app,access,sessionGuard,janitor}.ts`, `src/worker/serverLink.ts` (caps)
- Create: `src/worker/browser.ts` with `findBrowser` only
- Test: `test/plan-session.test.ts`, `test/find-browser.test.ts`

**Interfaces:**
- Produces:
  - Table `plan_sessions(session_id INTEGER PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, project_ids TEXT NOT NULL)`; `store.planProjects(sessionId): Project[]`.
  - `Plans.start(input: PlanSessionInput, starter: string): Session`; `Plans.rpc(s, method, p)`; `Plans.repos(s): Repo[]`.
  - `Sessions.startPlan(input: { title; prompt; projects: Project[]; model; effort }, startedBy, init)`, beside `startOrchestrator`.
  - `Sessions.planWorker(projects: Project[], user: string | null): number`.
  - `StartSpec.plan?: { projects: { key; name; description; repos: { dir; setup_command: string | null }[] }[] }`.
  - `findBrowser(env: NodeJS.ProcessEnv, home?: string): string | null`.
  - Worker caps `'plan'` (always) and `'browser'` (when `findBrowser` finds one, and in fake mode).
  - `POST /api/plans` (scope `sessions`; `SESSION_ROUTES`: null) returns the session.

- [ ] **Step 1: Write the failing tests.**

`test/plan-session.test.ts`, with `startServer()` and a fake worker whose facts a test can set:

```ts
it('starts over several projects, on a clone of each repo', ...)
  // POST /plans { topic: 'Shared sign-in', project_keys: ['AA', 'BB'] }
  expect(session).toMatchObject({ kind: 'plan', project_id: null, branch: null, title: 'Shared sign-in' });
  expect(spec.repos.map((r) => r.github_name)).toEqual(['aa', 'bb']);
  expect(localRepo.worktree_from).toBe('clone'); // also when the project says 'repo'
it("runs on the owner's orchestrator model unless one is picked", ...)
it('refuses an unknown or disabled project', ...)      // 400, names the key; no session row is left
it('refuses a worker that is too old, or has no browser', ...)
  // caps []        → 'Worker W is too old for planning sessions: update it.'
  // caps ['plan']  → 'Worker W has no Chrome or Chromium: install one, or set BROWSER_PATH.'
it('picks a worker that has every local repo', ...)    // two workers, one copy each → error naming what is missing
it('reads items of its projects only, and changes none', ...)
  // list_projects, list_items, get_item, get_image work for AA and BB; get_item CC-1 is refused;
  // create_item, add_comment, propose, set_plan → 'A planning session cannot call …'
it('is not tidied after a week idle, and is when it ends', ...)
```

`test/find-browser.test.ts`: `BROWSER_PATH` wins, and one that does not exist gives null; then `google-chrome`, `chromium`, `chromium-browser` on PATH; then the newest `~/.cache/ms-playwright/chromium-<n>`; else null. Use a temp home and PATH.

- [ ] **Step 2: Run them.** `npx vitest run test/plan-session.test.ts test/find-browser.test.ts`. Expected: FAIL, no `/api/plans` and no module.
- [ ] **Step 3: Implement.** Follow the orchestrator's path for each place that lists kinds: `reposOf` (sessions and janitor, both through `Plans.repos`), `identityOf` (its first project), `spec`, `rpc`, `retry`. The title is the topic's first line, at most 80 characters. `planWorker` keeps the order of `workerFor` and filters on `placementProblem` for all local repos and on the two caps, from live facts or the last known. In `janitor.checkNow`, leave kind `plan` out of the week-old idle chats.
- [ ] **Step 4: Run them, then `npm run typecheck` and `npx vitest run test/access.test.ts test/session-guard.test.ts`.** Expected: PASS.
- [ ] **Step 5: Commit** `DISP-317: start a planning session over several projects`.

### Task 2: Run it on the worker

**Files:**
- Modify: `src/worker/{serverLink,workspace,runner,prompts,fakeRunner}.ts`, `src/shared/accounts.ts`
- Test: `test/plan-worker.test.ts`, `test/plan-prompt.test.ts`, additions to `test/runner-shells.test.ts`

**Interfaces:**
- Consumes: `StartSpec.plan` and kind `plan` from Task 1.
- Produces: `PLAN_DIR = '_plan'` (in `workspace.ts`); `planPrompt(spec, context): string`; `planEnv(base: Env, emptyGhDir: string): Env` (in `accounts.ts`), used by `sessionEnv` for kind `plan`.

- [ ] **Step 1: Write the failing tests.**

`test/plan-worker.test.ts`, with real local git repos as `test/orchestrator-checkouts.test.ts` makes them:

```ts
it('works in the session folder, with its own folder beside the checkouts', ...)
  // cwd is sessions/<id>, also with one repo; sessions/<id>/_plan exists
it('puts edited checkouts back on the newest default branch before a turn', ...)
  // edit a tracked file, add an untracked one, commit upstream, send a message:
  // HEAD is the new commit, `git status --porcelain` is empty, an ignored node_modules stays, _plan stays
it('leaves the checkouts alone when a message comes during a turn', ...)
it('never makes a worktree of the owner\'s repo', ...)   // `git worktree list` there is unchanged
it('copies no env files and runs no setup by itself', ...)
it('removes _plan when the session ends', ...)
it('has no GitHub access', ...)
  const env = planEnv({ GH_TOKEN: 't', GITHUB_TOKEN: 't', DISPATCH_GH_TOKEN: 't', GITHUB_ACCOUNT_X_TOKEN: 't' }, dir);
  expect(Object.values(env)).not.toContain('t');
  // with env: `git push origin HEAD:refs/heads/x` from a checkout fails, for a GitHub and a local repo
```

`test/runner-shells.test.ts`: a `plan` session whose turn ends with only shells left calls `stopTask` with each `task_id` and reports idle at once; a `work` session behaves as before; a `plan` session with a running subagent still waits.

`test/plan-prompt.test.ts`: the prompt names each project with its repo folders and setup commands, `_plan`, `look`, `publish_page`, and contains `made-up data`, `data-screen`, and `one HTML file`.

- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** In `prepare`, for kind `plan` on an existing checkout: `git reset -q --hard`, `git clean -fdq` (no `-x`), then the checkout as now; the returned folder is always the session folder. In `launch`, refresh a live plan session only when `live.activity()` is null. `planEnv` drops every GitHub token, sets `GH_CONFIG_DIR` to an empty folder and `GIT_TERMINAL_PROMPT=0`, and adds `remote.origin.pushurl=disabled:` through `GIT_CONFIG_COUNT`. `tidy` with `force` and without `keepDir` removes `_plan`. The repos' `CLAUDE.md` and `AGENTS.md` go into the prompt with `ruleFiles`, as for a planner.
- [ ] **Step 4: Write `planPrompt`.** It must say, in this order:
  - You plan a change with the owner over these projects. You change no product code and file no items. Ask what is open, one question at a time; say your own calls out loud.
  - The checkouts are for reading. They go back to the newest default branch before each turn. Work in `_plan`. To base a mockup on a real screen, copy that front end into `_plan` and change the copy.
  - Read each repo's rules, and use the design system, skill or screenshot tool they name. Run a repo's setup command only when you need that repo to run.
  - Use made-up data, never the owner's real data or logins.
  - Look at a screen with `look` before you copy it, and at your own page before you publish it.
  - A page is one HTML file with everything inside it. Put `data-screen="name"` on each screen of a mockup, so comments say which screen they are about. A PDF or slides are published as images, one page per sheet.
  - Older file versions may be missing from the checkouts (`git show <old commit>:file` can fail); you cannot fetch or push.
  - Keep later phases visible: end a long discussion of one phase with a list of all phases and what is still open in each.
- [ ] **Step 5: Run the tests and `npm run typecheck`.** Expected: PASS.
- [ ] **Step 6: Commit** `DISP-317: planning sessions run in their own folder, with no way to publish code`.

### Task 3: Look at a screen

**Files:**
- Modify: `src/worker/browser.ts`, `src/worker/mcp.ts`, `package.json`, `package-lock.json`, `README.md`, `docker/worker.env.example`
- Create: `src/shared/pages.ts`
- Test: `test/browser-look.test.ts` (skipped with a clear message when `findBrowser` finds none)

**Interfaces:**
- Produces:

```ts
// src/shared/pages.ts
export const MAX_PAGE_BYTES = 10 * 1024 * 1024;
export const WIDTHS = { phone: 390, desktop: 1280 } as const;
export const PAGE_CSP: string; // see Task 4

// src/worker/browser.ts
export type LookStep = { do: 'click' | 'type' | 'press' | 'wait'; selector?: string; text?: string; ms?: number };
export interface LookInput { target: string; widths?: (keyof typeof WIDTHS)[]; steps?: LookStep[]; api?: string }
export interface LookResult { shots: { width: keyof typeof WIDTHS; jpeg: Buffer }[]; errors: string[] }
export function look(exe: string, dir: string, input: LookInput): Promise<LookResult>;
export function checkPage(exe: string, html: string): Promise<string[]>;            // the errors
export function crop(exe: string, html: string, pin: PagePin): Promise<Buffer | null>;
```

- `api` is a JSON file in the session folder: `[{ "url": "**/api/items", "method": "GET", "status": 200, "json": [] }]`, passed to `page.route`.

- [ ] **Step 1: Write the failing tests**: a local `http` server and an HTML file give one JPEG per width, of the right pixel width; a page that throws gives its message in `errors`; steps click and type before the shot; `api` answers a `fetch('/api/items')`; a target that is neither `localhost`, `127.0.0.1`, `[::1]` nor a file inside `dir` is refused, also through a symlink; a page that never finishes loading returns within 30 seconds with an error that says so; no browser process is left after a failure.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** One browser per call: `chromium.launch({ executablePath: exe })` from `playwright-core`, closed in `finally`. A full-page shot, at most 4000 px high, JPEG quality 80, scale 1. Default widths: both.
- [ ] **Step 4: Add the tool `look`** for kind `plan` in `mcp.ts`. It returns the images as image blocks, then the errors as text, or "No errors on the page."
- [ ] **Step 5: Document** `BROWSER_PATH` and "planning sessions need Chrome or Chromium on the worker" in the README and the worker env example. The Docker worker image has none; say that a build that wants them adds `chromium`.
- [ ] **Step 6: Run the tests, `npm run typecheck`, and `npm ci --omit=dev --dry-run`** (`playwright-core` is in it, `@playwright/test` is not). Expected: PASS.
- [ ] **Step 7: Commit** `DISP-317: a planning session can look at a screen`.

### Task 4: Publish pages and show them sealed off

**Files:**
- Modify: migration 072, `src/shared/{types,pages,protocol}.ts`, `src/server/{store,plans,attachments,app,access}.ts`, `src/server/routes/plans.ts`, `src/worker/{mcp,fakeRunner}.ts`
- Test: `test/plan-pages.test.ts`, `test/browser-page.test.ts`

**Interfaces:**
- Consumes: `checkPage`, `Plans.rpc`.
- Produces:
  - Tables `plan_pages(id, session_id, name, kind, UNIQUE(session_id, name))` and `plan_page_versions(id, page_id, version, note, file, size, created_at)`, ids `AUTOINCREMENT`, deleted with the session.
  - Tools `publish_page({ name, path, note?, handled?: { comment_id, reply }[] })` and `restore_page({ name, version? })`, which writes a stored page into `_plan`. RPC methods `publish_page` and `page_content`.
  - `GET /api/sessions/:id/pages` (`read`) → `{ pages: PlanPage[]; comments: PageComment[] }`.
  - `GET /api/page-versions/:id/content` (`read`).

- [ ] **Step 1: Write the failing tests.**

`test/plan-pages.test.ts`:

```ts
it('keeps every version of a page', ...)            // same name twice → versions 2, 1
it('refuses what is not a page', ...)               // over 10 MB, a PDF, a path outside the session folder, a name change of kind
it('refuses a page with errors, with the errors', ...)
it('serves a page to a frame only', ...)
  // sec-fetch-dest: iframe → 200, content-security-policy === PAGE_CSP, x-frame-options SAMEORIGIN, cache-control private
  // sec-fetch-dest: document, or no header → 403 'Open this page in Dispatch.' with no page content
it('keeps the framing ban on every other response', ...)  // '/', '/api/me', the 403 above: DENY and frame-ancestors 'none'
it('serves an image page as an image', ...)               // no frame needed; its type comes from its content
it('lets others read pages, and tells open screens', ...) // second user: 200; the bus sent { t: 'pages', session_id }
```

`test/browser-page.test.ts` (needs a browser): a page inside a stand-in for the app, both with their real headers. It tries `document.cookie`, `localStorage`, `parent.document`, `fetch('/api/me')`, a remote image, a remote prefetch, `window.open`, `top.location` and `location = 'http://<other server>/'`. Expected: the other server gets **no** request, `/api/me` gets none, and the page's own inline script still runs.

- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** The policy, tested in Chrome and WebKit:

```ts
export const PAGE_CSP = [
  'sandbox allow-scripts', "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  'img-src data: blob:', 'font-src data:', 'media-src data: blob:', "form-action 'none'", "base-uri 'none'",
  "webrtc 'block'", "frame-ancestors 'self'",
].join('; ');
```

The `onSend` hook in `app.ts` leaves its framing headers off only when the route sets `reply.framed = true` (a reply decorator, set in this one handler after the frame check). Files go under `attachments/pages/<session>/<uuid>.<ext>`, which the backup already covers. `checkPage` loads the page in a frame with `PAGE_CSP`, through `page.route`, and counts script errors, refused loads and console errors.
- [ ] **Step 4: Fake runner**: a planning session that gets a message with "mockup" publishes a page `Sign in` with a button, an input and two `data-screen` parts, so that the e2e tests have one.
- [ ] **Step 5: Run the tests, `npm run typecheck`, `npx vitest run test/access.test.ts`.** Expected: PASS.
- [ ] **Step 6: Commit** `DISP-317: pages are stored on the server and shown sealed off`.

### Task 5: Comments, from the tap to the agent

**Files:**
- Create: `src/server/pageBridge.ts` (exports `PAGE_BRIDGE: string`)
- Modify: migration 072, `src/server/{store,plans,access,sessionGuard}.ts`, `src/server/routes/plans.ts`, `src/worker/mcp.ts`
- Test: `test/page-comments.test.ts`, `test/browser-bridge.test.ts`

**Interfaces:**
- Consumes: `crop`, the pages of Task 4.
- Produces:
  - Table `plan_page_comments(id, version_id, pin, text, state, reply, handled_version_id, created_at, sent_at)`.
  - Routes, all `sessions` scope and `drive`: `POST /api/page-versions/:id/comments` `{ pin, text }`; `PATCH` and `DELETE /api/page-comments/:id` (drafts only); `POST /api/sessions/:id/page-comments/send` `{ remark?: string }`.
  - Tools `page_comments({ all?: boolean })` (open ones, each with a crop when the element is found) and `answer_comment({ comment_id, done: boolean, note })`.
  - Messages. App to page: `{ dispatch: 'mode', mode: 'use' | 'comment' }`, `{ dispatch: 'pins', pins: { id, n, selector, x, y }[] }`. Page to app: `{ dispatch: 'ready' }`, `{ dispatch: 'pick', pin: PagePin }`, `{ dispatch: 'pin', id }`.

- [ ] **Step 1: Write the failing tests.**

`test/page-comments.test.ts`:

```ts
it('keeps drafts on the server, for the starter only', ...)   // another user's GET has none; their POST is 403
it('sends all drafts as one message', ...)
  expect(message).toBe([
    'Comments on the pages:',
    '',
    '1. (comment 7) "Sign in" version 2, screen "login", at phone width, on button "Continue":',
    'Make this blue.',
    '',
    'And move the logo up.',            // the general remark
    '',
    'Use page_comments to see them with pictures. Say what you did with each: publish_page (handled) or answer_comment.',
  ].join('\n'));
it('keeps the drafts when the message cannot go', ...)        // a session in waiting_input → 409, still drafts
it('sends nothing without drafts or a remark', ...)           // 400
it('a new version lists the comments it handled', ...)        // state handled, reply, handled_version_id
it('refuses to answer a comment of another session, or a draft', ...)
it('cuts what a page says about itself', ...)                 // text to 200, view to 100, selector to 500 characters; x, y clamped to 0..1; line breaks removed
```

`test/browser-bridge.test.ts` (needs a browser): in `comment` mode a tap sends a pick with a selector that finds the same element after a reload, and the page's own click handler does not run; in `use` mode it runs and nothing is sent; the pick carries the nearest `data-screen`, else the hash, else the first visible `h1`; a pin whose element is gone is not drawn and raises no error; a page that defines its own `dispatch` global still works.

- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** The server appends `PAGE_BRIDGE` to the HTML when it serves it, so stored files stay as published. The bridge draws the pins itself, in a shadow root, so they follow scrolling; it listens in the capture phase. The selector is the nearest `id`, then `tag:nth-of-type` steps. Mark drafts as sent only after `sessions.send` returned.
- [ ] **Step 4: Run the tests, `npm run typecheck`, and the access and guard tests.** Expected: PASS.
- [ ] **Step 5: Commit** `DISP-317: comments on a page go to the planning session together`.

### Task 6: The screens

**Files:**
- Create: `web/src/components/planSession.tsx` (start form, page list), `web/src/pages/PageViewer.tsx`, `web/src/pageFrame.ts` (message handling, no React)
- Modify: `web/src/{main.tsx,live.ts,api.ts}`, `web/src/pages/{Activity,Session}.tsx`, `web/src/components/orchestration.tsx` (export `ProjectChips`)
- Test: `test/plan-ui.test.ts`, `e2e/planning.spec.ts`

**Interfaces:**
- Consumes: every route above.
- Produces: route `/s/:id/pages/:pageId?v=<version>`; `readPick(event: MessageEvent, frame: Window): PagePin | null`, which returns null unless `event.source === frame` and the shape is right.

- [ ] **Step 1: Write the failing tests.** `test/plan-ui.test.ts`: `readPick` drops other sources and wrong shapes; the start form names what is missing; the page list shows name, version and time, with drafts counted only for the starter; a comment made on version 1 shows there and not as a pin on version 2.

`e2e/planning.spec.ts`, on the phone viewport:

```
Activity → "Plan a change" → topic, two projects → Start
send "make a mockup" → the Pages tab shows "Sign in"
open it → Use mode: tapping the page's button changes the page
Comment → tap the button → write "Make this blue" → Save; a second one on the input
reload → both drafts are still there → Send 2 comments
the chat shows one message with both; the viewer shows them as sent
```

- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Build the start form** ("Plan a change", beside "New orchestration" in Activity): topic, projects, model and effort as in the orchestration form, and the server's refusal when no worker can do it.
- [ ] **Step 4: Build the Pages tab and the viewer.** A planning session has the tabs **Chat** and **Pages** (with a count); from the wide layout on, the page list is in the side panel. The viewer is full screen:

```
‹  Sign in            v2 ▾
[ Use | Comment ]   [ Phone | Desktop ]
┌──────────────────────────────┐
│        the page (frame)      │
└──────────────────────────────┘
2 comments not sent            [Send]
```

The frame has `sandbox="allow-scripts"` and the content route as `src`. On a screen narrower than the chosen width the frame is scaled down to fit. The comment box is a `Sheet` with the element's text above it. **Send** opens a sheet with the drafts (edit, delete) and an optional remark. An image page is an `<img>` with position pins and no Use mode. People who may not drive the session see no Comment mode.
- [ ] **Step 5: Label the kind** wherever kinds are shown: "planning session" in the session's subtitle, a filter value in Activity, and the project keys in place of one project. The present `planner` stays "planning chat".
- [ ] **Step 6: Run everything**: `npm run typecheck`, `npm run build`, `npm test`, and the whole e2e suite with `--trace off`. Expected: PASS, and the fixture's CSP check stays quiet for the app itself (the viewer's frame may log refusals only for a page that breaks its own policy; the fake page does not).
- [ ] **Step 7: Take screenshots** (phone and desktop, scale 2): start form, Pages tab, viewer in both modes, send sheet. Look at them, and fix what is off.
- [ ] **Step 8: Add planning sessions to the README feature list. Commit** `DISP-317: plan a change, click through its pages and comment on them`.

## After the plan: check with a real agent

The fake runner cannot show that the agent works well. After the owner has agreed to a deploy (server first, then worker; back up first, there is a migration):

1. Plan a small change over two projects from the phone. The agent renders an existing screen, makes a mockup from it and publishes it.
2. Comment on two elements and send. The next version handles both, and says so.
3. Leave a dev server running at the end of a turn. The session goes idle at once, and Claude Code does not start a turn of its own because the shell was stopped.
4. Do the same with a project whose front end needs sample API answers.
