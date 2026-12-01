import { z } from "zod";
import { defaultTaskDueDate, todayYmd, workingDaysDueDate } from "./dates.js";

const PRIORITIES = ["ASAP", "HIGH", "MEDIUM", "LOW"];
const DEADLINE_TYPES = ["HARD", "SOFT"];
const TASK_TYPES = ["task", "reminder"];
const SCHEDULE = "Work Hours";
const DEFAULT_LIMIT = 50;
const MAX_PAGES = 100; // safety cap for cursor pagination
const RECONCILE_MAX = 5; // pending tasks re-labelled per create_task call
const SETUP_MARKER_RE = /motion-mcp-(pending|done):([A-Za-z0-9_-]+)/g;
const PENDING_MARKER_RE = /motion-mcp-pending:([A-Za-z0-9_-]+)/g;
const UNKNOWN_LABEL_RE = /Unknown workspace label: (.+)/;

export const setupTaskName = (label) =>
  `[motion-mcp] Create label "${label}" in this workspace`;

export function createConfig({
  envWorkspaceId = null,
  defaultLabel = "devin",
  now = () => new Date(),
} = {}) {
  return {
    envWorkspaceId,
    defaultLabel,
    now,
    resolvedWorkspaceId: null, // cached single-workspace resolution
  };
}

// ---------------------------------------------------------------------------
// Mapping helpers
// ---------------------------------------------------------------------------

export function compactTask(t) {
  const isReminder = t.duration === "REMINDER";
  return {
    id: t.id,
    name: t.name,
    type: isReminder ? "reminder" : "task",
    durationMinutes: typeof t.duration === "number" ? t.duration : null,
    priority: t.priority ?? null,
    dueDate: t.dueDate ?? null,
    deadlineType: t.deadlineType ?? null,
    completed: t.completed ?? false,
    status: t.status?.name ?? null,
    project: t.project?.name ?? null,
    labels: Array.isArray(t.labels) ? t.labels.map((l) => l.name) : [],
  };
}

export async function resolveWorkspaceId(client, config, argWorkspaceId) {
  if (argWorkspaceId) return argWorkspaceId;
  if (config.envWorkspaceId) return config.envWorkspaceId;
  if (config.resolvedWorkspaceId) return config.resolvedWorkspaceId;

  const workspaces = await collectWorkspaces(client);
  if (workspaces.length === 0) {
    throw new Error("No Motion workspaces found for this API key");
  }
  if (workspaces.length > 1) {
    const list = workspaces.map((w) => `${w.name} (${w.id})`).join(", ");
    throw new Error(
      `Multiple Motion workspaces exist; pass workspaceId explicitly. Workspaces: ${list}`,
    );
  }
  config.resolvedWorkspaceId = workspaces[0].id;
  return config.resolvedWorkspaceId;
}

async function collectWorkspaces(client) {
  const all = [];
  let cursor;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const resp = await client.listWorkspaces(cursor);
    all.push(...(resp?.workspaces ?? []));
    cursor = resp?.meta?.nextCursor;
    if (!cursor) break;
  }
  return all;
}

async function collectTasks(client, params, limit) {
  const items = [];
  let cursor;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const resp = await client.listTasks({ ...params, cursor });
    items.push(...(resp?.tasks ?? []));
    cursor = resp?.meta?.nextCursor;
    if (!cursor || items.length >= limit) break;
  }
  return items.slice(0, limit);
}

function autoScheduledBody({ autoSchedule, startDate, deadlineType, config }) {
  if (!autoSchedule) return null;
  return {
    startDate: startDate ?? todayYmd(config.now()),
    deadlineType: deadlineType ?? "SOFT",
    schedule: SCHEDULE,
  };
}

function buildDescription(description, sourceUrl) {
  const parts = [];
  if (description) parts.push(description);
  if (sourceUrl) parts.push(`Source: ${sourceUrl}`);
  return parts.length ? parts.join("\n\n") : undefined;
}

// True when `description` contains `sourceUrl` as a whole URL — the character
// after the match must be absent or outside [A-Za-z0-9_-/], so "/pull/12"
// does not match "/pull/123" while a trailing "." still counts as a boundary.
// Also checks the HTML-escaped form ("&" -> "&amp;") since Motion stores
// descriptions as HTML. Every occurrence is scanned, not just the first.
export function descriptionHasSource(description, sourceUrl) {
  if (typeof description !== "string" || !sourceUrl) return false;
  const variants = new Set([sourceUrl, sourceUrl.replaceAll("&", "&amp;")]);
  for (const needle of variants) {
    let from = 0;
    for (;;) {
      const idx = description.indexOf(needle, from);
      if (idx === -1) break;
      const next = description.charAt(idx + needle.length);
      if (next === "" || !/[A-Za-z0-9_\-/]/.test(next)) return true;
      from = idx + 1;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Missing-label fallback + setup task machinery
//
// Motion labels can only be created in the UI. When the default label does not
// exist yet, every create that names it fails with a 404
// "Unknown workspace label: <name>". We then: drop unknown labels and retry,
// keep an urgent setup task asking the user to create the label, and track the
// affected todos as `motion-mcp-pending:<taskId> <sourceUrl|->` comments on
// that task. Once the label exists, the next create_task reconciles pending
// todos (re-applies the label, posts `motion-mcp-done:<taskId>`) and completes
// the setup task(s). All state lives in Motion — nothing is stored locally.
// ---------------------------------------------------------------------------

export function unknownLabelFrom(err) {
  if (err?.status !== 404) return null;
  const m = UNKNOWN_LABEL_RE.exec(err.motionMessage ?? "");
  return m ? m[1].trim() : null;
}

// Calls send(labels); on an unknown-label 404 removes that label and retries
// until success or the failure is something else / a label not in the list.
export async function withLabelFallback(labels, send) {
  const dropped = [];
  let current = [...labels];
  for (;;) {
    try {
      const result = await send(current);
      return { result, dropped };
    } catch (err) {
      const bad = unknownLabelFrom(err);
      if (bad === null || !current.includes(bad)) throw err;
      dropped.push(bad);
      current = current.filter((l) => l !== bad);
    }
  }
}

export async function findOpenSetupTasks(client, config, workspaceId) {
  const name = setupTaskName(config.defaultLabel);
  const tasks = await collectTasks(client, { workspaceId, name }, Number.MAX_SAFE_INTEGER);
  return tasks.filter((t) => !t.completed && t.name === name);
}

async function createSetupTask(client, config, workspaceId) {
  const label = config.defaultLabel;
  return client.createTask({
    name: setupTaskName(label),
    workspaceId,
    duration: 15,
    priority: "ASAP",
    dueDate: workingDaysDueDate(config.now(), 1),
    autoScheduled: {
      startDate: todayYmd(config.now()),
      deadlineType: "SOFT",
      schedule: SCHEDULE,
    },
    description:
      `Devin bots tried to add todos to this workspace with the label \`${label}\`, ` +
      `which does not exist in this Motion workspace (Motion labels cannot be ` +
      `created via the API).\n\n` +
      `Please create a label named \`${label}\` in this workspace's settings ` +
      `(Labels). The affected todos were created without the label and are ` +
      `listed in this task's comments. After creating the label nothing else ` +
      `is needed — the next todo a bot adds will tag them and complete this task.`,
  });
}

async function collectComments(client, taskId) {
  const all = [];
  let cursor;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const resp = await client.listComments(taskId, cursor);
    all.push(...(resp?.comments ?? []));
    cursor = resp?.meta?.nextCursor;
    if (!cursor) break;
  }
  return all;
}

// Scans comments on all open setup tasks. Returns { pending, done } where
// pending = [{ taskId, setupTaskId, content }] for pending entries not yet
// marked done, and done = Set<taskId>. (Exported for scripts/smoke.js.)
export async function scanSetupState(client, setupTasks) {
  const done = new Set();
  const entries = [];
  for (const st of setupTasks) {
    const comments = await collectComments(client, st.id);
    for (const c of comments) {
      const content = c?.content ?? "";
      for (const m of content.matchAll(SETUP_MARKER_RE)) {
        if (m[1] === "done") done.add(m[2]);
        else entries.push({ taskId: m[2], setupTaskId: st.id, content });
      }
    }
  }
  return { pending: entries.filter((e) => !done.has(e.taskId)), done };
}

// Pending entries (not done) whose comment content contains the sourceUrl.
async function findPendingBySource(client, setupTasks, sourceUrl) {
  const done = new Set();
  const hits = [];
  for (const st of setupTasks) {
    const comments = await collectComments(client, st.id);
    for (const c of comments) {
      const content = c?.content ?? "";
      for (const m of content.matchAll(SETUP_MARKER_RE)) {
        if (m[1] === "done") done.add(m[2]);
      }
      if (descriptionHasSource(content, sourceUrl)) {
        for (const m of content.matchAll(PENDING_MARKER_RE)) {
          hits.push({ taskId: m[1], setupTaskId: st.id });
        }
      }
    }
  }
  return hits.filter((h) => !done.has(h.taskId));
}

async function statusNameForCompletion(client, workspaceId, completed) {
  const statuses = await client.getStatuses(workspaceId);
  const wanted = completed
    ? statuses?.find((s) => s.isResolvedStatus)
    : statuses?.find((s) => s.isDefaultStatus);
  if (!wanted) {
    throw new Error(
      `No ${completed ? "resolved" : "default"} status found for workspace ${workspaceId}`,
    );
  }
  return wanted.name;
}

async function completeTask(client, config, workspaceId, taskId) {
  const status = await statusNameForCompletion(client, workspaceId, true);
  return client.updateTask(taskId, { status });
}

// ---------------------------------------------------------------------------
// Tool handlers: async (client, config, args) => result object
// ---------------------------------------------------------------------------

export const TOOLS = {
  list_workspaces: {
    description:
      "List Motion workspaces the API key can access. Returns [{id, name}].",
    inputSchema: {},
    handler: async (client) => {
      const workspaces = await collectWorkspaces(client);
      return workspaces.map((w) => ({ id: w.id, name: w.name }));
    },
  },

  list_projects: {
    description:
      "List projects in a Motion workspace. Returns [{id, name}].",
    inputSchema: {
      workspaceId: z.string().optional().describe("Motion workspace id"),
    },
    handler: async (client, config, args) => {
      const workspaceId = await resolveWorkspaceId(client, config, args.workspaceId);
      const projects = [];
      let cursor;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const resp = await client.listProjects(workspaceId, cursor);
        projects.push(...(resp?.projects ?? []));
        cursor = resp?.meta?.nextCursor;
        if (!cursor) break;
      }
      return projects.map((p) => ({ id: p.id, name: p.name }));
    },
  },

  list_tasks: {
    description:
      "List tasks/reminders in a Motion workspace. Follows cursor pagination until limit.",
    inputSchema: {
      workspaceId: z.string().optional(),
      projectId: z.string().optional(),
      label: z.string().optional(),
      name: z.string().optional().describe("Case-insensitive substring match"),
      includeCompleted: z.boolean().optional().default(false),
      limit: z.number().int().positive().optional().default(DEFAULT_LIMIT),
    },
    handler: async (client, config, args) => {
      const workspaceId = await resolveWorkspaceId(client, config, args.workspaceId);
      const includeCompleted = args.includeCompleted ?? false;
      const limit = args.limit ?? DEFAULT_LIMIT;
      const tasks = await collectTasks(
        client,
        {
          workspaceId,
          projectId: args.projectId,
          label: args.label,
          name: args.name,
          includeAllStatuses: includeCompleted ? true : undefined,
        },
        limit,
      );
      return tasks
        .filter((t) => includeCompleted || !t.completed)
        .map(compactTask);
    },
  },

  create_task: {
    description:
      "Create a Motion task or reminder. Defaults: 30min MEDIUM SOFT task, auto-scheduled " +
      "during Work Hours, due 3 working days out at 17:00 UTC. Reminders require an explicit " +
      "dueDate. Pass sourceUrl (PR/issue/session link) so duplicates are not created.",
    inputSchema: {
      name: z.string().describe("Task title"),
      type: z.enum(TASK_TYPES).optional().default("task"),
      durationMinutes: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Duration in minutes (tasks only)"),
      priority: z.enum(PRIORITIES).optional().default("MEDIUM"),
      dueDate: z.string().optional().describe("ISO 8601 datetime; required for reminders"),
      deadlineType: z.enum(DEADLINE_TYPES).optional().default("SOFT"),
      autoSchedule: z
        .boolean()
        .optional()
        .describe("Default true for tasks, false for reminders"),
      startDate: z.string().optional().describe("YYYY-MM-DD auto-schedule start date"),
      projectId: z.string().optional(),
      workspaceId: z.string().optional(),
      labels: z.array(z.string()).optional(),
      description: z.string().optional().describe("GitHub-flavored markdown"),
      sourceUrl: z
        .string()
        .url()
        .optional()
        .describe("PR/issue/session link, appended to the description and used for dedupe"),
    },
    handler: async (client, config, args) => {
      const type = args.type ?? "task";
      const isReminder = type === "reminder";
      const durationMinutes = args.durationMinutes ?? 30;

      if (isReminder && args.durationMinutes !== undefined) {
        throw new Error("durationMinutes cannot be set for type 'reminder'");
      }
      if (isReminder && !args.dueDate) {
        throw new Error("dueDate is required for type 'reminder'");
      }

      const workspaceId = await resolveWorkspaceId(client, config, args.workspaceId);
      const sourceUrl = args.sourceUrl;

      // Open setup tasks are needed both for comment-based dedupe and reconcile.
      const setupTasks = await findOpenSetupTasks(client, config, workspaceId);

      if (sourceUrl) {
        const existing = await collectTasks(
          client,
          { workspaceId, label: config.defaultLabel },
          Number.MAX_SAFE_INTEGER,
        );
        const dup = existing.find(
          (t) => !t.completed && descriptionHasSource(t.description, sourceUrl),
        );
        if (dup) {
          return { created: false, reason: "duplicate", task: compactTask(dup) };
        }

        // The label-based list finds nothing while the label is missing, so
        // also scan pending comments on open setup tasks for the sourceUrl.
        if (setupTasks.length) {
          for (const hit of await findPendingBySource(client, setupTasks, sourceUrl)) {
            try {
              const t = await client.getTask(hit.taskId);
              if (!t.completed) {
                return { created: false, reason: "duplicate", task: compactTask(t) };
              }
            } catch (err) {
              if (err?.status !== 404) throw err; // stale entry: ignore
            }
          }
        }
      }

      const autoSchedule = args.autoSchedule ?? !isReminder;
      const body = {
        name: args.name,
        workspaceId,
        ...(args.projectId ? { projectId: args.projectId } : {}),
        dueDate: args.dueDate ?? (isReminder ? undefined : defaultTaskDueDate(config.now())),
        duration: isReminder ? "REMINDER" : durationMinutes,
        priority: args.priority ?? "MEDIUM",
        autoScheduled: autoScheduledBody({
          autoSchedule,
          startDate: args.startDate,
          deadlineType: args.deadlineType ?? "SOFT",
          config,
        }),
      };
      const description = buildDescription(args.description, sourceUrl);
      if (description) body.description = description;

      const labels = [...new Set([...(args.labels ?? []), config.defaultLabel])];
      const { result: created, dropped } = await withLabelFallback(labels, (ls) =>
        // Motion 400s on an empty labels array — omit the key instead.
        client.createTask(ls.length ? { ...body, labels: ls } : { ...body }),
      );

      const result = { created: true, task: compactTask(created) };
      const defaultDropped = dropped.includes(config.defaultLabel);
      const otherDropped = dropped.filter((l) => l !== config.defaultLabel);
      if (otherDropped.length) result.droppedLabels = otherDropped;

      if (defaultDropped) {
        // The default label does not exist yet: track this todo as a pending
        // comment on the (first) open setup task, creating one if needed.
        let setupTask = setupTasks[0];
        if (!setupTask) {
          setupTask = await createSetupTask(client, config, workspaceId);
        }
        await client.createComment({
          taskId: setupTask.id,
          content: "`motion-mcp-pending:" + created.id + "` `" + (sourceUrl ?? "-") + "`",
        });
        result.labelPending = config.defaultLabel;
        result.setupTaskId = setupTask.id;
      } else if (setupTasks.length) {
        // The default label was applied, so it exists now: reconcile pending
        // todos tracked on the open setup task(s).
        const { pending } = await scanSetupState(client, setupTasks);
        const reconciled = [];
        const reconcileErrors = [];
        let processed = 0;
        for (const entry of pending.slice(0, RECONCILE_MAX)) {
          try {
            const t = await client.getTask(entry.taskId);
            const keep = (t.labels ?? []).map((l) => l.name);
            await client.updateTask(entry.taskId, {
              labels: [...new Set([...keep, config.defaultLabel])],
            });
            await client.createComment({
              taskId: entry.setupTaskId,
              content: "`motion-mcp-done:" + entry.taskId + "`",
            });
            reconciled.push(entry.taskId);
            processed += 1;
          } catch (err) {
            if (err?.status === 404) {
              // Task deleted since it was queued — still record it as done.
              await client.createComment({
                taskId: entry.setupTaskId,
                content: "`motion-mcp-done:" + entry.taskId + "`",
              });
              processed += 1;
            } else {
              reconcileErrors.push({
                taskId: entry.taskId,
                message: err instanceof Error ? err.message : String(err),
              });
              break;
            }
          }
        }
        if (reconciled.length) result.reconciled = reconciled;
        if (reconcileErrors.length) result.reconcileErrors = reconcileErrors;
        const remaining = pending.length - processed;
        if (remaining > 0) result.reconcileRemaining = remaining;
        if (remaining === 0 && reconcileErrors.length === 0) {
          for (const st of setupTasks) {
            await completeTask(client, config, workspaceId, st.id);
          }
        }
      }

      return result;
    },
  },

  update_task: {
    description:
      "Update a Motion task. Only provided fields are sent. completed:true moves the task " +
      "to the workspace's resolved status; completed:false moves it to the default status. " +
      "Switching type to 'reminder' requires a dueDate (given or already on the task). " +
      "description replaces the existing one — pass sourceUrl again to keep the source link.",
    inputSchema: {
      taskId: z.string().describe("Motion task id"),
      name: z.string().optional(),
      type: z.enum(TASK_TYPES).optional(),
      durationMinutes: z.number().int().positive().optional(),
      priority: z.enum(PRIORITIES).optional(),
      dueDate: z.string().optional().describe("ISO 8601 datetime"),
      deadlineType: z.enum(DEADLINE_TYPES).optional(),
      autoSchedule: z.boolean().optional(),
      startDate: z.string().optional().describe("YYYY-MM-DD"),
      status: z.string().optional().describe("Workspace status name"),
      completed: z.boolean().optional(),
      description: z.string().optional(),
      sourceUrl: z
        .string()
        .url()
        .optional()
        .describe("Re-appended to description as 'Source: <url>'; required when description is set"),
      labels: z
        .array(z.string())
        .optional()
        .describe("Full label set (replaces existing labels); the default label is always kept"),
    },
    handler: async (client, config, args) => {
      const { taskId } = args;
      if (args.status !== undefined && args.completed !== undefined) {
        throw new Error("status and completed are mutually exclusive");
      }
      if (args.type === "reminder" && args.durationMinutes !== undefined) {
        throw new Error("durationMinutes cannot be set for type 'reminder'");
      }
      if (args.sourceUrl !== undefined && args.description === undefined) {
        throw new Error("sourceUrl requires description");
      }

      const needsExisting =
        (args.type === "reminder" && !args.dueDate) || args.completed !== undefined;
      const existing = needsExisting ? await client.getTask(taskId) : null;

      const patch = {};
      if (args.name !== undefined) patch.name = args.name;
      if (args.priority !== undefined) patch.priority = args.priority;
      if (args.description !== undefined) {
        patch.description = buildDescription(args.description, args.sourceUrl);
      }
      if (args.labels !== undefined) {
        patch.labels = [...new Set([...args.labels, config.defaultLabel])];
      }
      if (args.status !== undefined) patch.status = args.status;

      let dueDate = args.dueDate;
      if (args.type === "reminder" && !dueDate) {
        dueDate = existing?.dueDate;
        if (!dueDate) {
          throw new Error(
            "Switching to type 'reminder' requires a dueDate (none given and the task has none)",
          );
        }
      }
      if (dueDate !== undefined) patch.dueDate = dueDate;

      if (args.type === "reminder") {
        patch.duration = "REMINDER";
      } else if (args.durationMinutes !== undefined) {
        patch.duration = args.durationMinutes;
      } else if (args.type === "task") {
        patch.duration = 30;
      }

      if (args.autoSchedule === false) {
        patch.autoScheduled = null;
      } else if (
        args.autoSchedule === true ||
        args.startDate !== undefined ||
        args.deadlineType !== undefined
      ) {
        patch.autoScheduled = autoScheduledBody({
          autoSchedule: true,
          startDate: args.startDate,
          deadlineType: args.deadlineType,
          config,
        });
      }

      if (args.completed !== undefined) {
        const workspaceId =
          existing?.workspace?.id ??
          (await resolveWorkspaceId(client, config, undefined));
        patch.status = await statusNameForCompletion(client, workspaceId, args.completed);
      }

      if (Object.keys(patch).length === 0) {
        throw new Error("No fields provided to update");
      }

      if (patch.labels !== undefined) {
        const { labels: requestedLabels, ...rest } = patch;
        const { result: updated, dropped } = await withLabelFallback(requestedLabels, (ls) => {
          // Motion 400s on an empty labels array — omit the key; if that leaves
          // nothing to patch, just re-read the task instead of sending a PATCH.
          if (ls.length) return client.updateTask(taskId, { ...rest, labels: ls });
          return Object.keys(rest).length
            ? client.updateTask(taskId, rest)
            : client.getTask(taskId);
        });
        if (dropped.length) {
          return { task: compactTask(updated), droppedLabels: dropped };
        }
        return compactTask(updated);
      }
      const updated = await client.updateTask(taskId, patch);
      return compactTask(updated);
    },
  },

  add_comment: {
    description: "Add a markdown comment to a Motion task.",
    inputSchema: {
      taskId: z.string().describe("Motion task id"),
      content: z.string().describe("GitHub-flavored markdown comment"),
    },
    handler: async (client, config, args) => {
      const comment = await client.createComment({
        taskId: args.taskId,
        content: args.content,
      });
      return { id: comment?.id ?? null, taskId: args.taskId };
    },
  },
};
