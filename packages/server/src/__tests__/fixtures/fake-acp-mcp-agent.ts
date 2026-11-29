/**
 * 测试夹具（P3-2）：一个会「消费 mcpServers」的最小 ACP agent。
 *
 * 与 `packages/agent` 的 fake-acp-agent 不同，本夹具只保留 MCP 注入验证需要的
 * 协议面，并在 prompt 文本含 `MCP_PROBE` 时：
 *
 * 1. 读取 `session/new` 收到的 `mcpServers`；
 * 2. 用 MCP SDK 逐个真连；
 * 3. 回显 `mcp_tools=<server>:<tool1,tool2>` / `mcp_error=<server>:<reason>`。
 *
 * 放在 server 包里是为了让 `@modelcontextprotocol/sdk` 的模块解析可用
 * （该依赖由 `@fengagent/server` 声明）。
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

interface Frame {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

interface AcpMcpServer {
  name?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

const SESSION_ID = "fake-mcp-acp-session";
let sessionMcpServers: AcpMcpServer[] = [];

function send(message: Frame): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function chunk(text: string): void {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: SESSION_ID,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  });
}

async function probeMcp(respond: (result: unknown) => void): Promise<void> {
  if (sessionMcpServers.length === 0) {
    chunk("mcp_servers=none");
    respond({ stopReason: "end_turn" });
    return;
  }
  for (const server of sessionMcpServers) {
    const name = server.name ?? "?";
    const client = new Client({ name: "fake-acp-probe", version: "0.0.1" }, {});
    try {
      const transport = new StdioClientTransport({
        command: server.command ?? "",
        args: server.args ?? [],
        env: { ...(server.env ?? {}) },
        stderr: "pipe",
      });
      await client.connect(transport);
      const tools = await client.listTools();
      chunk(`mcp_tools=${name}:${tools.tools.map((tool) => tool.name).join(",")}`);
    } catch (err) {
      chunk(`mcp_error=${name}:${err instanceof Error ? err.message : String(err)}`);
    } finally {
      await client.close().catch(() => undefined);
    }
  }
  respond({ stopReason: "end_turn" });
}

process.stdin.setEncoding("utf8");
let buffer = "";

process.stdin.on("data", (data: string) => {
  buffer += data;
  while (true) {
    const idx = buffer.indexOf("\n");
    if (idx === -1) break;
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line !== "") handle(line);
  }
});

function handle(line: string): void {
  let frame: Frame;
  try {
    frame = JSON.parse(line) as Frame;
  } catch {
    return;
  }

  switch (frame.method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id: frame.id!,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "fake-mcp-acp", version: "0.0.1" },
          agentCapabilities: { loadSession: false, promptCapabilities: { image: false } },
        },
      });
      return;
    case "session/new":
      sessionMcpServers = Array.isArray(frame.params?.mcpServers)
        ? (frame.params!.mcpServers as AcpMcpServer[])
        : [];
      send({ jsonrpc: "2.0", id: frame.id!, result: { sessionId: SESSION_ID } });
      return;
    case "session/prompt": {
      const prompt = (frame.params?.prompt ?? []) as Array<{ text?: string }>;
      const text = prompt.map((part) => part.text ?? "").join("");
      const id = frame.id!;
      if (!text.includes("MCP_PROBE")) {
        chunk("ok");
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        return;
      }
      void probeMcp((result) => send({ jsonrpc: "2.0", id, result }));
      return;
    }
    case "session/cancel":
      return;
    case "notifications/initialized":
    case "notifications/cancelled":
      return;
    default:
      if (frame.id !== undefined) {
        send({
          jsonrpc: "2.0",
          id: frame.id,
          error: { code: -32601, message: `Method not found: ${frame.method ?? ""}` },
        });
      }
  }
}

process.stdin.on("end", () => process.exit(0));
