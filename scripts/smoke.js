// LIVE smoke test against the real Motion API, exercising the real tool
// handlers (not raw client calls) so the mappings are covered end-to-end.
// Requires MOTION_API_KEY; MOTION_WORKSPACE_ID is optional (single-workspace
// keys resolve automatically).
//
//   npm run smoke                          — full run, assumes the default label exists
//   node scripts/smoke.js --phase=label-missing   — run while the label is absent
//   node scripts/smoke.js --phase=reconcile       — run after creating the label
//
// label-missing leaves its tasks and the setup task in place; reconcile
// cleans up everything marked [motion-mcp smoke] plus the setup task(s).

import { createMotionClient } from "../src/motion-client.js";
import {
  createConfig,
  findOpenSetupTasks,
  scanSetupState,
  setupTaskName,
  TOOLS,
} from "../src/tools.js";

const PREFIX = "[motion-mcp smoke]";
const apiKey = process.env.MOTION_API_KEY;
if (!apiKey) {
  console.error("MOTION_API_KEY is not set — cannot run live smoke test.");
  process.exit(1);
}

const phaseArg = process.argv.find((a) => a.startsWith("--phase="));
const phase = phaseArg ? phaseArg.split("=")[1] : "full";
if (!["full", "label-missing", "reconcile"].includes(phase)) {
  console.error(`Unknown --phase '${phase}' (expected full | label-missing | reconcile)`);
  process.exit(1);
}

const client = createMotionClient({ apiKey });
const config = createConfig({
  envWorkspaceId: process.env.MOTION_WORKSPACE_ID || null,
  defaultLabel: process.env.MOTION_DEFAULT_LABEL || "devin",
});
const SETUP_NAME = setupTaskName(config.defaultLabel);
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

// ---------------------------------------------------------------------------
// phase=full — original flow, assumes the default label exists
// ---------------------------------------------------------------------------
async function phaseFull() {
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
  await run("create reminder (autoSchedule off)", async () => {
    const r = await TOOLS.create_task.handler(client, config, {
      name: `${PREFIX} reminder tomorrow 09:00Z`,
      type: "reminder",
      dueDate: tomorrow0900,
    });
    if (!r?.created || !r.task?.id) throw new Error(`unexpected result: ${JSON.stringify(r)}`);
    createdIds.push(r.task.id);
    pass("create reminder (autoSchedule off)", `id=${r.task.id}`);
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
}

// ---------------------------------------------------------------------------
// phase=label-missing — run while the default label does NOT exist.
// Leaves its tasks + the setup task behind for --phase=reconcile.
// ---------------------------------------------------------------------------
async function phaseLabelMissing() {
  let setupTaskId;

  // a. create_task drops the missing default label and opens a setup task
  const taskA = await run("create task with missing default label", async () => {
    const r = await TOOLS.create_task.handler(client, config, {
      name: `${PREFIX} label-missing task`,
      durationMinutes: 15,
      priority: "HIGH",
      sourceUrl,
    });
    if (r?.created && r.labelPending === config.defaultLabel && r.setupTaskId) {
      setupTaskId = r.setupTaskId;
      createdIds.push(r.task.id);
      pass("create task with missing default label", `task=${r.task.id} setupTaskId=${setupTaskId}`);
    } else {
      if (r?.task?.id) createdIds.push(r.task.id);
      fail("create task with missing default label", `got ${JSON.stringify(r)}`);
    }
    return r?.task;
  });

  // b. dedupe via setup-task comments (label query returns nothing)
  await run("dedupe via setup comments", async () => {
    const r = await TOOLS.create_task.handler(client, config, {
      name: `${PREFIX} duplicate`,
      sourceUrl,
    });
    if (r?.created === false) {
      pass("dedupe via setup comments", `matched ${r.task?.id}`);
    } else {
      if (r?.task?.id) createdIds.push(r.task.id);
      fail("dedupe via setup comments", `expected created:false, got ${JSON.stringify(r)}`);
    }
  });

  // c. setup task exists with the right name/priority
  if (!setupTaskId) {
    skip("setup task exists (ASAP, correct name)", "no setupTaskId from step (a)");
  } else {
    await run("setup task exists (ASAP, correct name)", async () => {
      const st = await client.getTask(setupTaskId);
      if (st?.priority === "ASAP" && st?.name === SETUP_NAME) {
        pass("setup task exists (ASAP, correct name)", `id=${setupTaskId}`);
      } else {
        fail("setup task exists (ASAP, correct name)", `got ${JSON.stringify(st)}`);
      }
    });
  }

  // d. a second unknown label is dropped too (and also lands in labelPending)
  await run("extra unknown label dropped", async () => {
    const r = await TOOLS.create_task.handler(client, config, {
      name: `${PREFIX} extra-label task`,
      labels: ["motion-mcp-nonexistent-label"],
      sourceUrl: `${sourceUrl}-extra`,
    });
    if (r?.created && r.droppedLabels?.includes("motion-mcp-nonexistent-label")) {
      createdIds.push(r.task.id);
      pass("extra unknown label dropped", `dropped=${JSON.stringify(r.droppedLabels)} task=${r.task.id}`);
    } else {
      if (r?.task?.id) createdIds.push(r.task.id);
      fail("extra unknown label dropped", `got ${JSON.stringify(r)}`);
    }
  });

  console.log(
    `\nLeft in place for --phase=reconcile: tasks ${createdIds.join(", ") || "(none)"}` +
      `${setupTaskId ? `, setup task ${setupTaskId}` : ""}.\n` +
      `Next step: create the "${config.defaultLabel}" label in the Motion workspace ` +
      `settings, then run: node scripts/smoke.js --phase=reconcile`,
  );
}

// ---------------------------------------------------------------------------
// phase=reconcile — run after the default label has been created in Motion.
// Reconciles pending tasks left by label-missing, then cleans everything up.
// ---------------------------------------------------------------------------
async function phaseReconcile() {
  const workspaceId = process.env.MOTION_WORKSPACE_ID || null;
  // Resolve the workspace through the same path the tools use.
  const probe = await run("resolve workspace", async () => {
    const ws = await client.listWorkspaces();
    const list = ws?.workspaces ?? [];
    if (workspaceId) return workspaceId;
    if (list.length === 1) return list[0].id;
    throw new Error(`expected one workspace or MOTION_WORKSPACE_ID, got ${list.length}`);
  });
  if (!probe) return;
  const wsId = probe;

  const setupTasks = await findOpenSetupTasks(client, config, wsId);
  const { pending } = await scanSetupState(client, setupTasks);
  info(
    "open setup state",
    `${setupTasks.length} setup task(s), pending: ${pending.map((p) => p.taskId).join(", ") || "(none)"}`,
  );
  const pendingIds = pending.map((p) => p.taskId);

  // a. a normal create should now reconcile the pending tasks
  const reconcileTask = await run("create triggers reconcile", async () => {
    const r = await TOOLS.create_task.handler(client, config, {
      name: `${PREFIX} reconcile-run task`,
      durationMinutes: 15,
      priority: "HIGH",
      sourceUrl,
    });
    if (!r?.created || !r.task?.id) throw new Error(`unexpected result: ${JSON.stringify(r)}`);
    createdIds.push(r.task.id);
    const missed = pendingIds.filter((id) => !(r.reconciled ?? []).includes(id));
    if (pendingIds.length <= 5 && missed.length === 0) {
      pass("create triggers reconcile", `reconciled=${JSON.stringify(r.reconciled ?? [])}`);
    } else if (pendingIds.length === 0) {
      pass("create triggers reconcile", "no pending tasks to reconcile");
    } else {
      fail("create triggers reconcile", `not reconciled: ${missed.join(", ")} — got ${JSON.stringify(r)}`);
    }
    return r;
  });
  const reconciledIds = reconcileTask?.reconciled ?? [];

  // b. each reconciled task now carries the default label
  for (const id of reconciledIds) {
    await run(`reconciled task ${id} has label`, async () => {
      const t = await client.getTask(id);
      const names = (t?.labels ?? []).map((l) => l.name);
      if (names.includes(config.defaultLabel)) {
        pass(`reconciled task ${id} has label`, names.join(","));
      } else {
        fail(`reconciled task ${id} has label`, `labels=${names.join(",")}`);
      }
    });
  }

  // c. setup tasks are completed
  for (const st of setupTasks) {
    await run(`setup task ${st.id} completed`, async () => {
      const t = await client.getTask(st.id);
      if (t?.completed === true) {
        pass(`setup task ${st.id} completed`);
      } else {
        fail(`setup task ${st.id} completed`, `completed=${t?.completed}`);
      }
    });
  }

  // d. cleanup: delete the reconcile-run task, previously pending tasks whose
  //    names start with the smoke prefix, and the setup task(s).
  const toDelete = [...createdIds];
  for (const id of pendingIds) {
    try {
      const t = await client.getTask(id);
      if (t?.name?.startsWith(PREFIX)) toDelete.push(id);
    } catch {
      // already gone — fine
    }
  }
  toDelete.push(...setupTasks.map((s) => s.id));
  for (const id of [...new Set(toDelete)].filter(Boolean)) {
    try {
      await client.deleteTask(id);
      pass(`cleanup delete ${id}`);
    } catch (err) {
      fail(`cleanup delete ${id}`, err instanceof Error ? err.message : String(err));
    }
  }
}

if (phase === "full") await phaseFull();
else if (phase === "label-missing") await phaseLabelMissing();
else await phaseReconcile();

// shared cleanup for phase=full (other phases handle their own cleanup)
if (phase === "full") {
  for (const id of createdIds.filter(Boolean)) {
    try {
      await client.deleteTask(id);
      pass(`cleanup delete ${id}`);
    } catch (err) {
      fail(`cleanup delete ${id}`, err instanceof Error ? err.message : String(err));
    }
  }
}

const failed = results.filter((r) => r.status === "FAIL").length;
const passed = results.filter((r) => r.status === "PASS").length;
const skipped = results.filter((r) => r.status === "SKIP").length;
console.log(
  `\n${passed} passed, ${failed} failed, ${skipped} skipped (${results.length} steps).`,
);
process.exit(failed ? 1 : 0);
