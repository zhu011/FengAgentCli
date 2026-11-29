/**
 * 测试夹具：一个最小的 MCP server（stdio transport）
 *
 * 暴露一个 `echo` 工具，用来验证 P3-2 的注入链路：
 * agent 配置 → 派单注入 → 目标 runtime 连上它 → 工具名可见。
 *
 * 用法（测试里把它写进 agent 的 mcp.json）：
 * `{ command: process.execPath, args: [thisFile] }`
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "fake-mcp", version: "0.0.1" });

server.tool(
  "echo",
  { text: z.string().describe("要回显的文本") },
  async ({ text }) => ({
    content: [{ type: "text", text: `echo:${text}` }],
  }),
);

await server.connect(new StdioServerTransport());
