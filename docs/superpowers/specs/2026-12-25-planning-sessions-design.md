# Planning sessions, pages and phased plans

Status: approved by the owner on 2026-12-25 (DISP-317). "My call" marks a choice the owner did not make.

## Why

The owner plans larger changes today in a Claude Code session on a computer, outside Dispatch: it
reads several repos, makes mockup screens, revises them with the owner, and files the items at the
end. That works, but it cannot be done in Dispatch, so not from the phone either.

One thing does go wrong in such sessions: after a long discussion of phase 1, the later phases get
lost.

So: the same way of working inside Dispatch, ending in documents, items and phases that an
orchestrator can work through over days or weeks.

## Goals

1. Plan a change over several projects in one chat, on a phone or a desktop.
2. See mockups and architecture pages in the app, click through them, and comment on them in place.
3. Turn the plan into committed documents and tracker items with one confirmation.
4. Never lose a later phase.

**Non-goals:** running an app with its real backend or data; changing product code from a planning
session; a plan over two Dispatch servers; sharing pages with people outside the install; windows
that Windows or PowerPoint draws itself.

**It fails if**
- a phase disappears without the owner's decision;
- a page can act as the owner in Dispatch, or send anything anywhere;
- a mockup of an existing app does not look like that app;
- whoever builds a phase needs something that was said only in the chat.

## Approaches

- **A. A planning session that hands over to an orchestrator (picked by the owner).** A plan can
  wait, end as items only, or start. Each orchestrator starts with a short context. What is not
  written down is lost at the handover, so the documents and the phase records must be complete.
- **B. A design stage inside the orchestrator.** No handover and less to build, but every plan must
  become an orchestration, and it carries the design chat through weeks of wake-ups.
- **C. A full-access session over several repos, run through Dispatch.** Can do the most, but could
  change any repo without a branch or a review.

## Part 1: the planning session and its pages

### The session

A new session kind, `plan`, started with **Plan a change**: a topic, the projects it covers and, if
wanted, a model (default: the owner's orchestrator default). It is an ordinary chat: it asks
questions, takes pasted images, and is resumed by a message.

- **Reads** the code of all repos in its projects (checkouts of the default branches, moved to the
  newest before each turn, as an orchestrator has) and their trackers. It reads each repo's own
  instructions, and uses the design system or skill they name.
- **Runs commands**, as a work session does, with the same reach on the worker. A repo's setup
  command runs when the agent first needs that repo, not for every repo at the start.
- **Has its own folder** beside the checkouts, kept as long as the plan is open. To base a mockup on
  a real screen it copies that front end there and changes the copy. The checkouts themselves are
  reset to the newest default branch before each turn, and edits in them are dropped. (New: an
  orchestrator's checkouts are only moved, which fails on edited files.) A message that arrives
  during a turn does not touch them.
- **Is given no way to publish code.** It gets no GitHub credentials, no `gh`, and no repo env files
  (which may hold real addresses and secrets). Its checkouts are clones, also for local repos, so
  it holds no branch of the owner's own repo. Dispatch itself commits the documents, in part 2.
  This is the same trust as a work session has, not a sandbox: on a worker that runs as the owner's
  own user, a command could still reach what that user can (`docs/worker-os-user.md`). My call.
- **Uses made-up data.** The prompt says: never the owner's real data or logins.
- **Has no MCP server but Dispatch's own**: one from the owner's settings, a plugin or claude.ai could
  change the tracker or publish code. Skills and plugins load, as in a work session.
- Servers it starts are stopped at the end of its turn, so they do not keep the session "running".
  This holds for Claude's own background tasks, not for a process that a command detached itself.
  A restart of the worker's systemd unit closes those.
  (New: today a session's background commands run on until it closes.)

### Looking at a screen

A tool, `look`, opens an address on this machine or a file in the session's folder in a headless
browser. It returns screenshots at phone and desktop width, and the page's errors. It can do simple
steps first (click, type, wait), and can answer the app's API calls from a file of sample data.
Where a repo has its own way to show its screens (a screenshot script with a fake API, say), the
agent uses that.

This needs Chromium or Chrome on the worker. Without one, the start form says the worker cannot
render, and does not offer it (my call: a planning session without mockups misses its point).

### Pages

With `publish_page` the agent publishes a page under a name: a mockup, an architecture page or any
other document. Publishing the same name again makes a new version.

- A page is **one HTML file** with everything inside it, or an image. PDFs and slides are published
  as images, one per sheet (my call). At most 10 MB per version.
- Pages are stored on the server with the attachments, so they are in the backup and open when the
  worker is away. All versions are kept while the plan is open; when it closes, the newest of each
  page and every version with comments stay.
- `publish_page` first opens the page the way the owner will see it (below) and refuses one that
  shows errors, with the errors.

**Sealed off.** Page content is untrusted. It runs scripts, so mockups are interactive, but in a
sandboxed frame with an origin of its own: no cookies, no storage, no access to Dispatch, no
network, no popups, no top-level navigation. Dispatch's own page keeps the frame from leaving for another
address, so the route answers only a request from a frame: a page opened directly could send itself
away (tested in Chrome and WebKit). That needs a browser that says what it loads a page for (iOS
16.4 or newer), and https or localhost. Today every response forbids being framed; only the route
that serves these pages may be framed, and only by Dispatch itself.

**Known limits, accepted by the owner on 2026-12-25.**

1. A page can still make the browser look up a host name of its choice (`dns-prefetch`, `preconnect`;
   in Safari a `preconnect` also opens a connection). No request is sent, but the name itself can carry
   a little data, such as what was typed in the page, to whoever runs that name's DNS. This holds in
   Chrome and in WebKit, no policy forbids it, and we know of no full fix.
2. WebRTC can send to any server, and no browser has a policy against it. It is closed by a block list
   in a script that runs before the page. Every way we know of is tested, but a page written to attack
   may find another. What it could send is what is in the page or typed into it.

So "send anything anywhere" above holds but for these.

**The Pages tab** of the session lists them with version and time. A page opens full screen, with a
phone/desktop width switch, the earlier versions, and Comment.

### Comments on a page

Two modes: **Use** (click through it) and **Comment**. In Comment mode a tap on an element opens a
small box; the comment is pinned there. The owner writes several and sends them together, with an
optional general remark. They go to the chat as one message. For each comment the agent gets the page and version,
the screen it was on, the element (its text and place in the page), the width, and a crop
of the screenshot when one can be made.

- Unsent comments are kept on the server, so a change of device loses nothing.
- Sent ones stay visible on that version. The agent marks each as handled with a line on what it
  did, or says why not. A new version lists the comments it handled.
- The frame reports taps through messages. Dispatch treats these as untrusted text: they only fill
  in a draft that the owner sees and sends.
- On an image, a comment has a position only.

## Part 2: the plan, its phases and Finish

### The plan is a record, not chat text

A plan exists from the start of its session, as a draft. It has a title, its projects, a main repo,
a summary, and **phases**. A phase has a title, a goal, an outline, "done when", notes, items and a
status:

| Status | Meaning | Next |
|---|---|---|
| outline | described, no items yet | ready, dropped |
| ready | the phase before it is done; waits for the owner | running, done, dropped |
| running | an orchestration works on it | done, ready (its orchestration was stopped) |
| done | its goal is met, or the owner says it is good enough | |
| dropped | the owner dropped it, with a reason; stays visible | outline |

Phase 1 becomes `ready` at Finish. One phase runs at a time (my call).

**Without an orchestration.** The items of a phase are ordinary items, and the owner may work them
with batches or by hand. When all of them are done, the phase says so and offers **Mark phase
done**; the owner can also do that at any time. It never closes by itself (my call).

**What keeps later phases alive**
- Dispatch puts the whole phase list, with the open notes, in front of the agent on every turn, in
  the planning session and in each phase's orchestrator. It does not depend on the chat's memory.
- `note_phase` saves a thought about another phase the moment it comes up. The chat shows
  "Noted on phase 3: …".
- In the planning session the agent may add, reorder and reword phases that have not started; the
  chat shows each change. It cannot remove or merge one: that is a card the owner confirms. The
  server enforces this. A phase's orchestrator can only propose changes (part 3).
- A plan closes only when every phase is done or dropped.

### Finish plan

The agent proposes the result when the owner says the plan is ready, or the owner presses **Finish
plan** and the agent prepares it. The owner sees one summary:

```
Documents   main plan → acme/desktop-app · parts → 2 other repos
Phase 1     Sign-in service        5 items, 2 projects
Phase 2     Move both apps         outline
Phase 3     Remove the old path    outline
[Create]   [Create and start phase 1]   [Keep planning]
```

Each document and item opens from there and can be left out. Nothing is written before the owner
presses a button.

- **Documents.** The main repo gets the plan: why, decisions with their reasons, the architecture,
  all phases, and the approved pages. Each other repo gets its own part, its pages, and the address
  of the main plan. Default folder: `docs/plans/<date>-<name>/`, unless the repo's instructions say otherwise.
  Dispatch writes them on a branch per repo and offers it for review as the owner: a pull request on
  GitHub, a branch review for local and hosted repos.
- **A documents batch per project.** A planning session has no project and no branch, and review and
  merge need both. So the documents of each project belong to a batch of their own, "Plan documents:
  (plan title)", linked from the plan. No agent runs in it: Dispatch writes its branch. It is reviewed
  and merged as every batch is, and ends by itself when all its reviews are merged. If the owner
  writes to it, an agent starts on its branch, for example to solve a conflict.
- **The record in Dispatch is the truth; the documents are its copy** (my call). The phase list in
  the main plan is written from the record. When a phase ends, its handover and the changes the
  owner accepted go into the documents before the next phase starts, in the same way. Dispatch
  writes them again by itself then, from its record: no agent takes part. A phase that is done has
  its handover in the main plan. After the last phase the closed plan offers this once more, else
  its last handover would only be in Dispatch.
- **Items** for phase 1 only, in full, each in its project and linked to the phase, its document and
  the page it builds. Later phases stay outlines (the owner's choice: they would go stale).
- **Order.** A phase starts when its documents are merged, since its agents build from them. This
  holds for every phase; when nothing in them changed, there is nothing to wait for.
  "Create and start phase 1" merges them when their checks pass, where the repo allows that;
  otherwise it waits for the owner's merge and then starts by itself. Between phases the start
  offers **Update the documents and start** first, and **Start without** second: documents that are
  behind are a notice, they block nothing. What the owner picked in the form is kept until the phase
  starts, also when they put it off. A goal they typed holds only for the phase text it was typed for,
  and "Create and start", which does not show it, never uses it; Dispatch says when it drops one.
- If something fails halfway (a push, one item), the summary says what was made and what was not,
  and Create continues from there. It never makes an item or a pull request twice.

**Later changes.** The planning session stays open to messages. The owner can go back, change
phases that have not started, and finish again: the same summary then shows only the differences.

### The Plans view

```
Plans
 Shared sign-in                       APP · API · WEB
  ✓ 1 Sign-in service      5 of 5 items done
  ● 2 Move both apps       ready to detail   [Start]
  ○ 3 Remove the old path  outline · 2 notes
```

A plan's page shows its phases with goal, outline, notes, items and orchestration, its pages, its
documents, and a link to the planning chat. The owner can edit phases and notes there. Plans are a
group in the desktop menu and a section at the top of Projects on the phone (my call).

A phase that becomes ready shows in Needs you, with one push. **Later** takes it out; it then shows
only under Plans, with no further push. It also cancels a start that waits for documents.

## Part 3: working phase by phase

- **Start** on a phase starts an orchestration for that phase, over the plan's projects. Each phase
  gets a new orchestrator (my call, for the reason approach A was picked: weeks of chat make every
  wake-up slower and dearer). It begins with the plan, the documents, the phase with its notes, and
  the handover of the phase before.
- For phase 1 the items exist and it plans the steps. For a later phase it first details the
  outline: it asks the owner what is open, files the items, and proposes its steps. The owner
  approves the plan as today. Everything else about orchestrations stays as it is.
- It works on its own phase only. What belongs to a later phase becomes a note there.
- **The look ahead.** Before `finish` it must go through every remaining phase and its notes, and say
  for each: keep, or change, with the new text and why. The server refuses `finish` while one is
  missing, and once when a phase differs from what this orchestrator was given of it, with the new text. The owner accepts or declines each change on the plan page. A change that waits holds
  back only its own phase: that one starts once it is answered. Merging another phase into it ends the
  change unanswered, since a yes would write over the merged text.
- `finish` also needs a handover: what was built, what differs from the plan, what the next phase
  must know. It is kept on the phase.
- A phase is done when its orchestration finished with its goal met and the owner presses **Mark
  complete** on it, or **Mark phase done** on the plan: either one does both. The goal is met when no
  step failed, was skipped or never started, and the handover leaves nothing. When it was not fully
  met, the owner chooses: go on with the phase, move what is left to a later phase (as a note there,
  with the items that are open), or call it done. Completing the orchestration settles nothing then:
  the phase stays in Needs you until the choice is made.
- An orchestration that goes on after its phase is done is an ordinary one: the phase stays done.
- Then the next phase becomes ready. It never starts by itself.

Until part 3 is built, Start on a phase opens the ordinary orchestration form with the phase's goal
and items filled in, and the owner marks the phase done.

## Constraints

- A planning session belongs to its starter: only they drive it, comment, finish, and start phases.
  Others on the install can read it, as with other sessions.
- A disabled project refuses writes as everywhere. Finish says so before it makes anything.
- All projects of a plan are on one server, and all its repos must be reachable from one worker.
- No new runtime service. A new package only if the browser tool cannot do without one.

## Build order

Each part is useful alone and gets its own implementation plan.

1. **Session and pages.** Done when the owner can plan a change over two repos from the phone, click
   through a mockup made from an existing app, comment on it, and get a revised version.
2. **Plans and Finish.** Done when a three-phase plan ends in merged documents and phase 1 items, and
   a note made about phase 3 during phase 1 talk is on phase 3.
3. **Phased orchestration.** Done when phase 2 starts from phase 1's handover, and `finish` without a
   look ahead is refused.

## Left to the builder

Table and route names; how the browser is driven; how a tapped element is described; the exact
prompts; the layout of the pages above, within the app's present look.
