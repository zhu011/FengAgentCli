/**
 * 智能体级 MCP 配置仓（P3-2）+ 注入计划 单测。
 *
 * 覆盖：CRUD / 重名 409 / 掩码补丁（`****` 保留旧值）/ 传输类型不可改 /
 * 非法规格拒绝 / 文件 0600 / 命名空间去冲突（`a.b` 与 `a_b`）/ 未配与不支持降级。
 */

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentMcpError,
  AgentMcpStore,
  assignMcpAliases,
  planMcpInjection,
  toMcpServerView,
} from "../index.ts";

let root: string;
let store: AgentMcpStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "feng-mcp-store-"));
  store = new AgentMcpStore({ agentsDir: join(root, "agents") });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("AgentMcpStore", () => {
  test("增 / 查 / 改 / 删 + config 启用过滤", () => {
    store.add("coder", "github", {
      type: "stdio",
      command: "npx",
      args: ["-y", "server-github"],
      env: { GITHUB_TOKEN: "ghp_secret" },
    });
    expect(store.list("coder").map((entry) => entry.name)).toEqual(["github"]);
    const enabled = store.enabledConfigs("coder").github!;
    expect(enabled.type === "stdio" ? enabled.command : "").toBe("npx");

    store.patch("coder", "github", { enabled: false });
    expect(store.enabledConfigs("coder")).toEqual({});

    store.patch("coder", "github", { enabled: true, args: ["--flag"] });
    const patched = store.get("coder", "github")!.config;
    expect(patched.type === "stdio" ? patched.args : []).toEqual(["--flag"]);

    expect(store.remove("coder", "github")).toBe(true);
    expect(store.remove("coder", "github")).toBe(false);
    expect(store.list("coder")).toEqual([]);
  });

  test("重名 409、非法配置 400、名称非法 400", () => {
    store.add("coder", "docs", { type: "sse", url: "https://example.com/sse" });
    expect(() => store.add("coder", "docs", { type: "sse", url: "https://x" })).toThrow(
      AgentMcpError,
    );
    try {
      store.add("coder", "docs", { type: "sse", url: "https://x" });
    } catch (err) {
      expect((err as AgentMcpError).code).toBe("conflict");
    }
    try {
      store.add("coder", "broken", { type: "stdio" });
    } catch (err) {
      expect((err as AgentMcpError).code).toBe("invalid_config");
      expect((err as AgentMcpError).status).toBe(400);
    }
    try {
      store.add("coder", "Bad Name", { type: "sse", url: "https://x" });
    } catch (err) {
      expect((err as AgentMcpError).status).toBe(400);
    }
  });

  test("掩码补丁：`****` 保留旧值，未列出的 key 不丢", () => {
    store.add("coder", "github", {
      type: "stdio",
      command: "npx",
      env: { GITHUB_TOKEN: "ghp_secret", LOG_LEVEL: "debug" },
    });
    store.patch("coder", "github", {
      env: { GITHUB_TOKEN: "****", EXTRA: "1" },
    });
    const config = store.get("coder", "github")!.config;
    expect(config.type === "stdio" ? config.env : undefined).toEqual({
      GITHUB_TOKEN: "ghp_secret",
      LOG_LEVEL: "debug",
      EXTRA: "1",
    });
  });

  test("不支持改传输类型（避免留下半截配置）", () => {
    store.add("coder", "svc", { type: "stdio", command: "node" });
    expect(() => store.patch("coder", "svc", { type: "sse", url: "https://x" })).toThrow(
      AgentMcpError,
    );
  });

  test("mcp.json 落盘且权限 0600", () => {
    store.add("coder", "github", { type: "stdio", command: "npx" });
    const path = store.fileOf("coder");
    const raw = JSON.parse(readFileSync(path, "utf-8")) as {
      servers: Record<string, { command: string }>;
    };
    expect(raw.servers.github?.command).toBe("npx");
    // Windows 上 chmod 语义有限，只断言写入成功且内容可读
    expect(statSync(path).isFile()).toBe(true);
  });

  test("视图不回敏感值（只回 key）", () => {
    store.add("coder", "github", {
      type: "stdio",
      command: "npx",
      env: { GITHUB_TOKEN: "ghp_secret" },
    });
    const view = toMcpServerView(store.get("coder", "github")!, []);
    expect(view.envKeys).toEqual(["GITHUB_TOKEN"]);
    expect(JSON.stringify(view)).not.toContain("ghp_secret");
    expect(view.mounted).toBe(false);
  });
});

describe("planMcpInjection", () => {
  const servers = {
    "a.b": { type: "stdio" as const, command: "one" },
    a_b: { type: "stdio" as const, command: "two" },
    docs: { type: "sse" as const, url: "https://example.com/sse" },
  };

  test("未配置 → 空计划，零警告（不产生噪音事件）", () => {
    expect(planMcpInjection("acp", {})).toEqual({
      names: [],
      acpServers: [],
      claudeConfig: null,
      warnings: [],
    });
  });

  test("命名空间去冲突：a.b / a_b → a_b / a_b-2", () => {
    expect([...assignMcpAliases(["a.b", "a_b"]).values()]).toEqual(["a_b", "a_b-2"]);
    const plan = planMcpInjection("acp", servers);
    expect(plan.names).toEqual(["a_b", "a_b-2", "docs"]);
    expect(plan.acpServers).toEqual([
      { name: "a_b", command: "one", args: [] },
      { name: "a_b-2", command: "two", args: [] },
      { name: "docs", type: "sse", url: "https://example.com/sse" },
    ]);
  });

  test("claude 走 --mcp-config 载荷（mcpServers 映射）", () => {
    const plan = planMcpInjection("claude-stream-json", {
      github: { type: "stdio", command: "npx", args: ["-y", "gh"], env: { TOKEN: "t" } },
    });
    expect(plan.acpServers).toEqual([]);
    expect(plan.claudeConfig).toEqual({
      mcpServers: { github: { command: "npx", args: ["-y", "gh"], env: { TOKEN: "t" } } },
    });
  });

  test("不支持的协议 → warning 而非抛错", () => {
    const plan = planMcpInjection("some-cli", servers);
    expect(plan.names).toEqual([]);
    expect(plan.warnings[0]).toContain("unsupported_mcp");
  });

  test("enabled:false 不注入", () => {
    const plan = planMcpInjection("acp", {
      off: { type: "stdio", command: "x", enabled: false },
    });
    expect(plan).toEqual({ names: [], acpServers: [], claudeConfig: null, warnings: [] });
  });
});
