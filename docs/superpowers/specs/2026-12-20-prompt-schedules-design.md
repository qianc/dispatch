# Prompt schedules (DISP-307)

A schedule with `run_kind: "prompt"` runs a whole goal, in the owner's words, as an **unattended orchestration**.

## Schedule fields
- `prompt_md`: the goal.
- `project_ids`: the schedule's project and its neighbour projects (cross-project access). The API takes `project_keys`.
- `finish`: how the batches end.
  - `review`: auto-merge off, so the PR waits for the owner.
  - `merge`: auto-merge on GitHub, or local if the run options say so, with `deploy: false`.
  - `deploy`: merge, then the repo's deploy command.

  Push/PR is not a fourth option: every batch already pushes and opens a PR.

## At a slot
`Scheduler.run` → `Orchestrator.startScheduled`. One open run per schedule; a second slot is a 409 on `last_error`. The orchestration has `unattended` set and the session has `schedule_id` set.

## Unattended rules
- Its first `set_plan` approves itself. Later changes that are not minor still wait for the owner.
- `cannot_run(reason)` (plan phase only) stops it before planning. The turn end pushes "waiting for you".
- When the owner writes, `unattended` is cleared and the normal approval flow applies.
- `finish` is also allowed in the plan phase when there are no steps (nothing to do).
- At `finish` the report goes into the orchestrator's agent sources. These are the sources of the items it filed; if there are none, a new one in the first project.
- If no step opened a PR, the session completes by itself with no push.

## Deploy skip
The new run option `deploy` (default `true`). `GitHub.deploy` returns early when it is `false`, and the step does not wait for a deploy.

## Approaches considered
- Reuse a run-kind brief file with a planner session. Rejected: a planner cannot run steps across projects or follow batches to the merge.
- An orchestration that waits for an approval with a timeout. Rejected: there is no owner at plan time, and a timeout only delays the same decision.
