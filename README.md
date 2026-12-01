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

## Labels must exist in Motion

Motion has no API to create labels — they are made in the UI. When a create
names a label that doesn't exist in the workspace, Motion fails with a 404
`Unknown workspace label: <name>`. The tools handle this automatically:

- **Fallback**: the missing label is dropped and the request retried, so the
  todo is still created. Other unknown labels are dropped the same way and
  reported as `droppedLabels` in the result.
- **Setup task**: if it is the *default* label (`MOTION_DEFAULT_LABEL`, usually
  `devin`) that is missing, an urgent ASAP task named
  `[motion-mcp] Create label "devin" in this workspace` is created (once —
  existing open ones are reused). It explains what to do; the affected todos
  are tracked as `motion-mcp-pending:<taskId> <sourceUrl>` comments on it, and
  the create result includes `labelPending` + `setupTaskId`.
- **Dedupe still works**: while the label is missing, sourceUrl dedupe falls
  back to scanning those pending comments.
- **Auto-reconcile**: once the label exists, the next `create_task` call
  re-applies it to up to 5 pending todos per call (`reconciled`, capped as
  `reconcileRemaining`), posts `motion-mcp-done:<taskId>` comments, and
  completes the setup task(s) when nothing remains pending.

## Setup: Devin Cloud bot

Bot settings → Connections → add custom MCP:

- **Transport**: STDIO
- **Command**: `npx`
- **Args**: `["-y", "--allow-git=root", "github:Admin-Unknown/motion-mcp#v0.2.0"]`
- **Env**: `MOTION_API_KEY` = your Motion API key (store it as the env value);
  optionally `MOTION_WORKSPACE_ID`.

Add the `motion-todos` skill (`skills/motion-todos/SKILL.md` in this repo) to
the bot/workspace so the agent knows *when* to create Motion todos.

## Setup: local Devin CLI

```bash
devin mcp add -s user motion -- npx -y --allow-git=root github:Admin-Unknown/motion-mcp#v0.2.0
export MOTION_API_KEY=...   # or add to your shell profile / .env
```

## Why `--allow-git=root` and a pinned tag

npm 12 refuses to install packages from git (`EALLOWGIT`) or remote tarball
URLs (`EALLOWREMOTE`) by default. `--allow-git=root` allows only this
top-level package to come from GitHub; its dependencies still come from the
npm registry. Verified on npm 10, 11 and 12 (older versions accept the flag).

Pinning `#vX.Y.Z` means bots run a known release, not whatever is on `main`.
To release: bump `version` in `package.json` and `src/index.js`, commit,
`git tag vX.Y.Z && git push --tags`, then update the tag in each bot's MCP args.

## Future deployment options

The GitHub install is the starting point. Two upgrade paths, in order of effort:

### 1. Publish to the npm registry

When: other people use it, cold starts (git clone + install per session) get
annoying, or a future npm stops honouring `--allow-git`.

- `motion-mcp` and `@admin-unknown/motion-mcp` were both unclaimed on npm
  (checked 2026-12-01). Prefer the scoped name.
- Needs an npm account with 2FA; publish with `npm publish --access public`
  (ideally from GitHub Actions with provenance rather than a local token).
- Bot args become `["-y", "@admin-unknown/motion-mcp@X.Y.Z"]` (pin the
  version) and the `--allow-git` flag goes away.
- No code changes needed: `bin`, `files` and `engines` are already set.

### 2. Always-on hosted service (Streamable HTTP)

When: many bots/tools should share one endpoint, the 12 req/min Motion limit
needs one shared throttle instead of one per session, or something must run
without a session (e.g. scheduled Jira → Motion sync).

- Code: add a second entry point using the SDK's
  `StreamableHTTPServerTransport`; `src/tools.js` and `src/motion-client.js`
  are transport-agnostic and are reused as-is.
- Auth: the endpoint becomes internet-reachable, so require a bearer token on
  every request (separate from the Motion key). Keep `MOTION_API_KEY` in the
  host's secret store (e.g. AWS Secrets Manager); callers never see it.
- Hosting: a small always-on container (e.g. AWS App Runner / ECS Fargate) or
  a Lambda function URL. A single long-lived process is what makes the shared
  rate limiter work; Lambda would need the throttle state in a shared store.
- Devin bots then add it as an **HTTP** MCP (URL + `Authorization: Bearer …`
  header) instead of STDIO, or via a Devin plugin whose `.mcp.json` declares
  the URL with a `${MOTION_MCP_TOKEN}` header placeholder.
- Keep the no-delete/no-move tool policy: anyone who can reach the endpoint
  with the token can use every tool.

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
