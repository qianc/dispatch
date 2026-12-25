# Sessions fix the bugs they find

Status: approved by the owner on 2026-12-25 (DISP-313). "My call" marks a choice the owner did not make.

## Why
A work session that finds a bug files it and leaves it, because the work prompt says so: "file it
with the `create_item` tool … instead of fixing it". The owner then has to start another session for
a fix the first one could have made. The owner wants sessions to track what they find and include
the fix in the batch.

## What a session does
1. **Look first.** `list_items`, also with status hold and in_review, for an item that covers the bug.
2. **Track it.** An open item covers it: add a comment with what it saw. None does: `create_item`.
3. **Fix it here**, when all of these hold (my call on the limits):
   - it is in a repo of this checkout;
   - the fix is small and clear: no plan of its own, no change of data model, public API or
     dependencies;
   - it needs no decision from the owner;
   - it can be verified in this session.

   Then `add_to_batch` before the work, a commit that names the key, and a line under "Also fixed" in
   the PR body and in the last message. The item closes with the merge.
4. **Otherwise leave it filed**, and say in the last message which limit it hit.

This is for bugs. An improvement it thinks of is filed, not built (my call: otherwise batches grow
without end). The batch's own items come first. When they need no change to the repos, or the batch's
instructions limit what it may change, the session only files the bug.

## Rules the server keeps
`add_to_batch` gets `found: true` for an item the session adds by itself. For those the server refuses:
- an item on hold: only the owner takes it off;
- a done or canceled item: a bug that came back is a new item that names the old one;
- an item the owner left out on the proposal card, also after later messages;
- an item in review, or being worked on elsewhere: in another live session, or by hand;
- an item in an unfinished step of an orchestration's plan, or in a plan change that waits for the
  owner.

The first two hold for items of its own batch too. The checks depend on the session saying that it
found the item (`found: true`); the prompt and the tool tell it to.

The refusal says why, and the session leaves the item filed. Items the owner asks for in the chat
work as today.

The session shows "Found and added to this batch: DISP-12", so the owner sees that the batch grew.

## Unchanged
- A neighbour project's bugs go to its triage, as today.
- Release sessions still change no other code. Planners and chats still change no code.
- Scheduled and orchestrated batches are work sessions, so they follow the new rule too. With
  auto-merge on, such a fix merges with the batch, after the same checks.

## Checked by
Tests for the prompt text and for each refusal. Then a real batch in a project with a planted bug.

## Approaches
- **A. New prompt rule plus server guards (proposed).** Small, and a session cannot take work that
  is on hold or held elsewhere.
- **B. Prompt only.** Smaller still, but two sessions can then fix the same item.
- **C. Ask the owner before each fix.** Most control, but it stops unattended runs and sends the
  questions this is meant to remove.
