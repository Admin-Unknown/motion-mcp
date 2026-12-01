---
name: motion-todos
description: >-
  Create Motion todos/reminders for the user when Devin hands work back to them —
  PR ready for their review, a manual step only they can do, a decision needed,
  or a promised follow-up. Do NOT use for the agent's own internal steps.
---

# Motion todos

Use the `motion-mcp` MCP tools (`create_task`, `update_task`, `add_comment`,
`list_tasks`, `list_projects`, `list_workspaces`) to put items on the user's
Motion workspace.

## When to create a Motion task

Create one ONLY when work is handed back to the user or otherwise needs them:

- A PR is ready for **their** review/merge.
- A manual step only they can perform (deploy approval, secret rotation,
  clicking something in a UI, verifying on their device).
- A decision is needed from them before work can continue.
- A follow-up was promised to them (e.g. "check the migration tomorrow").

Do NOT create Motion tasks for the agent's own internal steps, subtasks,
reminders to itself, or tracking work it will do autonomously — that pollutes
the user's todo list.

## How to call `create_task`

- **Always pass `sourceUrl`** — the PR, issue, or session link. It is appended
  to the task description and lets the server dedupe, so retrying a create is
  safe and will return `created: false` instead of a second copy.
- **`name`**: imperative and short ("Review PR #123: fix banner overlap").
- **`type`**: `task` for work that takes time; `reminder` for a point-in-time
  nudge (a `dueDate` is then required and `durationMinutes` must not be set).
- **`priority`/`durationMinutes`/`dueDate`**: match real urgency and size —
  `ASAP` for prod-down blockers, `HIGH` for same-day, default `MEDIUM`/
  30 min / 3 working days at 17:00 UTC otherwise.
- **`autoSchedule`** (tasks): leave `true` so Motion schedules it inside Work
  Hours; use `deadlineType: HARD` only for true fixed deadlines.
- **`reminder` + `dueDate`**: use reminders for time-specific nudges ("renew
  cert before Friday", "check back after release window").
- **`labels`**: extra labels are added on top of the default `devin` label.

## Follow-ups

- `update_task` to change duration/priority/dueDate, switch type, or mark done
  (`completed: true` moves the task to the workspace's resolved status).
  `description` replaces the existing one — pass `sourceUrl` again alongside it
  so the source link (and dedupe) is kept. The `devin` default label is always
  retained when updating `labels`.
- **Missing labels**: if `create_task` returns `labelPending`, the default
  label doesn't exist in the workspace yet — tell the user an urgent setup
  task was added in Motion asking them to create it; once they do, the next
  create auto-tags the pending todos and completes that task. If the result
  includes `droppedLabels`, mention which labels were skipped because they
  don't exist in the workspace.
- `add_comment` for extra context or status notes on an existing task.
- `list_tasks` to find an existing task before updating it.

There are intentionally no delete/move/unassign tools — anyone who can message
the bot can use its connections, so destructive operations stay in the Motion UI.
