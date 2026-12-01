import { z } from "zod";
import { defaultTaskDueDate, todayYmd } from "./dates.js";

const PRIORITIES = ["ASAP", "HIGH", "MEDIUM", "LOW"];
const DEADLINE_TYPES = ["HARD", "SOFT"];
const TASK_TYPES = ["task", "reminder"];
const SCHEDULE = "Work Hours";
const DEFAULT_LIMIT = 50;
const MAX_PAGES = 100; // safety cap for cursor pagination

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
        labels: [...new Set([...(args.labels ?? []), config.defaultLabel])],
      };
      const description = buildDescription(args.description, sourceUrl);
      if (description) body.description = description;

      const created = await client.createTask(body);
      return { created: true, task: compactTask(created) };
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
        const statuses = await client.getStatuses(workspaceId);
        const wanted = args.completed
          ? statuses?.find((s) => s.isResolvedStatus)
          : statuses?.find((s) => s.isDefaultStatus);
        if (!wanted) {
          throw new Error(
            `No ${args.completed ? "resolved" : "default"} status found for workspace ${workspaceId}`,
          );
        }
        patch.status = wanted.name;
      }

      if (Object.keys(patch).length === 0) {
        throw new Error("No fields provided to update");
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
