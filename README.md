# Dispatch

A personal, Linear-style tracker for your projects that also runs **Claude Code** on them.

- Projects → one or more GitHub repos → backlog items and bugs, with per-project **importance**
  (4 levels) and **effort** (t-shirt by default) scales.
- **Sources**: capture a retro, skill-run report or user report (reporter + version tag), and split
  it into linked items, by hand or with Claude.
- Mark items and **start a batch**: one Claude Code session (with superpowers) works on one branch
  and opens one PR per changed repo.
- A session that finds a **bug** files it, or comments on the open item that covers it, and fixes it
  in the same PR when the fix is small. Bigger ones stay filed, as do items on hold or held by
  another session.
- Or open a **planning chat**: Claude reads the code and the tracker and proposes the next batch as
  a card you edit and start.
- Or **plan a change** first, also over several projects: Claude reads the code, asks what is open and
  shows mockups that you click through on your phone. Tap a place on a page to comment on it.
- Sessions are normal multi-turn Claude Code. Claude's questions and plan approvals show up as
  cards, with a **push notification** to your phone. **Activity** shows all running work across
  projects and the open item discussions (drag one left, or **Close** on desktop, to close it; one
  untouched for 10 days drops out). Its search box finds older chats by their words, project, kind
  and dates.
- **Manual tests for later**: select text in one of Claude's messages (or tap **Add a test**) to note
  what you still have to test by hand, then **Move to Finalize**: the session is complete and leaves
  your Inbox, and its tests wait on the **Finalize** page until you tick them off. A failed one
  reopens the session with what you saw, or becomes a bug. The list never sends a push.
- If a worker's Claude account is logged out, the session shows the steps to sign in again on that
  machine and a **Retry** that resumes the session where it stopped. Settings shows each account's
  state.
- Review the PR diff on your phone and **merge** on GitHub, or merge locally on the worker and push.
- A project's **PRs** tab lists every open pull request of its GitHub repos, also the ones no
  session opened (yours, a dependency bot's): each row says which item it belongs to, or "No item".
  The list is synced on a timer and with ↻. Open one for its diff and checks, and **Approve** it:
  the approval is kept in Dispatch and sent to GitHub as your review (GitHub takes no approval of
  your own PR; Dispatch keeps it and says so). A PR with no session merges on GitHub only: its
  repo's deploy command does not run, a repo with a generate command cannot merge it here, and no
  agent works on it until an item starts that work.
- An **Assistant** tab (Haiku by default) that runs the tracker for you: "new project Decks for
  github.com/me/decks", "read ~/notes/retro.md and file the issues under Decks". It changes
  projects, repos, items and sources at once. To start agent work it shows a card you confirm. It
  can read files only in `ASSISTANT_READ_DIRS` and cannot edit files or run commands.
- **Discuss this** on any item: a read-only Haiku chat (`DISCUSS_MODEL`) that knows the item and the
  repo's `CLAUDE.md`, and can read the code in the project's repos (or the folder an imported source
  came from). It never changes anything; starting work stays on the item page.
- Planning and discussion chats can **reach other projects**: to search one, read one of its items
  or comment on it, Claude asks you first with a card that shows the request (or the exact comment).
  Nothing is read or written without your yes. Scheduled planner runs cannot do this.
- **Local repos** (no GitHub): add a project repo as a folder path (inside `LOCAL_REPO_DIRS`).
  Agents push their branches into that folder; Dispatch shows the branch for review (diff on the
  phone) and merges it by pushing the default branch back (the folder's working tree must be clean;
  set `receive.denyCurrentBranch updateInstead` there if the branch is checked out).
  The same repo can have a copy on several workers, each at its own path (add the folder on the
  other worker, or set the path in the repo's settings). Sessions run only on a worker whose copy
  checks out (same repo, still there), and merges land in the copy on the worker the session ran on.
- **Live test progress**: while a repo's check command runs before a merge, the session shows the
  step, the last finished test file, passed and failed counts, and the time left, estimated from
  earlier passing runs of the same command (vitest, playwright and pytest output is read; any other
  command still gets the time estimate). Runs answered from a cache are left out of the estimate.
  The check runs without locking the repo, for up to `CHECK_TIMEOUT_MIN` on the worker; if the
  default branch moved on meanwhile, nothing is pushed and you merge again.
- **Check before done**: when a work session's turn ends, the check command of each repo the
  session changed runs in its worktree before the turn is reported done (with the same live
  progress). A failure goes back to the agent with its output as the next turn, up to
  `CHECK_RETRIES` fix turns; then you get a push that it still fails. An unchanged worktree is not
  checked again. A batch can turn this off ("Run the repo's check before done").
- **One check at a time**: a worker runs at most `MAX_CONCURRENT_CHECKS` turn or merge checks at
  once (1 by default); the others wait in turn, and their session shows "check waits for another
  check on this worker". A stop ends a waiting check. The agents' own work is not limited.
- **Check levels**: a repo can also have a quick check command (lint plus a smoke set). Where
  GitHub CI runs the full suite on the PR, a turn's end runs only the quick check (or none); local,
  hosted and CI-less repos run the full check. A check does not run again on files it already
  passed on: not after the agent ran the same command itself, and not at a merge in Dispatch whose
  tree a session check or a green GitHub CI run on the PR head already tested. The session says
  which level ran, on which tree, and how long it took.
  An orchestrator sees each repo's commands and can set a step's level (full, quick or none), e.g.
  quick in each step and full in the last; a change reaches a running step at its next turn.
- **Generated files at merge**: a repo's generate command (repo settings) runs in the merge
  checkout after the merge and before the check, with `DISPATCH_ITEMS` set to a JSON file of the
  project's items (the merging batch's items done). Its changes to the repo's generated files
  (e.g. `backlog.md`) go into the merge commit itself; a failure blocks the merge, and so does a
  branch that edits a generated file by hand. Such repos always merge in Dispatch, never on GitHub.
- **Deploy after merge**: a repo's deploy command (repo settings) runs on the session's worker
  each time Dispatch merges into its default branch, by auto-merge or by you. A local repo deploys
  from its folder, other repos from a fresh checkout of the merged branch; `DISPATCH_DEPLOY_SHA`
  holds the merged commit. A deploy script that builds from some other checkout must bring it to
  that commit first (fetch and fast-forward) and build `DISPATCH_DEPLOY_SHA`, not that checkout's
  `HEAD`: nothing else updates it after a merge. Deploys of one repo run one at a time. The result goes into the session,
  and the push says "merged and deployed" or that the deploy failed, with the end of its output.
  The deploy may restart the server itself: the worker keeps the result and reports it when the
  server is back. If it restarts the worker, do that last, detached (e.g. `systemd-run --user …`),
  and only once the worker runs no deploy: a restart kills a running deploy. The deploy of an
  orchestration's step that a worker restart cut off runs again, once, when the worker is back.
  Whatever a deploy, setup or check command leaves running in its process group is killed about
  half a second after the command ends, so a test server cannot outlive it: a service started with
  a plain `&` or `nohup` dies with it. To keep a service, start it outside the group, with
  `setsid` or `systemd-run --user`, or let Docker or systemd run it.
- **Usage limit**: a session whose turn stops on its Claude account's usage limit (the five-hour
  or weekly limit) is not done. It shows "Waiting for limit" with the reset time, and goes on by
  itself after the reset; a message from you makes it try at once. Until then nothing treats it as
  finished: no auto-merge, no "waiting for you". While it waits it keeps its worker slot and its
  worktree until the reset, so it counts against the worker's `max_concurrent` and can hold back
  other batches on that worker, also batches on another Claude account that could run now. If you
  start a new batch with its items instead, the old session is stopped and marked as interrupted,
  which frees its slot. Auto-merge runs only after a clean turn
  end: after a turn that ended with an error, or a wait you interrupted, the merge waits for you.
- **Accounts**: several GitHub accounts (a project picks one; its repos and commits use it) and several
  Claude accounts (a project has a default and an allowed list; a batch can pick another allowed one; a
  session keeps its account). SSO accounts log in once with `CLAUDE_CONFIG_DIR=… claude`. The Assistant
  has its own account setting. Secrets stay in env; see `.env.example`.
- **Several people** on one install (sign-in proxy with `AUTH_USERS`): each person connects their own
  GitHub account (Settings → Your GitHub), and the sessions they start clone, push, open PRs and merge
  as them. See [Several people](#several-people).
- **Disable a project** (the lock on the project page, or its Settings): it becomes read-only. Every
  write to it is refused (app, API, `/mcp` and the agents' tools) with a message that says how to
  enable it; reads still work. Its schedules pause and come back as they were when you enable it.
  Its queued sessions wait; a running session goes on until you stop it.
- **Cost and time**: what the sessions cost and how long their agents worked, for all projects
  (Projects → Costs) and for one project (its Sessions tab → Cost and time): per item, per item
  type and per tag, for all time or the last 30 or 90 days, ordered by cost or by time. A session
  that covers several items gives each an equal share; a project's total is all of its sessions,
  and sessions with no item (planning chats) or no project (Assistant chats, orchestrators) have a
  line of their own. Run time is the agents' working time, without queue time or time spent
  waiting for your answer. The same numbers: `GET /api/costs` and `GET /api/projects/KEY/costs`
  (`?days=30` for a period).
- Links in item text open in the app: repo files (markdown rendered, images shown), and `#anchor`
  links to other items imported from the same backlog.

Design spec: [`docs/superpowers/specs/2026-10-14-dispatch-design.md`](docs/superpowers/specs/2026-10-14-dispatch-design.md).

## Getting started

Dispatch has two parts. The **server** is the app you open (projects, backlog, sessions, push
notifications) and keeps the data; it holds no Claude login and runs no agents. A **worker** runs
the Claude Code sessions, with your Claude login and git, and connects *out* to the server. Run both
on one machine to start; add workers on other machines when you need them.

| You want | Use |
|---|---|
| To try it, or one always-on box | [One machine with Docker](#one-machine-with-docker) |
| The app always up, agents on the machines that have the tools (a Windows desktop with Office, a Linux VM) | [Distributed setup](#distributed-setup) |
| Sign-in through your SSO (Authelia, Authentik, …) | [Sign-in behind a proxy](#sign-in-tokens-and-claude-connectors) |

Illustrations (open the HTML files for light and dark versions):
[one machine](docs/illustrations/one-machine.html) ·
[distributed](docs/illustrations/distributed.html) ·
[behind a sign-in proxy](docs/illustrations/proxy-routes.html).

### One machine with Docker

![One machine: the server and one worker as two containers](docs/illustrations/one-machine.png)

You need Docker with Compose, a Claude subscription (or an API key), and optionally a GitHub token.

```bash
git clone https://github.com/<you>/dispatch && cd dispatch
cp docker/server.env.example server.env
cp docker/worker.env.example worker.env
# one shared secret between the two:
T=$(openssl rand -hex 32)
for f in server.env worker.env; do sed "s/^WORKER_TOKEN=.*/WORKER_TOKEN=$T/" $f > $f.new && mv $f.new $f; done
```

1. In `server.env`, set `APP_PASSWORD`, and `GITHUB_TOKEN` if you use GitHub (a fine-grained token
   with *Contents* read/write, *Pull requests* read/write and *Actions* read, on your repos; a
   classic token with `repo` works too).
2. In `worker.env`, set `CLAUDE_CODE_OAUTH_TOKEN`: run `claude setup-token` on your own computer and
   paste the token (to bill the API instead, set `ANTHROPIC_API_KEY`). Set the same `GITHUB_TOKEN`
   and your commit name and email. To try the app without using Claude, set `RUNNER=fake`.
3. Start it and open the app:

   ```bash
   docker compose up -d --build
   open http://localhost:3000            # sign in with APP_PASSWORD
   ```

4. Make a project, add a repo (`owner/name`), add a few items, and start a batch, or ask the
   planner what to do next (**Plan** on the project).

**Scheduled runs.** On a project's Sessions tab, **Add schedule** makes the planner run at set times
(for example every night at 02:00). Each schedule has its own scope in prose (modules, tags, "triage
new bugs first"), a limit on the number of batches per run, and run options for those batches. The
run asks nothing. It starts the batches it picks, or nothing if no work fits. It never starts items on
hold, in progress or in review, and it cannot take an item off hold. It can triage items when the
scope says so. The run shows in the session list, and its last message is the result. Times are in
the server's time zone: `TZ`, default `UTC` in Docker (see [Configuration](#configuration)). A run missed while the server was down
starts when the server is back, if that is less than 6 hours after its time.

**Planning session.** To work out a change before anything is built, also over several projects:
**Activity → Plan a change**. You give the topic (a few words are enough), the projects, and the
model and effort (as set for the orchestrator, unless you pick others). It is a session of its own,
started from Activity; the planning chat above picks the next batch and is something else.

- *What it can do.* It has a checkout of each repo in a folder of its own, set to the newest default
  branch at every message. It reads the code and the trackers, can run a project there and look at
  its screens in a browser, and asks you what is open. It has no GitHub access and no way to publish
  code, and it does not change items. It has no MCP server but
  Dispatch's own, whatever your Claude settings, plugins or claude.ai connect. A dev server that it
  leaves running as a background task of Claude is stopped at the end of a turn; one that a command
  detached by itself (`nohup … &`) is not, and Claude is told not to do that.
  A restart of the worker's systemd unit closes such leftovers, as it stops everything in the unit.
- *Pages.* Its mockups, diagrams and pictures come in the session's **Pages** tab, each with all its
  versions. An open page has two modes: **Use** (try it: buttons and screens work) and **Comment**
  (tap a place and say what should change). **Phone** and **Desktop** set the width.
- *Comments* stay unsent, and only you see them, until you press **Send**: then they go to the
  session together, as one message. The next version answers each one: done, or not done and why.
- *Pages are sealed.* A page is one file that loads nothing from elsewhere. It runs in a frame that
  cannot read Dispatch, act as you or load anything from the network, and it does not open outside Dispatch.
  Two known limits, which the owner accepted. A page can make the browser look up a host name of
  its choice, and such a name can carry a little data. And no browser has a policy against WebRTC, so a
  script in front of the page blocks it by a list: every way we know of is tested, but a page written to
  attack may find another, and send what is in it or typed into it. So keep real data and passwords out of a page, as Claude is told to.
- *The plan* is kept by Dispatch, not by the chat: a title, a summary, a main repo and **phases**, each
  with a goal, an outline, "done when", notes and items. Claude writes it down while you talk, and
  gets all of it, with the open notes, at every message. A remark about another phase becomes a note on
  that phase at once. See it in the session's **Plan** tab, under **Plans** in the desktop menu, or on
  top of **Projects** on a phone. Only who started the session changes it; everybody reads it.
- *No phase is lost.* Claude can add, reword and reorder phases that have not started. It cannot
  remove or merge one: it asks you, on a card. A plan closes only when every phase is done or
  dropped, and a dropped one stays visible, with why.
- *Finish plan.* Claude proposes the documents and the items of the next phase. You see a summary,
  open each piece, and can leave some out. Nothing is made before you press **Create**. When something
  goes wrong halfway, the summary says what is made and what is not, and **Continue** makes the rest,
  nothing twice. The plan can go on changing: Finish it again, and you get only the differences.
- *Documents.* The main repo gets the plan with its phases and approved pages; each other repo
  that changes gets its own part. They go in `docs/plans/<date>-<name>/`, unless the repo's
  instructions name another place. Dispatch writes them, as you, on a branch of a **documents
  batch** ("Plan documents: …"), one per project, for you to review and merge as any batch. It
  never writes over a file of yours: when one is there already, Create stops and names it. No agent
  works in it unless you write to it, it runs no deploy, and it completes itself once all is
  merged. The plan in Dispatch is the one that counts: Dispatch writes the whole document again at
  every update. When somebody changed one by hand since, or put another file in its place, the
  update stops before it writes anything and shows you the change: **Take it into the plan** gives
  it to Claude in the planning chat, who proposes the documents with it; **Write over it** goes on
  without it. A document that was deleted by hand is written again. A worker from before this check
  is refused until you update it.
- *Phases.* One runs at a time, and it starts when the plan's documents are merged. **Start
  phase** opens an orchestration with the goal filled in from the plan (see the next part).
  **Create and start** merges the documents when their checks pass and starts then; when you close
  one of the reviews, or Claude changed the phase's text or notes after you pressed it, it does not start,
  and says so. A goal that you typed in the start form is for the phase as it was then: when the phase
  changes first, it starts with the goal of the plan, and the chat keeps what you typed. What else you
  picked, such as the cost limit, stays until the phase starts. **Create and start** has no form: it
  says which cost limit the phase gets. The orchestrator sees the whole plan, with the phase it builds marked. A phase that has
  only an outline gets its items then: it asks you what is open, files them, and proposes its steps.
- *How a phase ends.* The orchestrator writes down what was built, what differs from the plan and what
  the next phase must know. When the goal is met, the phase is done once you mark the orchestration
  complete, or press **Mark phase done** on the plan; that button is also there when all its items are
  done without an orchestration. When something is left, you choose on the plan:
  **Go on with it** (the same orchestrator plans the rest), **Move the rest to a later phase** (what is
  left becomes a note there, and the open items go along), or **Call it done**. When you stop the
  orchestration halfway, its phase is ready again and says why; the next one that
  starts on it is told what the first one had handed over. When you write to an orchestrator that
  had finished, its phase is open again until it finishes once more. Once a phase is done, the next one is in Needs you, with one
  push; **Later** takes it out, and it stays on the plan. It also stops a start that was to come after
  documents that Dispatch is writing: those are written, and the phase does not start.
- *The look ahead.* Before it ends, the orchestrator reads every phase that is left against what was
  built, and says of each one that it stays, or what should change, and why. Dispatch does not let it
  finish without that, nor when a phase or its notes changed since it got the plan: it is told the new
  text first. A change is a card on the plan, with the new text and what it says now:
  **Change phase 3** or **Keep it as it is**. Nothing changes before you answer, and a phase with a
  change that waits does not start. A change that you declined is not asked again while the phase says
  the same. When you merge another phase into that one, or drop it, its change
  is over without an answer, and the planning chat or the phase says so.
- *The documents between phases.* They say what a phase left and how the later ones changed, once they
  are written again: **Update the documents and start** in the start form does that. Dispatch
  writes them from the plan, merges them when their checks pass, and then starts the phase with
  what you picked. **Start without** leaves them as they are. On a plan that is closed the button is under Documents.
  A proposal of Claude's that is older than the plan gives way to it. When Dispatch stops while it
  writes, you get one push, and the plan has the reason with **Continue** and **Put it away**.
- *Page versions.* When a plan closes, each page keeps its newest version, and those with comments or
  in a document. The others are deleted.
- *It needs* a worker of this version with a Chrome or Chromium: `BROWSER_PATH`, or else the usual
  places (see [Configuration](#configuration)). The start form says when no connected worker has one.
  To see the pages, open Dispatch over https (or on localhost) in a current browser; on an iPhone or
  iPad, iOS 16.4 or newer. Over plain http, or in an older browser, a page does not show.

**Orchestrator.** For a goal that takes several batches, also over several projects: **Activity →
New orchestration**. You give the goal, the projects it may work in, how many batches may run at
once, the model and effort of the orchestrator itself (your usual choice is in **Settings →
Orchestrator**; Default, Fable, Opus or Sonnet, where "Default" is the server's default model), and the run options of its batches. It is a session of its own, with a plan on its page. A small
model (the worker's `ASSISTANT_MODEL`) writes its short title from the goal once, when it is
created; if that fails, the title is the first words of the goal. You can change the title in its
**Settings**, and a title you give stays.

- *Plan.* It reads the trackers and the code of those projects, asks you what is unclear, files
  missing items, and proposes a plan of steps. One step is one batch in one project; a step can
  wait for other steps, also in another project. Nothing starts before you press **Approve plan**.
- *Run.* It starts each step as a normal batch, when the steps before it are merged (and deployed,
  where the repo deploys). Dispatch wakes it when a step is done, fails or waits for your review;
  between those it uses no worker time. When every step is finished it writes the result and
  closes. Write to it at any time; a change of the plan needs your approval again.
- *Rules the server keeps*, whatever the orchestrator does: only the projects you gave it, and none
  that is disabled; only steps of the approved plan, each started once; the limit of batches at
  once; no item that is on hold, closed, in review or in another open batch; it never merges, and it
  edits no files itself. Its batches run as you.
- *Its items.* A merge closes a step's items. An item that is still open when its step is done
  (nothing to merge), the orchestrator sets to done itself when the work is complete, with a
  comment that names the step and the pull request. What needs your review or a decision it puts
  in review or on hold. It does this only for items of its own done steps: never an item on hold,
  a closed one, or one that a session still works on.
- *A failed step* holds the steps that wait for it, and you get a push. On the step's menu:
  **Retry** (a new batch) or **Skip** (the steps after it go on). A failed batch that already has a
  pull request is retried from its own page, and stays the step's batch. **Pause** starts no new steps and
  keeps what happens meanwhile for it; **Stop** ends it, and can stop its running batches too.
- *Its batches' questions.* A batch that asks a question or wants its plan approved asks the
  orchestrator first (switch this off in the start sheet to get them all yourself). It answers
  from the plan and what you told it; the batch's chat shows "Answered by the orchestrator", with
  **Overrule** to send your own answer after it. What it cannot settle it passes to you, and so
  does Dispatch when it leaves a question open at the end of its turn, does not answer within 10
  minutes, or is paused or stopped. Until then the question is not in your Inbox, and you can
  still answer it in the batch.
- *A stopped merge* (a failed check, conflicts) or a batch that ends with no pull request: it may
  write to that batch, at most 3 times per step, before the step is yours. A message to a batch
  that still works waits until its turn ends; if the batch closes or asks a question first, the
  message is dropped and the orchestrator is told.
- *Notifications.* Its batches send you nothing themselves: their news goes to the orchestrator.
  A batch that is merged (and deployed) is completed without a push, and the orchestrator checks
  its result. You are told only what needs you: a decision, a failure it cannot fix, a blocker, or
  a batch that waits for you; things that come together arrive as one push. At the end you get one
  "finished" push. What it handled quietly is in the **Quiet log** on its page. Set **Notify me
  about its batches** to *Every batch* to get each batch's own notices instead.
- *Cost limit* (optional): what it and its batches may cost together. At the limit it is paused and
  you are told: running batches go on, no new step starts. Raise the limit in its **Settings**,
  then Resume.
- *Settings* on its page change while it runs: its title, batches at once, the cost limit, whether it answers
  its batches, the projects (one that a step works in stays), and what happens when a step's batch
  is done (leave for review, or auto-merge). The merge setting applies from the next merge on: to
  steps that start later and to batches still at work. A change that already waits for your review
  keeps waiting; merge it yourself. It is told what changed.
- *Timers*: it can ask Dispatch to wake it later (5 minutes to 7 days, 3 at once) for something
  nothing else reports, such as a nightly build. Its page shows when. After 12 timers in a row
  with nothing else happening it must tell you what it waits for.
- The **Assistant** can propose an orchestration as a card ("plan the auth rework over HC and
  DISP"); you start it from the card.
- In **Activity** its batches are folded under its row. A batch that needs you shows at once.
- The Inbox shows an orchestrator only when it needs you: a plan to approve or a question, or a
  failed step.

Not there yet: its own read-only checkouts use the GitHub account of the first project in its list; and a local repo is
read only if it is on the orchestrator's worker.

The **phone app** and **push notifications** need HTTPS: put a reverse proxy in front and set
`PUBLIC_URL` to the https address ([Caddy example](docs/examples/Caddyfile)). Then open the address
on the phone and add it to the home screen. Data is in the Docker volumes (`dispatch-data` for the
server, `workspaces` and `claude-home` for the worker).

### Distributed setup

![Distributed: one server behind HTTPS, workers on other machines connecting out](docs/illustrations/distributed.png)

**1. The server**, on an always-on host (a VM, a NAS, a cloud box):

```bash
cp docker/server.env.example server.env    # APP_PASSWORD, PUBLIC_URL=https://dispatch.example.com, GITHUB_TOKEN
docker compose -f compose.server.yml up -d --build
```

Put HTTPS in front ([Caddy example](docs/examples/Caddyfile)); the worker socket `/worker` and live
updates are ordinary WebSocket/HTTP traffic and pass through. `compose.server.yml` also runs a
nightly backup of the database into `./backups` (14 days kept). `WORKER_TOKEN` in `server.env` is
optional here: workers get their own tokens.

**2. A worker for each machine.** In the app, **Settings → Workers → New worker**: give it a name
(`linux`, `desktop`) and a description the planner reads ("Windows desktop, has PowerPoint, often
asleep"). Copy the token it shows once (`dsw_…`).

Setting up the machine itself is the longer part. **Settings → Workers → Set up a new worker** has the
steps below as a page, and a prompt you paste into an LLM (Claude Code, say) on the new machine, which
then walks you through them: it clones the code, writes the config, checks the Claude and GitHub
sign-ins and starts the service. The prompt holds the server address, the build and the worker's name
and description, never a token: you paste that into the config file yourself.

*With Docker* (a Linux VM, a server):

```bash
cp docker/worker.env.example worker.env
# SERVER_WS_URL=wss://dispatch.example.com/worker, WORKER_TOKEN=dsw_…, CLAUDE_CODE_OAUTH_TOKEN, GITHUB_TOKEN
docker compose -f compose.worker.yml up -d --build
```

*Without Docker* (a desktop, so agents can use its programs; under WSL they can run Windows tools
such as PowerPoint): Node 24 or newer and git, then

```bash
git clone https://github.com/<you>/dispatch ~/dispatch && cd ~/dispatch && npm ci --omit=dev
cp docker/worker.env.example ~/.config/dispatch/worker.env    # SERVER_WS_URL, WORKER_TOKEN=dsw_…
```

and run it as a service with [this systemd unit](docs/examples/dispatch-worker.service). Without
`CLAUDE_CODE_OAUTH_TOKEN`, a worker on your own machine uses your normal Claude Code login.

The worker shows as online in **Settings → Workers**. On each project, **Settings → Where work runs**
sets its default worker and the rules the planner follows when it proposes where a batch runs. A
session for a worker that is asleep waits in the queue and starts when the worker connects.

**One worker, several servers** (separate environments, each with its own server and app): give the worker a
[`worker.json`](docs/examples/worker.json) with one entry per server (address, token file, the
folders and accounts that server may use) and set `WORKER_CONFIG` to its path. Its session limit
counts over all servers.

### Repos hosted by Dispatch

A project's repo can live on GitHub, in a folder on one worker (a local repo), or in Dispatch itself.
A **hosted** repo is kept by the server (`DATA_DIR/git`, included in the nightly backup):

- Add it in the project's **Settings → Repos → Keep the repo in Dispatch**: empty, or copied from
  a GitHub repo.
- Workers clone it from the server and push their session branches back to it
  (`/git/r<id>.git`, with their worker token), so it works with any worker, also one that has no
  GitHub access.
- You review the branch in Dispatch (files and diffs) and **Merge** there; the server merges, with
  no worker needed. With a check command, the session's worker merges instead and runs the check
  first.
- Optionally link a **GitHub repo** (for example on an enterprise GitHub): every merge in Dispatch
  is pushed to it, or you can **Open a PR on GitHub instead** and review there. When that PR is
  merged, the result comes back into Dispatch's repo.

For an enterprise GitHub, set `GITHUB_GIT_BASE` and `GITHUB_API_URL` on the server. Behind a sign-in
proxy, route `/git/` around the browser sign-in like `/worker`.

## Configuration

All settings are environment variables (`server.env`, `worker.env`). Any secret can also come from a
file: `NAME_FILE=/run/secrets/name` (swarm and Kubernetes secrets).

**Server**

| Variable | Default | What it does |
|---|---|---|
| `PUBLIC_URL` | `http://localhost:3000` | The address you open the app on. https for the phone app, push and the Claude connector. |
| `APP_PASSWORD` / `APP_PASSWORD_HASH` | | Sign-in password (hash: `node src/server/hash-password.ts 'pw'`). |
| `WORKER_TOKEN` | | Token of the worker "default". Other workers get tokens in Settings → Workers. |
| `GITHUB_TOKEN` or `GITHUB_ACCOUNTS` + `GITHUB_ACCOUNT_<NAME>_TOKEN` | | The server follows PRs and merges with it. |
| `VAPID_SUBJECT` | `mailto:admin@example.com` | Sender of push notifications. |
| `PORT`, `DATA_DIR` | `3000`, `./data` | Where it listens and keeps the database. |
| `GITHUB_POLL_SECONDS` | `120` | How often PRs are checked. |
| `GITHUB_PR_SYNC_SECONDS` | `300` | How often the open PRs of every project's GitHub repos are listed for the **PRs** tab (`0`: only when the tab is opened or refreshed). |
| `GITHUB_GIT_BASE`, `GITHUB_API_URL` | `https://github.com`, `https://api.github.com` | Another GitHub (enterprise) for hosted repos' upstreams. |
| `AUTH_MODE` | `password` | `proxy` behind a sign-in proxy; `DISABLE_AUTH=1` turns sign-in off (testing only). |
| `TRUSTED_PROXIES`, `AUTH_USERS`, `AUTH_HEADER`, `PROXY_SECRET`, `PROXY_SECRET_HEADER` | | Proxy mode, see [Sign-in](#sign-in-tokens-and-claude-connectors). |
| `DISPATCH_OWNER` | first of `AUTH_USERS` (proxy mode), else the single user | The install owner's user name: they manage projects and settings, inherit everything from before users, and may use the server's `GITHUB_TOKEN` / `GITHUB_ACCOUNTS`. Set it in proxy mode: without it and without `AUTH_USERS`, the first person to sign in through the proxy becomes the owner. |
| `DISPATCH_SECRET_KEY` | a `secret.key` file beside the database | Key for the GitHub tokens people connect (64 hex characters, e.g. `openssl rand -hex 32`). Keep it apart from the data; with another key the stored tokens cannot be read until the old key is back. |
| `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` | | A GitHub OAuth App for "Connect with GitHub" (Settings → Your GitHub). Its callback URL is `PUBLIC_URL/api/github/oauth/callback`. Without it, people paste a token. |
| `TOKEN_REMOTE_SCOPES` | `read,tracker` | What personal tokens may do from another machine. |
| `TOKEN_FULL_ACCESS_FROM` | `127.0.0.0/8,::1` | Addresses and IPv4 CIDRs where personal tokens get all their scopes. |
| `TZ` | `UTC` (Docker) | Time zone of scheduled runs, e.g. `Europe/Berlin`. In Docker the compose files set it, so put it in the shell or the `.env` file next to them, not in `server.env`. |
| `UPDATE_REPO` | the `origin` of the server's checkout | Dispatch's own repo on GitHub (`owner/name`), where it looks for new versions. A server from an image must set it. See [Updates](#updates). |
| `UPDATE_BRANCH` | `main` | The release branch. Only its commits are installed. |
| `UPDATE_POLL_MINUTES` | `30` | How often the server looks for a new version. `0`: only on "Check now". |
| `UPDATE_GITHUB_ACCOUNT` | the first GitHub account | The account that reads `UPDATE_REPO`. A public repo needs none. |
| `DISPATCH_VERSION` | | The commit that runs. Read only when the code is not a git checkout: an image (a build argument of the Dockerfiles). A checkout always says its own `HEAD`. |
| `UPDATE_INSTALL_COMMAND` | `npm ci`, then `npm run build` | Replaces the install and build steps of an update of a checkout. It gets `DISPATCH_UPDATE_ROLE` (`server` or `worker`), `DISPATCH_UPDATE_SHA` (the commit the checkout is on now) and, when it runs to put the old version back, `DISPATCH_UPDATE_ROLLBACK=1`. |
| `UPDATE_READY_SECONDS`, `UPDATE_SETTLE_SECONDS` | `90`, `10` | How long a new version has to start, and how long it must then stay up to count as healthy. |

**Worker**

| Variable | Default | What it does |
|---|---|---|
| `SERVER_WS_URL` | `ws://localhost:3000/worker` | The server's worker socket (`wss://…/worker` behind HTTPS). |
| `WORKER_TOKEN` | | The worker's token (`dsw_…`, or the server's `WORKER_TOKEN` for "default"). |
| `WORKER_CONFIG` | | A JSON file for a worker that serves several servers ([example](docs/examples/worker.json)). |
| `MAX_CONCURRENT_SESSIONS` | `3` | Agent sessions at once on this worker (over all its servers). |
| `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY` | | Claude login. Without either: the machine's own Claude Code login. |
| `CLAUDE_ACCOUNTS` + `CLAUDE_ACCOUNT_<NAME>_…` | | Several Claude accounts (see `.env.example`). |
| `GITHUB_TOKEN` or `GITHUB_ACCOUNTS` + … | | Clone, push and open PRs. |
| `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_…` | | Commit identity. |
| `CHECK_TIMEOUT_MIN` | `120` | How long a repo's check command may run (before a merge, or before a turn is reported done). |
| `DEPLOY_TIMEOUT_MIN` | `30` | How long a repo's deploy command may run after a merge. |
| `MAX_CONCURRENT_CHECKS` | `1` | Turn and merge checks at once on this worker (over all its servers); the others wait in turn. |
| `CHECK_RETRIES` | `3` | Fix turns an agent gets when the check fails at the end of its turn, before you are told. |
| `WORKSPACES_DIR` | `./data/workspaces` | Clones and session worktrees, in `servers/<name>/` per server. A worker that finds the old layout (`sessions/`, `cache/`, … right in this folder) moves it once to its first server's folder at start; the file `legacy-server` records which. |
| `LOCAL_REPO_DIRS` | | Folders that may hold local repos (no GitHub); off when empty. |
| `ASSISTANT_READ_DIRS` | | Folders the Assistant and imports may read. |
| `REPO_ENV_DIR` | `~/.config/dispatch/repo-env` | This machine's env files per repo, in `<owner>/<name>/` (local repos: `local/<name>/`, hosted: `hosted/<name>/`). They are copied into every new worktree (session, merge check, deploy) before the setup command runs. Only files git ignores are copied. Commands get the folder as `DISPATCH_REPO_ENV_DIR`. With `WORKER_CONFIG`: a `repo_env_dir` key, at the top level or per server. |
| `ASSISTANT_MODEL`, `DISCUSS_MODEL` | `haiku`, `haiku` | Models of the chats. Agent sessions run on the server's default model (Settings → Default model; Opus at medium effort at first), or on the model picked for the batch. A worker refuses a session that comes without a model. `AGENT_MODEL` is no longer read. |
| `AGENT_PLUGIN_DIRS`, `AGENT_SETTING_SOURCES` | (the image adds superpowers) | Plugins and which Claude settings agents load. Plugins are separated by `:`, each a folder or a Claude plugin name such as `superpowers@claude-plugins-official`, which follows plugin updates. |
| `AGENT_OPTIONAL_PLUGINS` | | Plugins a batch turns on with a checkbox on its run options card, as a JSON list: `[{"name":"ponytail","plugin":"ponytail@ponytail","env":{"PONYTAIL_DEFAULT_MODE":"full"},"off_env":{"PONYTAIL_DEFAULT_MODE":"off"}}]`. `plugin` takes the same forms as in `AGENT_PLUGIN_DIRS`. `env` is set for a batch with the tick, `off_env` for every other session. Planners, orchestrators and chats never get the plugin. When `AGENT_SETTING_SOURCES` includes `user`, a session without the tick also has the plugin switched off in `enabledPlugins`. The card shows a checkbox only for the plugins of the batch's worker. |
| `AGENT_SKILLS` | | Skill folders work sessions may load, separated by `:`. For skills in `~/.claude/skills` when `AGENT_SETTING_SOURCES` leaves out `user`. |
| `AGENT_EXTRA_PATH`, `WINDOWS_PATH` | | Tool folders for agents; under WSL the Windows PATH is added unless `WINDOWS_PATH=off`. |
| `BROWSER_PATH` | (searched) | The Chrome or Chromium that planning sessions look at screens and pages with. Without it: `google-chrome`, `chromium` or `chromium-browser` on the PATH, then the newest Chromium that Playwright downloaded in `~/.cache/ms-playwright`. See [Tools for agents](#tools-for-agents). |
| `IDLE_CLOSE_MINUTES` | `10` | Close an idle Claude process after this long (it resumes on the next message). |
| `RUNNER` | `claude` | `fake`: a scripted agent, to try the app without Claude. |
| `UPDATE_BRANCH`, `UPDATE_GITHUB_ACCOUNT` | `main`, the first GitHub account | The release branch of Dispatch's own repo, and the account that fetches it: for the worker's own update, and for the check and the `DISPATCH_UPDATE_BRANCH` of a server update it runs. Set `UPDATE_BRANCH` to the same branch as on the server. `UPDATE_INSTALL_COMMAND`, `UPDATE_READY_SECONDS` and `UPDATE_SETTLE_SECONDS` work as for the server. See [Updates](#updates). |
| `DISPATCH_VERSION` | | The commit a worker from an image runs (a build argument of `Dockerfile.worker`). A checkout always says its own `HEAD`. |
| `SERVER_UPDATE_COMMAND` | | The command that updates a server that runs as an image. With `WORKER_CONFIG`: a `server_update_command` key per server. |
| `UPDATE_TIMEOUT_MIN`, `UPDATE_HEALTH_MIN` | `20`, `5` | How long that command may run, and how long the server may then take to come back on the new commit. Both can count twice (the update, then the way back), and the server waits 60 minutes for the result: keep twice their sum under that. With a health time of 5 minutes, that is a command time of at most 24 minutes. |
| `RELEASES` | | JSON list of releases this worker may run: `[{"repo", "label_prefix"?, "command"?, "notes"?, "tag_prefix"?, "version_file"?, "channels"?}]`. `label_prefix` defaults to `rel:`; `{version}` in `command` is replaced. Without `WORKER_CONFIG` only; with it, use a `releases` key per server. See [Releases](#releases). |

## Architecture

```
server  (Fastify, node:sqlite, web-push, Octokit)  — API, PWA, SSE live updates, GitHub sync/merge
  ⇅ internal WebSocket (WORKER_TOKEN)
worker  (Claude Agent SDK, git, gh)                — Claude sessions, git worktrees, local merges
web/    (React, Vite, Tailwind, vite-plugin-pwa)    — mobile-first PWA, built into dist/web
```

The server holds no Claude credentials. The worker runs agents with full tool access inside its
container, routes `AskUserQuestion` / `ExitPlanMode` to you, and keeps each session in its own
worktree under `/workspaces/servers/<server>/sessions/<id>`.

## Several workers

A server can have several workers, for example a Linux VM for most work and a Windows desktop
(in WSL) for work that needs its programs. Each session runs on one worker for its whole life.

- **Make a worker** in Settings → Workers. It gets its own token (`dsw_…`, shown once) and a
  description, such as "Windows desktop. Has PowerPoint. Often asleep." The worker that connects
  with the server's `WORKER_TOKEN` is the worker "default"; it keeps working as before.
- **Placement.** Each project has a default worker and a "Where work runs" text. The planner reads
  the worker descriptions and that text, and proposes a worker on its card; you can change it on
  the card and on the batch sheet. A project's local repos are on one worker, so its sessions run
  there.
- **Away or busy.** A session for a worker that is not connected waits (`Waiting for worker
  <name>`), with one push, and starts when the worker connects. A worker with no free slot gives
  `Waiting for worker <name> (busy)`. A reply to an idle session waits too. You can pause a waiting
  session, and move it to another worker (a started work session moves as a new session that
  continues from its pushed branch).
- **Logins stay on the worker.** Each worker uses its own Claude login and GitHub token. The
  one exception: a session started by a person who connected their own GitHub account gets that
  account's token from the server, kept in memory only for that session (see
  [Several people](#several-people)).
- **Workers belong to people.** Only the person who made a worker starts work on it.

**A worker that serves several servers** (separate environments, each with its own server) reads a
JSON file named by `WORKER_CONFIG`. The worker owns its slots (`max_concurrent`, over all
servers), and each server gets only the folders and accounts listed for it:

```json
{
  "max_concurrent": 3,
  "servers": [
    { "name": "server-a", "url": "wss://dispatch-a.example.com/worker", "token_file": "~/.config/dispatch/worker-server-a.token",
      "local_repo_dirs": ["~/repos/a"], "read_dirs": ["~/repos/a"],
      "releases": [{ "repo": "me/app", "label_prefix": "rel:", "command": "./release.sh {version} --yes" }] },
    { "name": "server-b", "url": "wss://dispatch-b.example.com/worker", "token_file": "~/.config/dispatch/worker-server-b.token",
      "local_repo_dirs": ["~/repos/b"], "claude_accounts": ["account-b"], "github_accounts": ["account-b"] }
  ]
}
```

These lists stop a server from asking for the wrong folder or account. They do not keep the agents
of one server from reading the other server's files on the same machine: agents have full tool
access. Use separate machines (or users) when that matters. Without `WORKER_CONFIG`, the worker
uses `SERVER_WS_URL`, `WORKER_TOKEN`, `LOCAL_REPO_DIRS` and `ASSISTANT_READ_DIRS` as one server.

A project with no GitHub account set uses the first account in its server's `github_accounts`, so a
personal and a work server on one worker each default to their own account. Each agent gets
`DISPATCH_URL`, the web address of the server that started it (from `url`), so the
[dispatch CLI](#claude-code-skill-keep-the-backlog-in-dispatch) reports back to that server.

## Several people

Behind a sign-in proxy, `AUTH_USERS` can name several people. One of them is the **install owner**
(`DISPATCH_OWNER`, else the first of `AUTH_USERS`): they alone manage projects and install settings,
they get everything made before there were users, and only they may use the server's `GITHUB_TOKEN`
/ `GITHUB_ACCOUNTS`. A single-user install works as before.

- **Your GitHub.** In Settings → Your GitHub, each person connects their account: **Connect with
  GitHub** (needs a GitHub OAuth App, `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET`) or
  **Paste a token**. Tokens are stored encrypted with `DISPATCH_SECRET_KEY` (or a generated
  `secret.key` beside the database) and never shown again.
- **Work runs as the person who started it.** Clone, push, PRs and merges use their token, and
  commits their GitHub name and email. A person with no connected account is stopped before the
  session starts, with a Connect link; Dispatch never falls back to the shared account for them. A
  queued session waits with "Needs GitHub" until they connect. Schedules run as the person who made
  them. Workers must be up to date to run such a session.
- **Ownership.** Workers, schedules, tokens and paired devices belong to the person who made them;
  the install owner sees all of them and can revoke any. Sessions show who started them, and PRs who
  opened them. Another person's session is read-only (the install owner can also stop it and clean
  it up).
- A project page lists **who can act on GitHub here**, and shows a Connect banner to someone who
  cannot. Tokens are scrubbed from everything the worker sends and from the saved chat.

## Releases

A project page shows **Release** when a connected worker can release one of the project's repos.
The sheet shows:
- the last release and its date
- the done items since the newest release that labelled items, and how many other done items have
  no release label (they are not in this release). A pre-release tag or `VERSION` (such as a
  `v0.19.0-edge.2` build, which labels nothing) does not start the list; it is still the last
  release that a new version must be above
- a proposed version, which you can edit
- the release step the worker will run
- a warning when the tags cannot be fetched, or when the worker has no tag for the version in the
  `VERSION` file

An item is in the list once: an item with a release label of any line (a label such as
`rel:v1.2.0`; a tag like `electron-33.0.1`, with `-` or `_` before the version, is not one) is not listed, and an item
merged only into another repo of the project is not listed for this one. An item with no merged pull
request and no release label shows for each repo of the project, so the release session leaves out
what belongs to another repo.

The worker fetches the repo's tags first. A release that would label more than 36 items asks you to
confirm them.

**Create release** starts a release session on that worker. Claude reads the repo's release rules
(CLAUDE.md, AGENTS.md, `.dispatch.md`), writes and commits the changelog entry, and runs the release
with exactly that version. Only after the release succeeds does it label the items
`<prefix><version>` (e.g. `rel:v1.5.0`). If a step fails, it stops, labels nothing and asks you.

Which releases a worker can run is set in the worker's own config, so a release that needs a
credential on one machine is offered only there. Add `releases` to a server entry in
`WORKER_CONFIG`, or set `RELEASES` to the same JSON list without a config file:

```json
"releases": [
  { "repo": "me/slides", "label_prefix": "rel:", "command": "tools/release.sh {version}" },
  { "repo": "me/slides-convert", "label_prefix": "convert:" },
  { "repo": "~/projects/desktop-app", "command": "./release.sh {version} --yes",
    "notes": "The upload credential is on this machine." }
]
```

- **`repo`** can be `owner/name`, a repo name that is unique in the project, or the path of a local
  repo on this worker. Repos hosted by Dispatch cannot be released yet.
- **`label_prefix`** defaults to `rel:`. Use different prefixes for separate release lines in one
  project.
- **`tag_prefix`** and **`version_file`** (optional) say which tags and which version file belong to
  this release line, for a repo that releases a part of itself. With
  `{ "repo": "me/server", "label_prefix": "skill-rel:", "tag_prefix": "skill-v", "version_file": "skill/VERSION" }`
  the line reads only `skill-vX.Y.Z` tags and `skill/VERSION`, and proposes `0.3.1` after
  `skill-v0.3.0`. The defaults are `vX.Y.Z` or `X.Y.Z` tags and `VERSION` at the repo root. One repo
  can have several release lines, each with its own `label_prefix`.
- **`command`** is optional, and `{version}` in it is replaced with the version. Without a command,
  Claude follows the repo's documented steps, or tags and pushes. The worker always uses its own
  `command` and `notes`, never ones sent by the server.
- **The proposed version** starts from the newest of these:
  - the repo's latest version tag on the default branch
  - its `VERSION` file
  - the project's labels with that prefix

  It then bumps the minor number when the done items include backlog work, and the patch number
  for bug fixes only. After a pre-release it proposes that release. A version you type without `v`
  follows the style of the last release.
- **`channels`** (optional) release one linear history of the default branch on several channels,
  with no channel branches and no promotion:

  ```json
  "channels": [
    { "name": "beta", "default": true, "command": "./release.sh {version} --commit {commit} --yes" },
    { "name": "edge", "pre": "edge", "labels": false, "changelog": "CHANGELOG-edge.md",
      "command": "./release.sh {version} --channel edge --yes" }
  ]
  ```

  The sheet then asks for the channel (the default first). `{channel}` and `{commit}` in a command
  are replaced; a channel's own `command` replaces the release's.
  - A channel with `pre` (Bleeding edge) packages the tip of the default branch. Its version is
    the next `X.Y.Z-edge.N` (`.1` of the next release's numbers after a plain release). Its list
    holds the items merged since the last plain release. With `labels: false` it labels nothing:
    its items are released with the plain release that ships them.
  - A channel without `pre` (Beta) packages, by default, the commit of the newest pre-release tag
    after the last plain release (else the tip), and proposes its `X.Y.Z`. You can pick an older
    commit of the default branch, but not one at or before the last plain release.
  - A channel's list holds the items whose work is in its package: in the commits after the last
    plain release, up to the packaged commit. An item is placed by the commits of its merged pull
    requests (the head, and the merge commit of a GitHub merge), or else by its key in a commit
    message (a squash merge done elsewhere).
- **Where it runs.** A local repo is released in your own checkout, which must be on its default
  branch with no uncommitted changes. A GitHub repo is released in a checkout of the default branch
  on the worker. One release per repo runs at a time.

## Updates

Dispatch can update itself. Settings → **Updates** (the install owner only) shows the commit the
server runs, how many commits it is behind its release branch, the newest commit of that branch
(its first line and age), and what is new. "Check now" looks at once and says what it found, also
when nothing changed ("No new commits as of 16:05") or when the check failed; otherwise the server
looks every 30 minutes. The button names the commit it installs: "Update the server and workers to
905e207" installs the newest commit of the release branch (or the newest version tag), on the
server first and then on each worker that can update itself. With **Update automatically** on,
Dispatch does that itself. It follows every commit of the release branch, or version tags only
(`v1.2.3`; pre-release tags such as `v2.0.0-rc.1` are not followed).

Each worker shows its commit against the server's: "Same as server" (or "Up to date" when the
server is), "On the newest commit", "Newer than the server", or "Behind". A worker that cannot
update itself and is behind says why, and that you update it by hand.

**When it updates.** Only when it is idle:

- The server waits until no session is in a turn, no merge runs and no worker runs a command for
  it. While it updates, queued sessions stay in the queue and messages are kept.
- Then the workers follow, one at a time. A worker waits until none of its sessions is in a turn
  or waits for your answer, for every server it serves. The next worker starts only when the one
  before is back.
- A session at the end of its turn does not block an update. A session that waits for its usage
  limit to reset does not block either. Both go on after the restart.

The section says what an update waits for.

**What one update does.** It fetches the release branch, goes to that exact commit, runs
`npm ci` when the lock file changed and `npm run build` for a server, restarts, and checks that
the new version starts and stays up. The database migrations run at the start, as always. When the
new version does not start, the old commit, its packages and (when the migrations changed it) the
database from before come back, and the old version runs again. The changed database is kept
next to it as `dispatch.db.failed-update`. A version that failed is not tried again until you
press "Update now". Every update is in the log of the section: what started it, from which commit
to which, and how it ended.

Only a commit of the release branch of the checkout's own `origin` is installed. No message
carries an address, a branch or a command. A checkout with changed files, or one on another
branch, is not touched.

**Set it up.**

- *From a git checkout (server or worker).* Start it through the launcher: `npm run start:server`
  / `npm run start:worker`, or `node src/launch.ts server|worker`
  ([systemd example](docs/examples/dispatch-worker.service)). The launcher stays alive beside the
  process, so something is there to put the old version back. A process started another way says
  in the section that it cannot update itself. Two things for a service unit: `npm` must be on its
  `PATH` (an update runs `npm ci`), and a stop must go to the launcher only (`KillMode=mixed` in
  systemd), so that a restart of the service in the middle of an update is no failed update.
- *A server from an image.* An image has no checkout, so a worker updates it with a command you
  set on that worker: `server_update_command` in its entry for that server
  ([worker.json](docs/examples/worker.json)), or `SERVER_UPDATE_COMMAND`. Only a worker of the
  install owner is used: what it says decides which version the server believes it runs. The
  server sends only the commit. The command gets it in `DISPATCH_UPDATE_SHA`, the commit from
  before in `DISPATCH_UPDATE_PREV`, and the branch in `DISPATCH_UPDATE_BRANCH`: the worker's own
  `UPDATE_BRANCH`, which must be the server's. A worker that runs from a checkout of Dispatch
  first checks that the commit is on that branch. When the command fails, or
  the server is not back on the commit within 5 minutes, the same command runs again with the
  commit from before in `DISPATCH_UPDATE_SHA` and `DISPATCH_UPDATE_ROLLBACK=1`. Set `UPDATE_REPO`
  on the server, and build the image with its commit. A script like this does it:

  ```sh
  #!/bin/sh
  set -e
  cd ~/dispatch-deploy     # a checkout that only builds the server
  git fetch origin "$DISPATCH_UPDATE_BRANCH"
  git checkout --detach "$DISPATCH_UPDATE_SHA"
  DISPATCH_VERSION="$DISPATCH_UPDATE_SHA" docker compose -f compose.server.yml up -d --build
  ```

- *A worker from an image* does not update itself. Build and start a new image.

**Limits.**

- Use auto-update or a deploy command for Dispatch's own repo, not both: each would restart the
  server after a merge.
- A server and a worker may share one checkout. Each updates when it is idle, and the second
  finds the checkout already moved. A worker that also serves other servers should have its own
  checkout: the server's `npm ci` can disturb a session it runs for another server.
- A rollback loses what the new server wrote while it ran: a few seconds at most.

## Run without Docker (development)

Node 24+ (runs TypeScript directly, no build step for server/worker).

```bash
npm install
npm run build                      # PWA → dist/web (or use npm run dev:web on :5173)
APP_PASSWORD=dev WORKER_TOKEN=dev npm run dev:server
WORKER_TOKEN=dev RUNNER=fake npm run dev:worker
```

Without `RUNNER=fake` the worker uses your local Claude Code login. Set
`AGENT_PLUGIN_DIRS=superpowers@claude-plugins-official` to load superpowers at the version installed
when a session starts, so plugin updates need no change. A folder in Claude's plugin cache,
`~/.claude/plugins/cache/claude-plugins-official/superpowers/<version>`, follows updates the same way.
Set `AGENT_SETTING_SOURCES=project` if you don't want your personal `~/.claude`
settings in agent sessions. That also hides the skills in `~/.claude/skills`; list the ones agents
need in `AGENT_SKILLS`, e.g. `AGENT_SKILLS=~/.claude/skills/asd-ste100`.

## Sign-in, tokens and Claude connectors

![Behind a sign-in proxy: which paths go through the SSO check and which go around it](docs/illustrations/proxy-routes.png)

Dispatch needs no other infrastructure: by default you sign in with a password (`AUTH_MODE=password`,
`APP_PASSWORD` or `APP_PASSWORD_HASH`). A sign-in lasts 90 days; **Settings → Signed-in browsers**
lists them and signs one out, or every one at once. Changing the password signs every browser out.
After five wrong passwords an address waits (30 s, then doubling, up to an hour); every failure is
logged with the address. `DISABLE_AUTH=1` turns sign-in off for local testing.

**Behind a sign-in proxy** (e.g. Traefik with an SSO forward-auth): set `AUTH_MODE=proxy`,
`TRUSTED_PROXIES` to the proxy's address(es) (IPs or IPv4 CIDRs) and optionally `AUTH_USERS` to the
users allowed in (`AUTH_HEADER`, default `Remote-User`, names the user). Set `PROXY_SECRET` too and have
the proxy add it to every request (header `X-Proxy-Secret`): everything else on the proxy's host has
its address, and the secret is what tells the proxy apart. A tunnel or proxy on Dispatch's own machine
makes every request look local (full token scopes, password login): do not run one there. Dispatch then believes the
header only from those addresses, refuses every other request that does not come from the machine
itself (so the port is no way around the proxy), and keeps the password login for that machine
only, as a way in when the proxy is down. When the proxy's session expires the app shows
"Signed out" and sends you through `/signin`, which the proxy guards.

**Pair a phone with a code** when the proxy's SSO cannot run in the home-screen app (on iOS it has
its own browser context, so a policy that admits only a managed browser turns it away). The
home-screen app starts on `/pair`: not signed in, it shows a short code. Enter that code in
**Settings → Paired devices** in a signed-in browser, and the phone gets a device cookie
(`dispatch_device`) and acts as you for 90 days. Codes last 10 minutes, a paired device cannot pair
others, and signing out on the phone (or **Unpair** in Settings) ends it. For this, route around the
proxy's sign-in: requests that carry the `dispatch_device` cookie, and `/pair` with the app's static
files and `/api/devices/pair*`. Dispatch believes the cookie only from `TRUSTED_PROXIES`, and on a
request that carries it, the device alone: a user header on such a request is the client's own, not
the proxy's, and is ignored.

**Scopes.** Every API route needs one: `read`, `tracker` (items, comments, sources, images),
`sessions` (start and steer agents, merge) or `admin` (projects, repos, settings). A signed-in person
has all of them.

**Tokens** for scripts and skills: Settings → Tokens (each person has their own). A token has a name, scopes (`tracker` by
default), an optional expiry and a last-used time, is shown once and stored only as a hash, and can
be revoked on its own. A token has all its scopes only from the addresses in
`TOKEN_FULL_ACCESS_FROM` (IPs and IPv4 CIDRs; default `127.0.0.0/8,::1`, this machine). From
anywhere else it only gets `read` and `tracker` (`TOKEN_REMOTE_SCOPES`), so a leaked token cannot
start agents from outside. Behind a proxy in `TRUSTED_PROXIES`, the client's forwarded address is
the one that counts. To use an admin token from another machine on the LAN, add that machine's
address, e.g. `TOKEN_FULL_ACCESS_FROM=127.0.0.0/8,::1,192.168.10.42`. Making tokens needs a
signed-in person; a token cannot make tokens.

**Claude connector (MCP).** `PUBLIC_URL/mcp` is an MCP server with the tracker tools (list, read,
add and edit items, comments, sources, images, release labels, the project's own instructions
(its CLAUDE.md and AGENTS.md, read before adding items); nothing that starts agents). Add it
as a connector in Claude (claude.ai, the apps, Claude Code: `claude mcp add --transport http dispatch
https://dispatch.example.com/mcp`). Claude registers itself, you approve it once on a consent page
(signed in as above), and it renews its access by itself (24 h access, 60-day rotating refresh
tokens). Settings → Connected apps lists them and disconnects them. Registration is open to anyone
and capped at 200 clients; a registration nobody connected is removed after 24 hours, a disconnected
app 30 days after its last grant ended.

Behind a proxy, route these paths **around** the proxy's sign-in, because the client is not a
browser: `/.well-known/*`, `/register`, `/token`, `/revoke` and `/mcp`; and, for tokens,
`/api/*` requests that carry `Authorization: Bearer dsp_…`; `/worker` (the WebSocket that
workers on other machines connect to, with their worker token); and `/git/` (hosted repos, also with
worker tokens). Keep `/authorize` (the consent
page) and everything else **behind** it. Dispatch checks all of these itself. What else the proxy
must do (drop the client's identity headers on those routes, no CORS) is in [Security](#security),
with a complete [Traefik example](docs/examples/traefik-dispatch.yml).

## Security

Dispatch runs code on your machines when it is told to, so who may tell it matters. The model in one
paragraph: the server trusts no address except the proxy in front of it; every request is a signed-in
person (password cookie, the proxy's user header, or a paired device), a named token, or an OAuth
client; each route says which scope it needs; and the worker, not the server, holds the Claude login
and runs the agents.

**What Dispatch does itself**

- Every `/api` route needs a scope (`read`, `tracker`, `sessions`, `admin`); a test fails when one has
  none. Projects and install settings are the install owner's alone.
- Tokens, worker tokens, session cookies, OAuth codes and refresh tokens are stored as SHA-256 hashes
  and shown once. A token used from another machine gets `read` and `tracker` only. Secrets are
  compared in constant time.
- The password login waits after five wrong passwords from an address, before the password is
  checked, and verifies `APP_PASSWORD_HASH` off the event loop, so a flood of guesses does not stall
  the server. Password sessions are rows in the database: sign-out, "sign out everywhere" and a
  changed password end them at once.
- The Claude connector is OAuth 2.1: PKCE (S256) is required, the return address must be one the
  client registered (https, or http on localhost), refresh tokens rotate, and the consent page checks
  the person again when they answer. A connector gets `read` and `tracker` at most; it never starts
  agents.
- People's GitHub tokens are AES-256-GCM encrypted at rest (`DISPATCH_SECRET_KEY`), never sent to the
  browser, and scrubbed from everything a worker sends and from saved chats.
- A browser session may change something only from Dispatch's own pages: `Sec-Fetch-Site` must say
  `same-origin` (older browsers: `Origin` must name the host). A page on another site, also on a
  sibling subdomain that shares the sign-in cookie, gets 403. Tokens are not held to this; reads are
  not changes.
- Every response carries `Content-Security-Policy: frame-ancestors 'none'`, `X-Frame-Options: DENY`,
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin`. An SVG read from a repo is
  served with `CSP: sandbox`, so a script in it runs as nobody. Item images are kept only when their
  bytes are PNG, JPEG, GIF or WebP.
- The app's page carries a full Content-Security-Policy: `default-src 'self'; script-src 'self';
  style-src 'self'; img-src 'self' data: blob: https:; connect-src 'self'; worker-src 'self';
  manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors
  'none'`. Scripts, styles and requests come from Dispatch's own origin only and nothing inline
  runs, so text that got into a page cannot run a script or send data elsewhere. Images are the one
  wider rule: item text may show an image from any https host. The OAuth consent page runs no
  script at all (`default-src 'none'`, its one style by hash); its form may post to Dispatch and be
  sent on to the return address of the app being approved, nowhere else. The Vite dev server
  (`npm run dev:web`) serves the page itself, without the policy.
- In proxy mode the user header is believed only from `TRUSTED_PROXIES`, with the `PROXY_SECRET`;
  any other request not from the machine itself is refused on every path. A request that carries a
  device cookie is believed for the device only, whatever header comes with it.
- Hosted repos answer only the three git smart-HTTP endpoints, to worker tokens, without a shell; a
  hook keeps the default branch from being force-pushed or deleted, and lets a push move it only
  while Dispatch runs a merge on that worker. A merge takes only the commit that was reviewed.
- Push notification endpoints must be public `https:` addresses: never loopback, private or
  link-local ones.
- Paths from clients are checked: a repo file cannot leave the repo, an attachment name must be one
  Dispatch made, and redirects (`/signin?to=`, `connect_url`) stay on Dispatch's own origin.

**What the worker hosts should do**

An agent can do what its worker's OS user and GitHub token can do, and the text it reads can tell
it what to do. Run each worker as its own OS user, with its own home folder, Claude login, git
identity and signing key, and give sessions a GitHub token without admin rights: turn on **Sessions
act only as the project's GitHub account** in the project's settings. The steps for each worker
host are in [`docs/worker-os-user.md`](docs/worker-os-user.md).

**What the proxy in front must do** (proxy mode)

1. Terminate HTTPS and send everything through the SSO check, except the paths listed under
   [Sign-in](#sign-in-tokens-and-claude-connectors): OAuth (`/.well-known/*`, `/register`, `/token`,
   `/revoke`), `/mcp`, `/api/*` with a `dsp_` bearer token, `/worker`, `/git/`, and for paired phones
   `/pair`, the app's static files, `/api/devices/pair*` and requests with the `dispatch_device`
   cookie.
2. Add the `PROXY_SECRET` header to every request, on both kinds of route.
3. On the routes that go around the SSO check, **drop the identity headers the client sent**
   (`Remote-User`, `Remote-Groups`, `Remote-Name`, `Remote-Email`): nothing signed them there. A
   forward-auth middleware does this on the routes it covers, and only on those.
4. **Give Dispatch no CORS headers.** The app is same-origin and needs none. An allow-list with
   credentials for your other sites (common in a shared middleware chain) lets a script on any of
   them call Dispatch's API with the shared sign-in cookie.
5. Rate limiting is the proxy's job: Dispatch limits only its own password login.
6. Requests from Dispatch's own machine count as local (password login, full token scopes). Do not
   put the proxy or a tunnel there, unless Dispatch runs in a container on a bridge network, which
   sees the proxy's address and not loopback.
7. A signed-out `/api/*` request is best answered with `401`; the app sends `Accept:
   application/json` for that. A proxy that redirects it to its login all the same (Entra through
   oauth2-proxy or EasyAuth, …) works too: the app does not follow the redirect and shows "Signed
   out". The proxy's own pages (its return address with the `code`) are never answered from the
   app's offline cache.

[`docs/examples/traefik-dispatch.yml`](docs/examples/traefik-dispatch.yml) is a complete Traefik
file-provider config that does all of this with Authelia.

**Password mode** (the default) needs none of that: put HTTPS in front
([Caddy example](docs/examples/Caddyfile)), on another host or in Docker. Use a long password, or
`APP_PASSWORD_HASH`. Sessions last 90 days and can be ended in Settings → Signed-in browsers.
If the proxy is not on this machine (e.g. Caddy in Docker), set `TRUSTED_PROXIES` to its address, so
the wrong-password lockout counts each client by its `X-Forwarded-For` address, not the proxy's.

**What you accept by design**

- Agents on a worker have full tool access on that machine: they can read what the worker process
  can, including its tokens and the GitHub token of their own session. A worker belongs to one
  person, so that person's secrets are what an agent can reach. Use separate machines or users for
  separate trust.
- Anyone with `tracker` scope (a token, a connected Claude app, another person) writes item text that
  an agent will read and act on; with auto-merge and a deploy command, that can land and deploy code.
  Treat `tracker` tokens and connected apps as sensitive, and keep a check command on repos that
  auto-merge.
- The database holds the encrypted GitHub tokens; `secret.key` beside it (or `DISPATCH_SECRET_KEY`)
  opens them. Backups copy the database, not the key: keep the key in your password manager.

## Tools for agents

Agents use the tools on the worker's PATH. Put extra tool folders first with `AGENT_EXTRA_PATH`
(e.g. `~/.local/go/bin` for a Go install). Under WSL the worker also adds Windows' own PATH, as
a Windows terminal does, so agents can run `powershell.exe` (and through it PowerPoint) and other
Windows tools; a worker started by systemd does not get that PATH otherwise. `WINDOWS_PATH=off`
turns it off. The worker logs what it added when it starts.

Planning sessions need Chrome or Chromium on the worker: they look at your screens with it, and
check every page they make. Dispatch does not install a browser. A worker that has none, or that
runs an older version of Dispatch, is not offered for planning sessions; every other session runs
there as before. The Docker worker image has no browser: add `chromium` to the `apt-get install` line of
`docker/Dockerfile.worker` if you want planning sessions there. Point `BROWSER_PATH` at a browser
that the worker does not find by itself, and restart the worker after you install one.

## Phone and push notifications

Push needs HTTPS, and on iPhone the app must be added to the home screen (Share → Add to Home
Screen) and opened from there. For local testing, expose the server over HTTPS, e.g.
`tailscale serve 3000` or `cloudflared tunnel --url http://localhost:3000`, set `PUBLIC_URL` to
that address, then turn on notifications in **Settings**. VAPID keys are generated on first start
and kept in the database.

You get a push when Claude asks a question, needs a plan approved, finishes a turn, proposes a
batch, opens a PR, or fails. Mute per project in project settings.

Notifications are per person: each user turns them on for their own devices in Settings, and a
session's notices go to whoever started it (a schedule's runs: the schedule's owner). Notices about
the install itself, or about work no user started, go to the install owner. Subscriptions from
before users existed are the install owner's.

A device that has the app open and in focus gets no system notification: the app shows the notice
itself (it tells the server every 20 s; after 45 s without that, pushes start again). Tapping a
notification opens its chat, in the open app window if there is one.

## Posting retros from skills or scripts

```bash
curl -X POST "$DISPATCH/api/projects/HC/sources" \
  -H "Authorization: Bearer $DISPATCH_TOKEN" -H 'content-type: application/json' \
  -d '{"kind":"skill_run","title":"Slideshow run retro","reporter":"alex","version_tag":"v6.4.1",
       "skill_name":"deck-builder","body_md":"…full retro…",
       "items":[{"type":"bug","title":"Fonts wrong in Edge","importance":3,"effort":1}]}'
```

The API token is on the Settings page. `items` is optional; you can split later in the app.

## Claude Code skill: keep the backlog in Dispatch

`skills/dispatch-backlog` lets Claude Code manage a repo's backlog and changelog in Dispatch rather
than in a markdown file. It reacts to backlog, bug and changelog requests ("file a bug", "what's
next", "write the release notes", item keys like HC-42), and works through a small script
(`scripts/dispatch.mjs`, no dependencies).

1. Install it for your user: `ln -s "$PWD/skills/dispatch-backlog" ~/.claude/skills/dispatch-backlog`
2. Token: copy the API token from Settings into `~/.config/dispatch/tokens/<host>`, with `:` as
   `_` (e.g. `tokens/localhost_3000`), `chmod 600`. One file per server.
   The server is the first of: `--url`, `DISPATCH_URL` (one shell or run), `url:` in the repo's
   `.dispatch.md`, `~/.config/dispatch/default-url` (this machine's default), `http://localhost:3000`.
   `dispatch config` shows which one is used and whether the token is valid, rejected or missing.
3. In each repo, run `dispatch init --project KEY` (add `--url URL` only if the repo must name its
   server). It writes `.dispatch.md` from `skills/dispatch-backlog/dispatch.example.md` and never
   overwrites one; without `--project` it only suggests a project. Then add your rules for naming,
   tags, modules and the changelog below the frontmatter.

Items can carry images (screenshots, rendered output): add them in the app (camera, photo
library, file, or paste on desktop) or with the script. `images:` in `.dispatch.md`
(`always`, `when_possible`, `off`) says how hard Claude tries to attach an example image that
shows the issue, and the text below it can say how to make one. Agents working on an item can
look at its images. In any chat, also in its first message, paste an image into the message box
(or pick one with the image button): Claude sees it with your message, and a work session, planning
chat or the Assistant can attach it to an item it creates or changes. Paste a screenshot of an error
into the Assistant and ask it to log a bug: it files the bug with the error text and the image.

The changelog stays a file in the repo. Claude writes it from done items without a `rel:<version>`
label, then labels them, so the next entry starts where this one ended.

## Backups

`node src/server/backup.ts --data /data --out /backups --at 03:15 --keep 14` runs in the server
image as a second service (`compose.server.yml` includes it) and makes, once a night, an online copy of
the SQLite database (consistent while the server runs) and tarballs of the hosted repos and the
attachments. Each tarball is made on its own: one that fails does not stop the others, and the run
is logged as failed. It keeps 14 days. `--once` makes one copy now. Restore: stop the server, put the `.db` copy in place as
`dispatch.db` (remove any `-wal`/`-shm` files next to it) and unpack the attachments.

## Tests

```bash
npm test                      # vitest: API, session flow with fake worker, git workspaces
npm run e2e                   # Playwright, iPhone viewport, against dist/web + fake worker
npm run typecheck
```

The e2e serves the built web app: run `npm run build` first (it stops with a message when
`dist/web` is missing), or set `E2E_WEB_DIST` to another build. Set `CHROMIUM_PATH` if
Playwright's own browser isn't installed.

**No private data in commits.** `git config core.hooksPath .githooks` turns on hooks that run
`scripts/check-private.mjs` on each commit and push. It refuses tokens, private keys, home-folder
paths and real email addresses, plus your own words (hostnames, project names, IP ranges) from
`~/.config/dispatch/private-patterns`, one regex per line. That file stays outside the repo. Use
neutral examples (`example.com`, `/home/user`); a line ending in `private-ok` is skipped.
Dispatch's own merge commits name the items (`Merge DISP-5: <title>`), not the branch, and the
worker replaces words from that file in the message with `…`, so a title with one still merges.
