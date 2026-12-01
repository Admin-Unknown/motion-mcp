import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const EXPECTED_TOOLS = [
  "add_comment",
  "create_task",
  "list_projects",
  "list_tasks",
  "list_workspaces",
  "update_task",
];

let client;
let transport;

before(async () => {
  const env = { ...process.env };
  delete env.MOTION_API_KEY; // server must start without it
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join("src", "index.js")],
    cwd: ROOT,
    env,
  });
  client = new Client({ name: "motion-mcp-test", version: "0.0.0" }, { capabilities: {} });
  await client.connect(transport);
});

after(async () => {
  await client?.close();
  await transport?.close();
});

test("server lists exactly the six Motion tools", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    EXPECTED_TOOLS,
  );
});

test("tool call without MOTION_API_KEY returns an isError result mentioning it", async () => {
  const result = await client.callTool({ name: "list_workspaces", arguments: {} });
  assert.equal(result.isError, true);
  const text = result.content.map((c) => c.text).join(" ");
  assert.match(text, /MOTION_API_KEY/);
});
