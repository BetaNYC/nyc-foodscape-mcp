#!/usr/bin/env node
// nyc-foodscape-mcp: answers from a harvested copy of the NYC Foodscape Navigator. Never calls Power BI.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { INSTRUCTIONS, PACKAGE_VERSION, TOOLS, callTool, getStore } from "./tools.js";

getStore();
const server = new Server(
  { name: "nyc-foodscape-mcp", version: PACKAGE_VERSION },
  { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
server.setRequestHandler(CallToolRequestSchema, async (req) => callTool(req.params.name, req.params.arguments) as any);
await server.connect(new StdioServerTransport());
const exit = () => process.exit(0);
process.stdin.on("end", exit);
process.stdin.on("close", exit);
server.onclose = exit;
