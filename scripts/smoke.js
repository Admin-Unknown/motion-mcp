// LIVE smoke test against the real Motion API, exercising the real tool
// handlers (not raw client calls) so the mappings are covered end-to-end.
// Requires MOTION_API_KEY; MOTION_WORKSPACE_ID is optional (single-workspace
// keys resolve automatically). Every task created is deleted again at the
// end — only resources created by this script are touched.
// Run: npm run smoke

import { createMotionClient } from "../src/motion-client.js";
import { createConfig, TOOLS } from "../src/tools.js";

const PREFIX = "[motion-mcp smoke]";
const apiKey = process.env.MOTION_API_KEY;
if (!apiKey) {
  console.error("MOTION_API_KEY is not set — cannot run live smoke test.");
  process.exit(1);
}

const client = createMotionClient({ apiKey });
const config = createConfig({
  envWorkspaceId: process.env.MOTION_WORKSPACE_ID || null,
});
const sourceUrl = `https://example.com/motion-mcp-smoke/${Date.now()}`;

const now = new Date();
const tomorrow0900 = new Date(
  Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 9, 0, 0),
).toISOString();

const results = [];
const createdIds = [];
const step = (name, status, detail) => {
  results.push({ name, status });
  console.log(`${status.padEnd(4)}  ${name}${detail ? ` — ${detail}` : ""}`);
};
const pass = (name, detail) => step(name, "PASS", detail);
const fail = (name, detail) => step(name, "FAIL", detail);
const skip = (name, detail) => step(name, "SKIP", detail);
const info = (name, detail) => step(name, "INFO", detail);

async function run(name, fn) {
  try {
    return await fn();
  } catch (err) {
    fail(name, err instanceof Error ? err.message : String(err));
    return undefined;
  }
}

// a. create_task: 15-min HIGH task with the sourceUrl
const taskA = await run("create 15min HIGH task", async () => {
  const r = await TOOLS.create_task.handler(client, config, {
    name: `${PREFIX} 15min HIGH task`,
    durationMinutes: 15,
    priority: "HIGH",
    sourceUrl,
  });
  if (!r?.created || !r.task?.id) throw new Error(`unexpected result: ${JSON.stringify(r)}`);
  createdIds.push(r.task.id);
  pass("create 15min HIGH task", `task=${JSON.stringify(r.task)}`);
  return r.task;
});

// b. dedupe: same sourceUrl must not create a second task
await run("dedupe same sourceUrl", async () => {
  const r = await TOOLS.create_task.handler(client, config, {
    name: `${PREFIX} duplicate`,
    sourceUrl,
  });
  if (r?.created === false) {
    pass("dedupe same sourceUrl", `matched existing ${r.task?.id}`);
  } else {
    if (r?.task?.id) createdIds.push(r.task.id);
    fail("dedupe same sourceUrl", `expected created:false, got ${JSON.stringify(r)}`);
  }
});

// c. reminder due tomorrow 09:00 UTC
const reminder = await run("create reminder (autoSchedule off)", async () => {
  const r = await TOOLS.create_task.handler(client, config, {
    name: `${PREFIX} reminder tomorrow 09:00Z`,
    type: "reminder",
    dueDate: tomorrow0900,
  });
  if (!r?.created || !r.task?.id) throw new Error(`unexpected result: ${JSON.stringify(r)}`);
  createdIds.push(r.task.id);
  pass("create reminder (autoSchedule off)", `id=${r.task.id}`);
  return r.task;
});

// d. probe: reminder with autoSchedule ON — informational only
{
  const name = "probe reminder + autoSchedule:true";
  try {
    const r = await TOOLS.create_task.handler(client, config, {
      name: `${PREFIX} reminder autoScheduled probe`,
      type: "reminder",
      dueDate: tomorrow0900,
      autoSchedule: true,
    });
    if (r?.task?.id) createdIds.push(r.task.id);
    info(name, `Motion accepted: ${JSON.stringify(r)}`);
  } catch (err) {
    info(name, `Motion rejected: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// e. update (a): duration 60, priority ASAP
if (!taskA) {
  skip("update task duration/priority", "task (a) was not created");
} else {
  await run("update task duration/priority", async () => {
    const t = await TOOLS.update_task.handler(client, config, {
      taskId: taskA.id,
      durationMinutes: 60,
      priority: "ASAP",
    });
    if (t?.durationMinutes === 60 && t?.priority === "ASAP") {
      pass("update task duration/priority", `duration=${t.durationMinutes} priority=${t.priority}`);
    } else {
      fail("update task duration/priority", `got ${JSON.stringify(t)}`);
    }
  });
}

// f. add_comment on (a)
if (!taskA) {
  skip("add comment", "task (a) was not created");
} else {
  await run("add comment", async () => {
    const c = await TOOLS.add_comment.handler(client, config, {
      taskId: taskA.id,
      content: `${PREFIX} comment`,
    });
    pass("add comment", `id=${c?.id ?? "?"}`);
  });
}

// g. complete (a) via update_task, verify with a raw getTask
if (!taskA) {
  skip("mark task complete", "task (a) was not created");
} else {
  await run("mark task complete", async () => {
    await TOOLS.update_task.handler(client, config, { taskId: taskA.id, completed: true });
    const after = await client.getTask(taskA.id);
    if (after?.completed === true) {
      pass("mark task complete", `status=${after?.status?.name ?? "?"}`);
    } else {
      fail("mark task complete", `completed=${after?.completed}`);
    }
  });
}

// h. list_tasks should find (a)
if (!taskA) {
  skip("list_tasks finds created task", "task (a) was not created");
} else {
  await run("list_tasks finds created task", async () => {
    const items = await TOOLS.list_tasks.handler(client, config, {
      includeCompleted: true,
      name: PREFIX,
    });
    if (items.some((t) => t.id === taskA.id)) {
      pass("list_tasks finds created task", `${items.length} item(s) matched '${PREFIX}'`);
    } else {
      fail("list_tasks finds created task", `task ${taskA.id} not in ${JSON.stringify(items)}`);
    }
  });
}

// i. cleanup: delete every task this script created
for (const id of createdIds.filter(Boolean)) {
  try {
    await client.deleteTask(id);
    pass(`cleanup delete ${id}`);
  } catch (err) {
    fail(`cleanup delete ${id}`, err instanceof Error ? err.message : String(err));
  }
}

const failed = results.filter((r) => r.status === "FAIL").length;
const passed = results.filter((r) => r.status === "PASS").length;
const skipped = results.filter((r) => r.status === "SKIP").length;
console.log(
  `\n${passed} passed, ${failed} failed, ${skipped} skipped (${results.length} steps).`,
);
process.exit(failed ? 1 : 0);
