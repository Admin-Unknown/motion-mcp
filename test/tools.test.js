import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  TOOLS,
  createConfig,
  compactTask,
  descriptionHasSource,
  setupTaskName,
} from "../src/tools.js";

const SETUP_NAME = setupTaskName("devin");

function motionError(status, motionMessage) {
  const e = new Error(`Motion API error ${status}: ${motionMessage}`);
  e.status = status;
  e.motionMessage = motionMessage;
  return e;
}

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
      listComments: async () => ({ comments: [], meta: {} }),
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
  const listCall = client.calls.find((c) => c.method === "listTasks" && c.args[0].label);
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

// --- missing-label fallback, setup task, reconcile ---

function seqIdClient(overrides = {}) {
  let n = 0;
  return stubClient({
    createTask: async (body) => ({ id: `t-${++n}`, ...body, completed: false }),
    ...overrides,
  });
}

const setupTask = { id: "setup-1", name: SETUP_NAME, completed: false };
const setupListTasks = (extra = {}) =>
  stubClient({
    listTasks: async ({ name }) =>
      name === SETUP_NAME ? { tasks: [setupTask], meta: {} } : { tasks: [], meta: {} },
    ...extra,
  });

test("create_task: missing default label drops it, creates setup task + pending comment", async () => {
  const client = seqIdClient({
    createTask: async (body) => {
      if ((body.labels ?? []).includes("devin")) {
        throw motionError(404, "Unknown workspace label: devin");
      }
      return { id: `t-${body.name === SETUP_NAME ? "setup" : "new"}`, ...body, completed: false };
    },
  });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.create_task.handler(client, config, {
    name: "Todo",
    sourceUrl: "https://example.com/x",
  });

  // first POST carried devin and was retried with the labels key omitted
  const postCalls = client.calls.filter((c) => c.method === "createTask");
  assert.deepEqual(postCalls[0].args[0].labels, ["devin"]);
  assert.ok(!("labels" in postCalls[1].args[0]), "empty labels must be omitted, not []");
  // second createTask call is the setup task: ASAP, 15min, no labels, autoScheduled
  const setupBody = postCalls.find((c) => c.args[0].name === SETUP_NAME).args[0];
  assert.equal(setupBody.priority, "ASAP");
  assert.equal(setupBody.duration, 15);
  assert.equal(setupBody.labels, undefined);
  assert.equal(setupBody.autoScheduled.schedule, "Work Hours");
  assert.equal(setupBody.dueDate, "2026-12-07T17:00:00.000Z"); // 1 working day out
  // pending comment on the setup task holds the new task id + sourceUrl
  const comment = client.calls.find((c) => c.method === "createComment").args[0];
  assert.equal(comment.taskId, "t-setup");
  assert.match(comment.content, /`motion-mcp-pending:t-new` `https:\/\/example\.com\/x/);
  assert.equal(result.created, true);
  assert.equal(result.labelPending, "devin");
  assert.equal(result.setupTaskId, "t-setup");
});

test("create_task: existing open setup task is reused (no new setup task)", async () => {
  const client = setupListTasks({
    createTask: async (body) => {
      if ((body.labels ?? []).includes("devin")) {
        throw motionError(404, "Unknown workspace label: devin");
      }
      return { id: "t-new", ...body, completed: false };
    },
    listComments: async () => ({ comments: [], meta: {} }),
  });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.create_task.handler(client, config, {
    name: "Todo",
    sourceUrl: "https://example.com/x",
  });
  const postCalls = client.calls.filter((c) => c.method === "createTask");
  assert.equal(postCalls.length, 2); // attempted once, retried once — no setup create
  assert.ok(postCalls.every((c) => c.args[0].name !== SETUP_NAME));
  const comments = client.calls.filter((c) => c.method === "createComment");
  assert.equal(comments.length, 1);
  assert.equal(comments[0].args[0].taskId, "setup-1");
  assert.equal(result.setupTaskId, "setup-1");
  assert.equal(result.labelPending, "devin");
});

test("create_task: dedupe via setup-task comments (incl. &amp; form), no POST /tasks", async () => {
  const url = "https://example.com/x?a=1&b=2";
  const client = setupListTasks({
    listComments: async () => ({
      comments: [
        { id: "c1", taskId: "setup-1", content: `<p>motion-mcp-pending:t-prev ${url.replaceAll("&", "&amp;")}</p>` },
      ],
      meta: {},
    }),
    getTask: async (id) => ({ id, duration: 30, completed: false }),
  });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.create_task.handler(client, config, {
    name: "Dup",
    sourceUrl: url,
  });
  assert.equal(result.created, false);
  assert.equal(result.reason, "duplicate");
  assert.equal(result.task.id, "t-prev");
  assert.equal(client.calls.filter((c) => c.method === "createTask").length, 0);
});

test("create_task: only a non-default unknown label is dropped — no setup task", async () => {
  const client = seqIdClient({
    createTask: async (body) => {
      if ((body.labels ?? []).includes("urgent")) {
        throw motionError(404, "Unknown workspace label: urgent");
      }
      return { id: "t-new", ...body, completed: false };
    },
  });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.create_task.handler(client, config, {
    name: "Todo",
    labels: ["urgent"],
  });
  assert.deepEqual(result.droppedLabels, ["urgent"]);
  assert.equal(result.labelPending, undefined);
  assert.ok(
    client.calls.filter((c) => c.method === "createTask")
      .every((c) => c.args[0].name !== SETUP_NAME),
  );
});

test("create_task: 'urgent' then 'devin' rejected sequentially — both dropped, setup runs", async () => {
  const missing = new Set(["urgent", "devin"]);
  const client = seqIdClient({
    createTask: async (body) => {
      const bad = (body.labels ?? []).find((l) => missing.has(l));
      if (bad) throw motionError(404, `Unknown workspace label: ${bad}`);
      return { id: `t-${body.name === SETUP_NAME ? "setup" : "new"}`, ...body, completed: false };
    },
  });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.create_task.handler(client, config, {
    name: "Todo",
    labels: ["urgent"],
  });
  const postCalls = client.calls.filter((c) => c.method === "createTask");
  assert.deepEqual(postCalls[0].args[0].labels, ["urgent", "devin"]);
  assert.deepEqual(postCalls[1].args[0].labels, ["devin"]);
  assert.ok(!("labels" in postCalls[2].args[0]), "empty labels must be omitted, not []");
  assert.deepEqual(result.droppedLabels, ["urgent"]);
  assert.equal(result.labelPending, "devin");
  assert.equal(result.setupTaskId, "t-setup");
});

test("create_task: reconcile patches pending tasks and completes the setup task", async () => {
  const client = setupListTasks({
    createTask: async (body) => ({ id: "t-new", ...body, completed: false }),
    listComments: async () => ({
      comments: [
        { content: "motion-mcp-pending:taskA https://a" },
        { content: "motion-mcp-pending:taskB https://b" },
        { content: "motion-mcp-done:taskA" },
      ],
      meta: {},
    }),
    getTask: async (id) => ({ id, duration: 30, completed: false, labels: [{ name: "backend" }] }),
    updateTask: async (id, body) => ({ id, ...body, completed: false }),
    getStatuses: async () => [
      { name: "Todo", isDefaultStatus: true },
      { name: "Done", isResolvedStatus: true },
    ],
  });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.create_task.handler(client, config, { name: "Trigger" });

  assert.deepEqual(result.reconciled, ["taskB"]);
  // only B patched; its existing 'backend' label preserved alongside 'devin'
  const patch = client.calls.find((c) => c.method === "updateTask" && c.args[0] === "taskB").args[1];
  assert.deepEqual(patch.labels, ["backend", "devin"]);
  // done comment posted on the setup task
  const doneComment = client.calls.find((c) => c.method === "createComment").args[0];
  assert.equal(doneComment.taskId, "setup-1");
  assert.match(doneComment.content, /motion-mcp-done:taskB/);
  // setup task completed via the resolved status
  const setupPatch = client.calls.find((c) => c.method === "updateTask" && c.args[0] === "setup-1");
  assert.deepEqual(setupPatch.args[1], { status: "Done" });
});

test("create_task: reconcile capped at 5, remaining reported, setup not completed", async () => {
  const pending = Array.from({ length: 7 }, (_, i) => ({ content: `motion-mcp-pending:p${i} -` }));
  const client = setupListTasks({
    createTask: async (body) => ({ id: "t-new", ...body, completed: false }),
    listComments: async () => ({ comments: pending, meta: {} }),
    getTask: async (id) => ({ id, duration: 30, completed: false, labels: [] }),
    updateTask: async (id, body) => ({ id, ...body, completed: false }),
    getStatuses: async () => [{ name: "Done", isResolvedStatus: true }],
  });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.create_task.handler(client, config, { name: "Trigger" });

  const patched = client.calls.filter((c) => c.method === "updateTask" && c.args[0] !== "setup-1");
  assert.equal(patched.length, 5);
  assert.deepEqual(result.reconciled, ["p0", "p1", "p2", "p3", "p4"]);
  assert.equal(result.reconcileRemaining, 2);
  assert.equal(
    client.calls.filter((c) => c.method === "updateTask" && c.args[0] === "setup-1").length,
    0,
    "setup task must not be completed while entries remain",
  );
});

test("create_task: 404 on a pending task counts as done; setup still completed", async () => {
  const client = setupListTasks({
    createTask: async (body) => ({ id: "t-new", ...body, completed: false }),
    listComments: async () => ({
      comments: [{ content: "motion-mcp-pending:gone -" }],
      meta: {},
    }),
    getTask: async () => {
      throw motionError(404, "Task not found");
    },
    updateTask: async (id, body) => ({ id, ...body, completed: false }),
    getStatuses: async () => [{ name: "Done", isResolvedStatus: true }],
  });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.create_task.handler(client, config, { name: "Trigger" });

  const doneComment = client.calls.find((c) => c.method === "createComment").args[0];
  assert.match(doneComment.content, /motion-mcp-done:gone/);
  const setupPatch = client.calls.find((c) => c.method === "updateTask" && c.args[0] === "setup-1");
  assert.deepEqual(setupPatch.args[1], { status: "Done" });
});

test("create_task: non-404 error during reconcile is reported, create still succeeds", async () => {
  const client = setupListTasks({
    createTask: async (body) => ({ id: "t-new", ...body, completed: false }),
    listComments: async () => ({
      comments: [{ content: "motion-mcp-pending:bad -" }],
      meta: {},
    }),
    getTask: async () => {
      throw motionError(500, "Internal error");
    },
    updateTask: async (id, body) => ({ id, ...body, completed: false }),
    getStatuses: async () => [{ name: "Done", isResolvedStatus: true }],
  });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.create_task.handler(client, config, { name: "Trigger" });

  assert.equal(result.created, true);
  assert.equal(result.reconcileErrors.length, 1);
  assert.equal(result.reconcileErrors[0].taskId, "bad");
  assert.equal(
    client.calls.filter((c) => c.method === "updateTask" && c.args[0] === "setup-1").length,
    0,
    "setup task must not be completed on reconcile error",
  );
});

test("create_task: a non-label 404 from POST /tasks still throws", async () => {
  const client = stubClient({
    createTask: async () => {
      throw motionError(404, "Workspace not found");
    },
  });
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  await assert.rejects(
    TOOLS.create_task.handler(client, config, { name: "Todo" }),
    /Workspace not found/,
  );
});

test("update_task: unknown label is dropped and reported; normal shape unchanged", async () => {
  const client = stubClient({
    updateTask: async (id, body) => {
      if ((body.labels ?? []).includes("urgent")) {
        throw motionError(404, "Unknown workspace label: urgent");
      }
      return { id, ...body, completed: false };
    },
  });
  const config = createConfig({ envWorkspaceId: "ws1", defaultLabel: "devin", now: () => NOW });
  const result = await TOOLS.update_task.handler(client, config, {
    taskId: "t1",
    labels: ["urgent", "backend"],
  });
  // labels = union(args, devin); 'urgent' dropped on retry
  const firstPatch = client.calls.find((c) => c.method === "updateTask").args[1];
  assert.deepEqual(firstPatch.labels, ["urgent", "backend", "devin"]);
  assert.deepEqual(result.droppedLabels, ["urgent"]);
  assert.equal(result.task.id, "t1");
  const lastPatch = client.calls.filter((c) => c.method === "updateTask").at(-1).args[1];
  assert.deepEqual(lastPatch.labels, ["backend", "devin"]);
});

test("update_task: labels-only patch with all labels rejected sends no empty PATCH", async () => {
  const client = stubClient({
    updateTask: async (id, body) => {
      if ((body.labels ?? []).includes("urgent")) {
        throw motionError(404, "Unknown workspace label: urgent");
      }
      if ((body.labels ?? []).includes("devin")) {
        throw motionError(404, "Unknown workspace label: devin");
      }
      return { id, ...body, completed: false };
    },
    getTask: async (id) => ({ id, name: "existing", duration: 30, completed: false, labels: [] }),
  });
  const config = createConfig({ envWorkspaceId: "ws1", defaultLabel: "devin", now: () => NOW });
  const result = await TOOLS.update_task.handler(client, config, {
    taskId: "t1",
    labels: ["urgent"],
  });
  // exactly one PATCH attempted (all labels dropped); then a getTask, not an empty PATCH
  const patchCalls = client.calls.filter((c) => c.method === "updateTask");
  assert.equal(patchCalls.length, 2); // [urgent,devin] then [devin] — never {}
  assert.ok(patchCalls.every((c) => "labels" in c.args[1] && c.args[1].labels.length > 0));
  assert.equal(client.calls.filter((c) => c.method === "getTask").length, 1);
  assert.deepEqual(result.droppedLabels, ["urgent", "devin"]);
  assert.equal(result.task.id, "t1");
  assert.equal(result.task.name, "existing");
});

test("update_task: without dropped labels keeps returning the compact task", async () => {
  const client = stubClient();
  const config = createConfig({ envWorkspaceId: "ws1", now: () => NOW });
  const result = await TOOLS.update_task.handler(client, config, {
    taskId: "t1",
    priority: "LOW",
  });
  assert.deepEqual(Object.keys(result).sort(), [
    "completed", "deadlineType", "dueDate", "durationMinutes", "id",
    "labels", "name", "priority", "project", "status", "type",
  ]);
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
