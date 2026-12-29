// Minimal fake TheEights MCP stdio server for pp-tool-name.unit.mjs: every
// memory.search returns one failed prior verdict, so the eights-recall-stage
// hook prints something whenever it takes its pp branch.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "fake-eights-search", version: "0.0.1" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "eights.memory.search", inputSchema: { type: "object" } }],
}));

server.setRequestHandler(CallToolRequestSchema, async () => ({
  content: [{
    type: "text",
    text: JSON.stringify({ results: [{ id: "mem_1", summary: "prior critique", scopes: ["outcome:fail"] }] }),
  }],
}));

await server.connect(new StdioServerTransport());
