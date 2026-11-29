/**
 * P3-2：agent 的 MCP 配置在派单时的真注入（端到端）。
 *
 * 链路：AgentMcpStore（`agents/<id>/mcp.json`）→ AgentTaskService 出注入计划
 * → ACP `session/new` 的 `mcpServers` → fake runtime 收到后用 MCP SDK 真连
 * fake MCP server → 回显工具名。
 *
 * 同时覆盖两条降级：连不上不把派单打失败；`enabled:false` 不注入。
 */

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentMcpStore, AgentRegistry } from "@fengagent/agent";
import { AgentTaskService } from "../agent-task-service.ts";
import { AgentRuntimeRegistry } from "../agent-runtimes.ts";

const FIXTURES = join(import.meta.dir, "fixtures");
const ACP_FIXTURE = join(FIXTURES, "fake-acp-mcp-agent.ts");
const MCP_FIXTURE = join(FIXTURES, "fake-mcp-server.ts");

let root: string;
let agents: AgentRegistry;
let mcpStore: AgentMcpStore;
let service: AgentTaskService;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "feng-agent-mcp-"));
  agents = new AgentRegistry({ dataRoot: root, workdir: root });
  mcpStore = new AgentMcpStore({ agentsDir: agents.directory });
  const runtimes = new AgentRuntimeRegistry({
    dataRoot: root,
    entries: [{ name: "fake", command: process.execPath, args: [ACP_FIXTURE], enabled: true }],
    probe: async () => ({
      agentName: "fake-acp",
      agentVersion: "1.0.0",
      capabilities: { resume: false, loadSession: false, image: false },
      probedAt: new Date().toISOString(),
    }),
  });
  await runtimes.probeAll();
  service = new AgentTaskService({
    dataRoot: root,
    registry: runtimes,
    agentRegistry: agents,
    mcpServersFor: (agentId) => mcpStore.enabledConfigs(agentId),
    defaultCwd: mkdtempSync(join(tmpdir(), "feng-agent-mcp-work-")),
    requestTimeoutMs: 8000,
    promptTimeoutMs: 20_000,
    autoProbe: false,
    recoverOnStart: false,
  });
  agents.create({ id: "coder", displayName: "代码工程师", runtime: "fake" });
});

afterEach(async () => {
  await service.close();
  rmSync(root, { recursive: true, force: true });
});

/** 派一次 MCP_PROBE 并等终态 */
async function probe(content = "MCP_PROBE"): Promise<{ status: string; result: string; id: string }> {
  const created = await service.submit({ agent: "coder", content });
  const done = await service.waitForTerminal(created.id, 20_000);
  return { status: done.status, result: done.result ?? "", id: created.id };
}

describe("P3-2 MCP 派单注入", () => {
  test("agent 配置的 fake MCP server 真注入到 runtime（工具名可见）", async () => {
    mcpStore.add("coder", "fake-mcp", {
      type: "stdio",
      command: process.execPath,
      args: [MCP_FIXTURE],
      timeout: 15_000,
    });
    const done = await probe();
    expect(done.status).toBe("replied");
    expect(done.result).toContain("mcp_tools=fake-mcp:echo");

    const events = service.store.events(done.id);
    expect(
      events.some(
        (event) => event.type === "task/mcp" && (event.detail ?? "").includes("fake-mcp"),
      ),
    ).toBe(true);
  });

  test("MCP 连不上只降级：派单仍 replied，另有警告不阻断", async () => {
    mcpStore.add("coder", "good-mcp", {
      type: "stdio",
      command: process.execPath,
      args: [MCP_FIXTURE],
      timeout: 15_000,
    });
    mcpStore.add("coder", "broken-mcp", {
      type: "stdio",
      command: "definitely-not-an-mcp-server",
      timeout: 2_000,
    });
    const done = await probe();
    expect(done.status).toBe("replied");
    expect(done.result).toContain("mcp_tools=good-mcp:echo");
    expect(done.result).toContain("mcp_error=broken-mcp");
    const events = service.store.events(done.id);
    expect(events.some((event) => event.type === "task/mcp")).toBe(true);
  });

  test("enabled:false 不注入（MCP_PROBE 看到空列表，且无 MCP 事件）", async () => {
    mcpStore.add("coder", "off-mcp", {
      type: "stdio",
      command: process.execPath,
      args: [MCP_FIXTURE],
      enabled: false,
    });
    const done = await probe();
    expect(done.status).toBe("replied");
    expect(done.result).toContain("mcp_servers=none");
    expect(service.store.events(done.id).some((event) => event.type === "task/mcp")).toBe(false);
  });

  test("读配置抛错 → 记 mcp_config_error 警告，派单照常跑完", async () => {
    const broken = new AgentTaskService({
      dataRoot: root,
      registry: service.registry,
      agentRegistry: agents,
      mcpServersFor: () => {
        throw new Error("mcp.json 损坏");
      },
      defaultCwd: mkdtempSync(join(tmpdir(), "feng-agent-mcp-work2-")),
      requestTimeoutMs: 8000,
      promptTimeoutMs: 20_000,
      autoProbe: false,
      recoverOnStart: false,
    });
    try {
      const created = await broken.submit({ agent: "coder", content: "MCP_PROBE" });
      const done = await broken.waitForTerminal(created.id, 20_000);
      expect(done.status).toBe("replied");
      expect(done.result).toContain("mcp_servers=none");
      expect(
        broken.store
          .events(done.id)
          .some(
            (event) =>
              event.type === "task/mcp" && (event.detail ?? "").includes("mcp_config_error"),
          ),
      ).toBe(true);
    } finally {
      await broken.close();
    }
  });
});
