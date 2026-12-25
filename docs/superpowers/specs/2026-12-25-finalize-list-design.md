# Finalize list: manual tests that outlive their session

Status: approved by the owner on 2026-12-25 (DISP-314). "My call" marks a choice the owner did not make.

## Why
A session whose work is merged stays in Needs you because the owner still has to test it by hand,
at a computer. The owner wants to note what to test, get the session out of Needs you, and work
through the tests later.

## What the owner sees
**In a session.** Select text in one of Claude's messages: a **Test later** button appears. It opens
a small sheet with the quoted text and an optional note. The session page lists its tests. A test
can also be written without selecting text (my call: selecting is fiddly on a phone). A selection
that runs past the message is cut to the message, without its time; one with text of two of Claude's
messages gives no button.

**Move to Finalize** stands next to "Mark as complete" on the session page and its Inbox card. It
marks the session complete, so it leaves Needs you.

**The Finalize page** (`/finalize`):

```
Finalize (3)
 HC   Import flow rewrite          merged 2 days ago
  ☐ "Upload a CSV over 10 MB and check the progress bar"
      my note: also try on the iPad
  ☐ "Sign out during an import"
      [It failed ▾]   Open session
 DISP Waiting section in the menu  merged today
  ☐ "Collapse the group, reload"
```

- The desktop menu gets a Finalize entry with a quiet count. On the phone it is a row at the end of
  the Inbox (my call: the tab bar already has five tabs). It adds nothing to the Needs you badge.
- Nothing on this list sends a push.
- A ticked test moves to a folded "Done" part of its session's group. A session with no open tests
  leaves the page. Its tests stay readable on the session page.
- The text of a test ticks it too, with at least 44 px to tap.

**It failed** asks what the owner saw, then offers the two ways below. What is typed stays when the
session is reopened elsewhere meanwhile and leaves the page.
- **Reopen the session**: sends the test, the note and the owner's words as a message. The test
  stays open. It is off the Finalize page while the session is live, and back when it completes.
  When all the session's pull requests are merged, the message also says to start from the newest
  default branch.
- **File a bug**: creates a bug with the same text and a link to the session, and closes the test
  as failed with a link to the bug. The fix gets its own session and its own tests (my call). If
  that bug is deleted, the test can be edited and opened again ("Test again").

## Rules
- A session with an open pull request, a running turn or an open question cannot move to Finalize.
  The button is absent and the server refuses it. Tests can still be added to it.
- Move to Finalize needs at least one open test. Without one, "Mark as complete" is the right button.
- No "in Finalize" flag: a test is on the page when it is open and its session has ended. So tests
  added to a completed session show at once, also for an orchestration's steps, which Dispatch
  completes by itself.
- Whoever may drive the session may add, change and see its tests. Agents do not see them; a test
  reaches Claude only through "It failed".
- Retry and a move to another worker go on in a new session. The open tests go along, without the
  link to the message they quote; passed and failed ones stay with the old session.
- The install owner may stop someone else's session, but not see or change its tests or move it.
- Completing a session cleans up its worktree and branches. Commits that are not merged stay, also
  when an earlier pull request of the session is (DISP-318).
- Work sessions and orchestrators only (my call): other chats have nothing to test.

## Shape
- Table `manual_tests`: `id`, `session_id` (cascade), `event_id` (the message, null when written by
  hand), `quote`, `note`, `state` (`open | passed | failed`), `item_id` (the filed bug),
  `created_at`, `closed_at`. The quote is stored as text, not as offsets into the message.
- Routes: list all, add to a session, edit, tick or untick, delete, fail (`reopen | bug`), and move
  a session to Finalize. Writes are registered in `SESSION_ROUTES` (`drive`) and `PROJECT_WRITES`.
- Moving uses `sessions.finish(id, 'completed')`. Reopening uses `sessions.send`, as "Message to
  reopen the session" does today; the test stays open if the send is refused.
- A bug goes to the session's project. For an orchestrator the owner picks one of its projects.
- Changes go out on the live stream, so an open phone and desktop agree.

## Checked by
Server tests for the rules above, including access by another person. A browser test on a phone and a
desktop viewport: select, add, move, tick, fail both ways.

## Approaches
- **A. A separate list of tests (picked by the owner).** A test is the thing tracked, and a failed
  one turns into work. Costs a table and a page.
- **B. Park the session.** Least work, but one tick per session, and worktrees stay on disk.
- **C. Tracker items tagged `manual-test`.** Reuses items, but mixes the owner's tests into the
  backlog, where planners and scheduled runs could start them.

## Not included
Reminders, due dates, Claude proposing the tests by itself, and unmerged work.
