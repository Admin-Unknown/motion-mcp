const DEFAULT_BASE_URL = "https://api.usemotion.com/v1";
const DEFAULT_MIN_INTERVAL_MS = 5000; // 12 requests/minute on individual plans
const MAX_429_RETRIES = 3;
const BACKOFF_BASE_MS = 5000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Thin Motion REST client.
 *
 * All requests are serialised through a promise chain so that consecutive
 * requests start at least `minIntervalMs` apart (12 req/min on individual
 * plans). On HTTP 429 the request is retried up to 3 times, honouring the
 * `Retry-After` header (seconds) when present, otherwise using exponential
 * backoff starting at 5s. Any other non-2xx response throws an Error that
 * includes the status and Motion's error message when one is returned.
 *
 * `sleep` and `now` are injectable so tests never actually wait.
 */
export function createMotionClient({
  apiKey,
  fetch = globalThis.fetch,
  baseUrl = DEFAULT_BASE_URL,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
  sleep = defaultSleep,
  now = () => Date.now(),
}) {
  if (!apiKey) throw new Error("apiKey is required");
  if (typeof fetch !== "function") throw new Error("fetch is required");

  let chain = Promise.resolve();
  let lastRequestAt = null;

  async function throttle() {
    if (lastRequestAt !== null) {
      const gap = minIntervalMs - (now() - lastRequestAt);
      if (gap > 0) await sleep(gap);
    }
    lastRequestAt = now();
  }

  function parseRetryAfterMs(response) {
    const raw = response.headers?.get?.("Retry-After");
    if (raw == null) return null;
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(raw);
    if (!Number.isNaN(date)) return Math.max(0, date - now());
    return null;
  }

  async function toError(response) {
    let detail = "";
    try {
      const text = await response.text();
      if (text) {
        try {
          const body = JSON.parse(text);
          detail = body.message || body.error || body.detail || text;
        } catch {
          detail = text;
        }
      }
    } catch {
      // ignore body read failures
    }
    const err = new Error(
      `Motion API error ${response.status}` + (detail ? `: ${detail}` : ""),
    );
    err.status = response.status;
    err.motionMessage = detail;
    return err;
  }

  async function send(method, path, { query, body } = {}) {
    const url = new URL(baseUrl + path);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) continue;
        if (Array.isArray(value)) {
          for (const v of value) url.searchParams.append(key, String(v));
        } else {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return fetch(url.toString(), {
      method,
      headers: {
        "X-API-Key": apiKey,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  async function doRequest(method, path, { query, body } = {}) {
    for (let attempt = 0; ; attempt += 1) {
      await throttle();
      const response = await send(method, path, { query, body });
      if (response.status === 429 && attempt < MAX_429_RETRIES) {
        const waitMs =
          parseRetryAfterMs(response) ?? BACKOFF_BASE_MS * 2 ** attempt;
        await response.arrayBuffer().catch(() => {}); // drain body
        await sleep(waitMs);
        continue;
      }
      if (!response.ok) throw await toError(response);
      if (response.status === 204) return null;
      const text = await response.text();
      return text ? JSON.parse(text) : null;
    }
  }

  function request(method, path, options) {
    const run = chain.then(() => doRequest(method, path, options));
    chain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  return {
    request,

    // GET /v1/workspaces -> { meta, workspaces[] }
    listWorkspaces: (cursor) =>
      request("GET", "/workspaces", { query: { cursor } }),

    // GET /v1/projects?workspaceId=&cursor= -> { meta, projects[] }
    listProjects: (workspaceId, cursor) =>
      request("GET", "/projects", { query: { workspaceId, cursor } }),

    // GET /v1/tasks?... -> { meta, tasks[] }
    listTasks: ({ workspaceId, projectId, label, name, status, includeAllStatuses, cursor }) =>
      request("GET", "/tasks", {
        query: { workspaceId, projectId, label, name, status, includeAllStatuses, cursor },
      }),

    // GET /v1/tasks/{id}
    getTask: (taskId) => request("GET", `/tasks/${taskId}`),

    // POST /v1/tasks
    createTask: (body) => request("POST", "/tasks", { body }),

    // PATCH /v1/tasks/{id}
    updateTask: (taskId, body) => request("PATCH", `/tasks/${taskId}`, { body }),

    // GET /v1/statuses?workspaceId= -> [{ name, isDefaultStatus, isResolvedStatus }]
    getStatuses: (workspaceId) =>
      request("GET", "/statuses", { query: { workspaceId } }),

    // GET /v1/comments?taskId=&cursor= -> { meta, comments[] }
    listComments: (taskId, cursor) =>
      request("GET", "/comments", { query: { taskId, cursor } }),

    // POST /v1/comments { taskId, content }
    createComment: (body) => request("POST", "/comments", { body }),

    // DELETE /v1/tasks/{id} — not exposed as an MCP tool; used by scripts/smoke.js cleanup.
    deleteTask: (taskId) => request("DELETE", `/tasks/${taskId}`),
  };
}
