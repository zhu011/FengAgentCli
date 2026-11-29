/**
 * `/api/agents/:id/mcp` CRUD（P3-2）。
 *
 * 覆盖：增（扁平/嵌套两种写法）/ 重名 409 / 列表掩码 + mounted / 掩码补丁
 * （`****` 保留旧值）/ 删除 / 全量替换 / 非法配置 400 / 真连探测（fake MCP server）。
 */

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentMcpStore, AgentRegistry, RunIndex } from "@fengagent/agent";
import { createAgentRoutes } from "../routes/agents.ts";

const MCP_FIXTURE = join(import.meta.dir, "fixtures", "fake-mcp-server.ts");

let root: string;
let registry: AgentRegistry;
let runIndex: RunIndex;
let mcpStore: AgentMcpStore;
let app: ReturnType<typeof createAgentRoutes>;

function json(body: unknown, method = "POST"): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "feng-agent-mcp-api-"));
  registry = new AgentRegistry({ dataRoot: root, workdir: root });
  runIndex = new RunIndex({ dataRoot: root });
  mcpStore = new AgentMcpStore({ agentsDir: registry.directory });
  app = createAgentRoutes({ registry, runIndex, listRuntimes: () => [], mcpStore });
  registry.create({ id: "coder", displayName: "代码工程师" });
});

afterEach(() => {
  runIndex.close();
  rmSync(root, { recursive: true, force: true });
});

describe("/api/agents/:id/mcp", () => {
  test("新增 → 列表（掩码 + mounted + config.mcp 双写）", async () => {
    const created = await app.request(
      "/coder/mcp",
      json({
        name: "github",
        type: "stdio",
        command: "npx",
        args: ["-y", "server-github"],
        env: { GITHUB_TOKEN: "ghp_secret" },
      }),
    );
    expect(created.status).toBe(201);
    const body = (await created.json()) as Array<{
      name: string;
      envKeys: string[];
      mounted: boolean;
      target: string;
    }>;
    expect(body).toHaveLength(1);
    expect(body[0]?.name).toBe("github");
    expect(body[0]?.envKeys).toEqual(["GITHUB_TOKEN"]);
    expect(body[0]?.mounted).toBe(true);
    expect(body[0]?.target).toBe("npx");
    expect(JSON.stringify(body)).not.toContain("ghp_secret");

    // config.mcp 兼容视图（旧详情页/派单读它）
    expect(registry.get("coder")?.config.mcp).toEqual(["github"]);

    const listed = await app.request("/coder/mcp");
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as unknown[]).length).toBe(1);
  });

  test("重名 409、非法配置 400、未知 agent 404", async () => {
    await app.request("/coder/mcp", json({ name: "docs", type: "sse", url: "https://e.com/sse" }));
    const duplicate = await app.request(
      "/coder/mcp",
      json({ name: "docs", type: "sse", url: "https://other/sse" }),
    );
    expect(duplicate.status).toBe(409);

    const invalid = await app.request("/coder/mcp", json({ name: "broken", type: "stdio" }));
    expect(invalid.status).toBe(400);

    const missing = await app.request("/ghost/mcp");
    expect(missing.status).toBe(404);
  });

  test("PATCH：`****` 保留旧 env 值、enabled 切换同步 mounted", async () => {
    await app.request(
      "/coder/mcp",
      json({
        name: "github",
        type: "stdio",
        command: "npx",
        env: { GITHUB_TOKEN: "ghp_secret" },
      }),
    );
    const patched = await app.request(
      "/coder/mcp/github",
      json({ env: { GITHUB_TOKEN: "****", EXTRA: "1" }, enabled: false }, "PATCH"),
    );
    expect(patched.status).toBe(200);
    const body = (await patched.json()) as Array<{ mounted: boolean; enabled: boolean }>;
    expect(body[0]?.enabled).toBe(false);
    expect(body[0]?.mounted).toBe(false);
    // 敏感值没被 `****` 覆盖
    expect(mcpStore.get("coder", "github")?.config).toMatchObject({
      env: { GITHUB_TOKEN: "ghp_secret", EXTRA: "1" },
    });
    expect(registry.get("coder")?.config.mcp).toEqual([]);
  });

  test("PUT 全量替换 / DELETE 删除", async () => {
    const replaced = await app.request(
      "/coder/mcp",
      json(
        {
          servers: {
            one: { type: "stdio", command: "one" },
            two: { type: "sse", url: "https://two/sse" },
          },
        },
        "PUT",
      ),
    );
    expect(replaced.status).toBe(200);
    expect(((await replaced.json()) as Array<{ name: string }>).map((item) => item.name)).toEqual([
      "one",
      "two",
    ]);

    const deleted = await app.request("/coder/mcp/one", { method: "DELETE" });
    expect(deleted.status).toBe(200);
    expect(((await deleted.json()) as Array<{ name: string }>).map((item) => item.name)).toEqual([
      "two",
    ]);

    const missing = await app.request("/coder/mcp/one", { method: "DELETE" });
    expect(missing.status).toBe(404);
  });

  test("探测：fake MCP server 真连返回工具清单", async () => {
    await app.request(
      "/coder/mcp",
      json({
        name: "fake-mcp",
        type: "stdio",
        command: process.execPath,
        args: [MCP_FIXTURE],
        timeout: 15_000,
      }),
    );
    const probed = await app.request("/coder/mcp/fake-mcp/probe", { method: "POST" });
    expect(probed.status).toBe(200);
    const body = (await probed.json()) as {
      status: string;
      toolCount: number;
      tools: string[];
    };
    expect(body.status).toBe("connected");
    expect(body.tools).toEqual(["echo"]);
    expect(body.toolCount).toBe(1);
  });

  test("探测：连不上返回 status=error（不是 500，也不抛）", async () => {
    await app.request(
      "/coder/mcp",
      json({ name: "broken", type: "stdio", command: "no-such-mcp-binary", timeout: 1500 }),
    );
    const probed = await app.request("/coder/mcp/broken/probe", { method: "POST" });
    expect(probed.status).toBe(200);
    const body = (await probed.json()) as { status: string; error?: string };
    expect(body.status).toBe("error");
    expect(typeof body.error).toBe("string");
  });
});
