# motion-mcp

A standalone STDIO MCP server that exposes [Motion](https://www.usemotion.com)
(usemotion.com) todo/task tools so Devin sessions and bots can add items to the
user's Motion workspace — e.g. when a PR is ready for review, a manual step is
needed, a decision is required, or a follow-up was promised.

Plain JavaScript ESM, no build step. Requires Node.js >= 20.

## Tools

| Tool | Purpose |
|------|---------|
| `list_workspaces` | List accessible workspaces (`[{id, name}]`) |
| `list_projects` | List projects in a workspace |
| `list_tasks` | List tasks/reminders with filters (workspace, project, label, name, completed), cursor-paginated up to `limit` |
| `create_task` | Create a task or reminder. Defaults: 30 min, MEDIUM, SOFT deadline, auto-scheduled in Work Hours, due 3 working days out at 17:00 UTC. Reminders require `dueDate` and use `duration: "REMINDER"`. `sourceUrl` is appended to the description and used to dedupe retries. |
| `update_task` | Patch provided fields only. `completed: true` moves the task to the workspace's resolved status (PATCH has no completion flag in the Motion API). |
| `add_comment` | Add a markdown comment to a task |

There are intentionally **no delete, move, or unassign tools**: anyone who can
message a bot can use its connections, so destructive operations are limited to
the Motion UI. (The raw client still supports `DELETE /tasks/{id}` — it is used
only by `scripts/smoke.js` to clean up resources it created itself.)

## Environment variables

| Variable | Required | Default | Purpose |
|----------|----------|---------|---------|
| `MOTION_API_KEY` | yes* | — | Motion API key (`X-API-Key` header). *If unset, the server still starts and lists tools, but every tool call returns an error saying `MOTION_API_KEY` is not set.* |
| `MOTION_WORKSPACE_ID` | no | — | Workspace to use when a tool's `workspaceId` arg is omitted. If unset and the key has exactly one workspace, it is used (and cached); otherwise the tool errors listing workspace names/ids. |
| `MOTION_DEFAULT_LABEL` | no | `devin` | Label added to every created task and used for sourceUrl dedupe. |

The client serialises requests at least 5s apart (12 req/min individual-plan
rate limit) and retries HTTP 429 up to 3 times honouring `Retry-After`.

## Setup: Devin Cloud bot

Bot settings → Connections → add custom MCP:

- **Transport**: STDIO
- **Command**: `npx`
- **Args**: `["-y", "github:Admin-Unknown/motion-mcp"]`
- **Env**: `MOTION_API_KEY` = your Motion API key (store it as the env value);
  optionally `MOTION_WORKSPACE_ID`.

Add the `motion-todos` skill (`skills/motion-todos/SKILL.md` in this repo) to
the bot/workspace so the agent knows *when* to create Motion todos.

## Setup: local Devin CLI

```bash
devin mcp add -s user motion -- npx -y github:Admin-Unknown/motion-mcp
export MOTION_API_KEY=...   # or add to your shell profile / .env
```

## Development

```bash
npm install
npm test          # node --test, mocked fetch — no live API calls
npm run smoke     # LIVE smoke test; requires MOTION_API_KEY (see scripts/smoke.js)
```

## Layout

```
src/index.js          # STDIO entry point (bin)
src/motion-client.js  # rate-limited, serialised Motion REST client
src/tools.js          # tool schemas + handlers (pure; no stdio)
src/dates.js          # working-day arithmetic for default due dates
scripts/smoke.js      # live end-to-end probe (creates then deletes its own tasks)
skills/motion-todos/  # Devin skill: when/how to create Motion todos
```
