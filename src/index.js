#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMotionClient } from "./motion-client.js";
import { createConfig, TOOLS } from "./tools.js";

const apiKey = process.env.MOTION_API_KEY;
const client = apiKey ? createMotionClient({ apiKey }) : null;
const config = createConfig({
  envWorkspaceId: process.env.MOTION_WORKSPACE_ID || null,
  defaultLabel: process.env.MOTION_DEFAULT_LABEL || "devin",
});

const server = new McpServer({
  name: "motion-mcp",
  version: "0.1.0",
});

const jsonResult = (value) => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
});

const errorResult = (message) => ({
  content: [{ type: "text", text: message }],
  isError: true,
});

for (const [name, tool] of Object.entries(TOOLS)) {
  server.registerTool(
    name,
    { description: tool.description, inputSchema: tool.inputSchema },
    async (args) => {
      if (!client) {
        return errorResult(
          "MOTION_API_KEY is not set. Configure it as an environment variable " +
            "for this MCP server before calling Motion tools.",
        );
      }
      try {
        return jsonResult(await tool.handler(client, config, args ?? {}));
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );
}

await server.connect(new StdioServerTransport());
