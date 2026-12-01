import { test } from "node:test";
import assert from "node:assert/strict";
import { createMotionClient } from "../src/motion-client.js";

function makeClient({ responses, sleeps = [] }) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (!r) throw new Error("mock fetch ran out of responses");
    return new Response(r.body ?? JSON.stringify(r.json ?? {}), {
      status: r.status,
      headers: r.headers,
    });
  };
  const client = createMotionClient({
    apiKey: "test-key",
    fetch,
    baseUrl: "https://api.example.test/v1",
    minIntervalMs: 5000,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => 1_000_000,
  });
  return { client, calls, sleeps };
}

test("429 then 200 is retried and succeeds", async () => {
  const { client, calls } = makeClient({
    responses: [
      { status: 429, body: "rate limited" },
      { status: 200, json: { ok: true } },
    ],
  });
  const result = await client.listWorkspaces();
  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 2);
});

test("Retry-After header is honoured on 429", async () => {
  const sleeps = [];
  const { client } = makeClient({
    responses: [
      { status: 429, body: "rate limited", headers: { "Retry-After": "2" } },
      { status: 200, json: { ok: true } },
    ],
    sleeps,
  });
  await client.listWorkspaces();
  assert.ok(sleeps.includes(2000), `expected sleep(2000), got ${JSON.stringify(sleeps)}`);
});

test("consecutive requests are separated by >= minIntervalMs", async () => {
  const sleeps = [];
  const { client } = makeClient({
    responses: [
      { status: 200, json: { a: 1 } },
      { status: 200, json: { b: 2 } },
      { status: 200, json: { c: 3 } },
    ],
    sleeps,
  });
  await client.listWorkspaces();
  await client.listProjects("ws1");
  await client.getStatuses("ws1");
  // fixed now(): every request after the first needs a full minIntervalMs gap
  assert.equal(sleeps.length, 2);
  assert.ok(sleeps.every((ms) => ms >= 5000), `gaps: ${JSON.stringify(sleeps)}`);
});

test("non-2xx error message includes status and Motion error message", async () => {
  const { client } = makeClient({
    responses: [{ status: 400, json: { message: "workspaceId is required" } }],
  });
  await assert.rejects(client.listWorkspaces(), /Motion API error 400: workspaceId is required/);
});

test("thrown errors carry .status and .motionMessage", async () => {
  const { client } = makeClient({
    responses: [{ status: 404, json: { message: "Unknown workspace label: devin" } }],
  });
  const err = await client.listWorkspaces().then(
    () => null,
    (e) => e,
  );
  assert.equal(err.status, 404);
  assert.equal(err.motionMessage, "Unknown workspace label: devin");
  assert.match(err.message, /404.*Unknown workspace label: devin/);
});

test("listComments sends taskId and cursor query params", async () => {
  const { client, calls } = makeClient({
    responses: [{ status: 200, json: { comments: [], meta: {} } }],
  });
  await client.listComments("t1", "cursor-9");
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/v1/comments");
  assert.equal(url.searchParams.get("taskId"), "t1");
  assert.equal(url.searchParams.get("cursor"), "cursor-9");
});

test("429s beyond the retry limit throw an error including status", async () => {
  const { client } = makeClient({
    responses: Array.from({ length: 5 }, () => ({ status: 429, body: "rate limited" })),
  });
  await assert.rejects(client.listWorkspaces(), /429/);
});

test("requests carry the X-API-Key header and JSON body", async () => {
  const { client, calls } = makeClient({
    responses: [{ status: 200, json: { id: "t1" } }],
  });
  await client.createTask({ name: "x", workspaceId: "ws1" });
  const { url, init } = calls[0];
  assert.equal(url, "https://api.example.test/v1/tasks");
  assert.equal(init.method, "POST");
  assert.equal(init.headers["X-API-Key"], "test-key");
  assert.deepEqual(JSON.parse(init.body), { name: "x", workspaceId: "ws1" });
});
