import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { TOOLS, createConfig, compactTask, descriptionHasSource } from "../src/tools.js";

const NOW = new Date("2026-12-04T08:30:00Z"); // a Friday

function stubClient(overrides = {}) {
  const calls = [];
  const client = new Proxy(
    {
      calls,
      listWorkspaces: async () => ({ workspaces: [], meta: {} }),
      listProjects: async () => ({ projects: [], meta: {} }),
      listTasks: async () => ({ tasks: [], meta: {} }),
      getTask: async () => ({}),
      createTask: async (body) => ({ id: "t-new", ...body, completed: false }),
      updateTask: async (id, body) => ({ id, ...body, completed: false }),
      getStatuses: async () => [],
      createComment: async (body) => ({ id: "c1", ...body }),
      ...overrides,
    },
    {
      get(target, prop) {
        if (prop === "calls") return calls;
        if (prop in target) {
          const value = target[prop];
          if (typeof value === "function") {
            return async (...args) => {
              calls.push({ method: prop, args });
              return value(...args);
            };
          }
        }
        return undefined;
      },
    },
  );
  return client;
}

const taskShape = z.object(TOOLS.create_task.inputSchema);

// --- create_task ---

test("create_task defaults: 30min MEDIUM task, Work Hours, SOFT, devin label, due 3wd 17:00Z", async () => {
  const client = stubClient();
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.create_task.handler(client, config, taskShape.parse({ name: "Do thing" }));

  assert.equal(result.created, true);
  const body = client.calls.find((c) => c.method === "createTask").args[0];
  assert.equal(body.duration, 30);
  assert.equal(body.priority, "MEDIUM");
  assert.equal(body.workspaceId, "ws1");
  assert.deepEqual(body.autoScheduled, {
    startDate: "2026-12-04",
    deadlineType: "SOFT",
    schedule: "Work Hours",
  });
  assert.equal(body.dueDate, "2026-12-09T17:00:00.000Z");
  assert.ok(body.labels.includes("devin"));
});

test("create_task custom values pass through (ASAP, 240min, HARD)", async () => {
  const client = stubClient();
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  await TOOLS.create_task.handler(
    client,
    config,
    taskShape.parse({
      name: "Urgent",
      priority: "ASAP",
      durationMinutes: 240,
      deadlineType: "HARD",
      labels: ["backend"],
    }),
  );
  const body = client.calls.find((c) => c.method === "createTask").args[0];
  assert.equal(body.priority, "ASAP");
  assert.equal(body.duration, 240);
  assert.equal(body.autoScheduled.deadlineType, "HARD");
  assert.ok(body.labels.includes("backend") && body.labels.includes("devin"));
});

test("create_task reminder: duration REMINDER, autoScheduled null", async () => {
  const client = stubClient();
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  await TOOLS.create_task.handler(
    client,
    config,
    taskShape.parse({ name: "Nudge", type: "reminder", dueDate: "2026-12-05T09:00:00Z" }),
  );
  const body = client.calls.find((c) => c.method === "createTask").args[0];
  assert.equal(body.duration, "REMINDER");
  assert.equal(body.autoScheduled, null);
  assert.equal(body.dueDate, "2026-12-05T09:00:00Z");
});

test("create_task reminder without dueDate is rejected", async () => {
  const client = stubClient();
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  await assert.rejects(
    TOOLS.create_task.handler(client, config, { name: "Nudge", type: "reminder" }),
    /dueDate is required for type 'reminder'/,
  );
});

test("create_task reminder + durationMinutes is rejected", async () => {
  const client = stubClient();
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  await assert.rejects(
    TOOLS.create_task.handler(client, config, {
      name: "Nudge",
      type: "reminder",
      dueDate: "2026-12-05T09:00:00Z",
      durationMinutes: 15,
    }),
    /durationMinutes cannot be set for type 'reminder'/,
  );
});

test("invalid priority is rejected by the schema", () => {
  assert.throws(() => taskShape.parse({ name: "x", priority: "SOMEDAY" }));
});

test("sourceUrl is appended to the description", async () => {
  const client = stubClient();
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  await TOOLS.create_task.handler(client, config, {
    name: "Review PR",
    description: "Please review",
    sourceUrl: "https://github.com/o/r/pull/1",
  });
  const body = client.calls.find((c) => c.method === "createTask").args[0];
  assert.equal(body.description, "Please review\n\nSource: https://github.com/o/r/pull/1");
});

// --- descriptionHasSource ---

test("descriptionHasSource does not match a longer URL prefix", () => {
  assert.equal(
    descriptionHasSource("Source: https://github.com/o/r/pull/123", "https://github.com/o/r/pull/12"),
    false,
  );
});

test("descriptionHasSource matches before HTML markup and a trailing period", () => {
  const url = "https://github.com/o/r/pull/12";
  assert.equal(descriptionHasSource(`<p>Source: ${url}</p>`, url), true);
  assert.equal(descriptionHasSource(`see ${url}. Thanks`, url), true);
  assert.equal(descriptionHasSource(`Source: ${url}`, url), true);
});

test("descriptionHasSource matches the HTML-escaped form", () => {
  const url = "https://example.com/x?a=1&b=2";
  assert.equal(descriptionHasSource("Source: https://example.com/x?a=1&amp;b=2</p>", url), true);
});

test("descriptionHasSource scans all occurrences for a real boundary", () => {
  const url = "https://github.com/o/r/pull/12";
  const desc = `${url}9 then later ${url} done`;
  assert.equal(descriptionHasSource(desc, url), true);
});

// --- dedupe ---

test("dedupe: /pull/12 does NOT collide with existing /pull/123 — creates", async () => {
  const existing = {
    id: "t-other",
    name: "other PR",
    duration: 30,
    completed: false,
    description: "Source: https://github.com/o/r/pull/123",
    labels: [{ name: "devin" }],
  };
  const client = stubClient({ listTasks: async () => ({ tasks: [existing], meta: {} }) });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.create_task.handler(client, config, {
    name: "Review PR 12",
    sourceUrl: "https://github.com/o/r/pull/12",
  });
  assert.equal(result.created, true);
  assert.equal(client.calls.filter((c) => c.method === "createTask").length, 1);
});

test("dedupe: HTML-escaped sourceUrl in an existing description still dedupes", async () => {
  const url = "https://example.com/x?a=1&b=2";
  const existing = {
    id: "t-esc",
    name: "old",
    duration: 30,
    completed: false,
    description: `<p>Source: https://example.com/x?a=1&amp;b=2</p>`,
    labels: [{ name: "devin" }],
  };
  const client = stubClient({ listTasks: async () => ({ tasks: [existing], meta: {} }) });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.create_task.handler(client, config, {
    name: "Dup",
    sourceUrl: url,
  });
  assert.equal(result.created, false);
  assert.equal(client.calls.filter((c) => c.method === "createTask").length, 0);
});

test("dedupe: existing task containing sourceUrl returns created:false without POST", async () => {
  const existing = {
    id: "t-dup",
    name: "old",
    duration: 30,
    completed: false,
    description: "task\n\nSource: https://github.com/o/r/pull/1",
    labels: [{ name: "devin" }],
  };
  const client = stubClient({
    listTasks: async () => ({ tasks: [existing], meta: {} }),
  });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.create_task.handler(client, config, {
    name: "Review PR",
    sourceUrl: "https://github.com/o/r/pull/1",
  });
  assert.deepEqual(result, {
    created: false,
    reason: "duplicate",
    task: compactTask(existing),
  });
  assert.equal(client.calls.filter((c) => c.method === "createTask").length, 0);
  const listCall = client.calls.find((c) => c.method === "listTasks");
  assert.equal(listCall.args[0].label, "devin");
});

// --- workspace resolution ---

test("workspace resolution: env value wins", async () => {
  const client = stubClient();
  const config = createConfig({ envWorkspaceId: "ws-env", now: () => NOW });
  await TOOLS.list_projects.handler(client, config, {});
  assert.equal(client.calls.find((c) => c.method === "listProjects").args[0], "ws-env");
  assert.equal(client.calls.filter((c) => c.method === "listWorkspaces").length, 0);
});

test("workspace resolution: single workspace is used and cached", async () => {
  const client = stubClient({
    listWorkspaces: async () => ({
      workspaces: [{ id: "ws-only", name: "Mine" }],
      meta: {},
    }),
  });
  const config = createConfig({ now: () => NOW });
  await TOOLS.list_projects.handler(client, config, {});
  await TOOLS.list_projects.handler(client, config, {});
  const wsCalls = client.calls.filter((c) => c.method === "listWorkspaces");
  assert.equal(wsCalls.length, 1, "single workspace should be cached");
  assert.equal(client.calls.find((c) => c.method === "listProjects").args[0], "ws-only");
});

test("workspace resolution: two workspaces error naming both", async () => {
  const client = stubClient({
    listWorkspaces: async () => ({
      workspaces: [
        { id: "ws-a", name: "Alpha" },
        { id: "ws-b", name: "Beta" },
      ],
      meta: {},
    }),
  });
  const config = createConfig({ now: () => NOW });
  await assert.rejects(
    TOOLS.list_projects.handler(client, config, {}),
    /Alpha \(ws-a\).*Beta \(ws-b\)/s,
  );
});

// --- list_tasks ---

test("list_tasks filters completed unless includeCompleted, maps compact shape", async () => {
  const tasks = [
    { id: "t1", name: "open", duration: 30, completed: false, priority: "HIGH",
      status: { name: "Todo" }, project: { name: "P" }, labels: [{ name: "devin" }] },
    { id: "t2", name: "done", duration: "REMINDER", completed: true },
  ];
  const client = stubClient({ listTasks: async () => ({ tasks, meta: {} }) });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });

  const open = await TOOLS.list_tasks.handler(client, config, {});
  assert.equal(open.length, 1);
  assert.deepEqual(open[0], {
    id: "t1", name: "open", type: "task", durationMinutes: 30,
    priority: "HIGH", dueDate: null, deadlineType: null, completed: false,
    status: "Todo", project: "P", labels: ["devin"],
  });

  const all = await TOOLS.list_tasks.handler(client, config, { includeCompleted: true });
  assert.equal(all.length, 2);
  assert.equal(all[1].type, "reminder");
  const listCall = client.calls.filter((c) => c.method === "listTasks").at(-1);
  assert.equal(listCall.args[0].includeAllStatuses, true);
});

test("list_tasks follows cursors until limit", async () => {
  let cursor;
  const client = stubClient({
    listTasks: async ({ cursor: c }) => {
      if (!c) return { tasks: [{ id: "a", duration: 1, completed: false }], meta: { nextCursor: "p2" } };
      return { tasks: [{ id: "b", duration: 1, completed: false }, { id: "c2", duration: 1, completed: false }], meta: {} };
    },
  });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.list_tasks.handler(client, config, { limit: 2 });
  assert.equal(result.length, 2);
  assert.deepEqual(result.map((t) => t.id), ["a", "b"]);
});

// --- update_task ---

test("update_task sends only provided fields", async () => {
  const client = stubClient();
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.update_task.handler(client, config, {
    taskId: "t1",
    priority: "LOW",
    durationMinutes: 45,
  });
  const patch = client.calls.find((c) => c.method === "updateTask").args[1];
  assert.deepEqual(patch, { priority: "LOW", duration: 45 });
  assert.equal(result.priority, "LOW");
});

test("update_task completed:true sets the workspace resolved status", async () => {
  const client = stubClient({
    getTask: async () => ({ id: "t1", workspace: { id: "ws1" } }),
    getStatuses: async (ws) => [
      { name: "Todo", isDefaultStatus: true },
      { name: "Done", isResolvedStatus: true },
    ],
  });
  const config = createConfig({ now: () => NOW });
  await TOOLS.update_task.handler(client, config, { taskId: "t1", completed: true });
  const patch = client.calls.find((c) => c.method === "updateTask").args[1];
  assert.deepEqual(patch, { status: "Done" });
  assert.equal(client.calls.find((c) => c.method === "getStatuses").args[0], "ws1");
});

test("update_task switching to reminder without any dueDate errors", async () => {
  const client = stubClient({ getTask: async () => ({ id: "t1" }) });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  await assert.rejects(
    TOOLS.update_task.handler(client, config, { taskId: "t1", type: "reminder" }),
    /requires a dueDate/,
  );
});

test("update_task switching to reminder uses the task's existing dueDate", async () => {
  const client = stubClient({
    getTask: async () => ({ id: "t1", dueDate: "2026-12-06T09:00:00Z" }),
  });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  await TOOLS.update_task.handler(client, config, { taskId: "t1", type: "reminder" });
  const patch = client.calls.find((c) => c.method === "updateTask").args[1];
  assert.equal(patch.duration, "REMINDER");
  assert.equal(patch.dueDate, "2026-12-06T09:00:00Z");
});

test("update_task labels always keep the default label", async () => {
  const client = stubClient();
  const config = createConfig({ envWorkspaceId: "ws1", defaultLabel: "devin", now: () => NOW });
  await TOOLS.update_task.handler(client, config, {
    taskId: "t1",
    labels: ["backend", "urgent"],
  });
  const patch = client.calls.find((c) => c.method === "updateTask").args[1];
  assert.deepEqual(patch.labels, ["backend", "urgent", "devin"]);
});

test("update_task description + sourceUrl re-appends the Source line", async () => {
  const client = stubClient();
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  await TOOLS.update_task.handler(client, config, {
    taskId: "t1",
    description: "new body",
    sourceUrl: "https://github.com/o/r/pull/9",
  });
  const patch = client.calls.find((c) => c.method === "updateTask").args[1];
  assert.equal(patch.description, "new body\n\nSource: https://github.com/o/r/pull/9");
});

test("update_task sourceUrl without description is a validation error", async () => {
  const client = stubClient();
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  await assert.rejects(
    TOOLS.update_task.handler(client, config, {
      taskId: "t1",
      sourceUrl: "https://github.com/o/r/pull/9",
    }),
    /sourceUrl requires description/,
  );
  assert.equal(client.calls.filter((c) => c.method === "updateTask").length, 0);
});

test("update_task autoSchedule:false sends autoScheduled null", async () => {
  const client = stubClient();
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  await TOOLS.update_task.handler(client, config, { taskId: "t1", autoSchedule: false });
  const patch = client.calls.find((c) => c.method === "updateTask").args[1];
  assert.deepEqual(patch, { autoScheduled: null });
});

// --- add_comment ---

test("add_comment posts taskId + content to /comments", async () => {
  const client = stubClient();
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.add_comment.handler(client, config, {
    taskId: "t1",
    content: "hello **world**",
  });
  const body = client.calls.find((c) => c.method === "createComment").args[0];
  assert.deepEqual(body, { taskId: "t1", content: "hello **world**" });
  assert.equal(result.id, "c1");
});
