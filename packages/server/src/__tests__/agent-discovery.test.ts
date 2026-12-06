/**
 * @fengagent/server — 本机 agent CLI 发现（PATH 枚举）+ `GET /api/runtimes/available`
 *
 * 覆盖验收要求的三条边界与一个红线：
 *
 * 1. **发现**：PATH 上的已知 CLI 被列出（Windows 返回真实 `.cmd` 路径），没装的不出现；
 * 2. **发现 ≠ 可用**：`installed` / `supported` / `probeStatus` 三个独立字段，
 *    codex/opencode/gemini 这类「装了但 dispatch 没实现协议」标 `unsupported`；
 * 3. **合并**：注册项优先、同名/同路径不重复列；
 * 4. **红线：列表接口零 spawn** —— 夹具 CLI 一旦被执行就写 marker 文件，
 *    扫 PATH 与 `GET /available` 之后 marker 必须不存在。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntimeRegistry } from "../agent-runtimes.ts";
import type { RuntimeInfo } from "../agent-runtimes.ts";
import {
  KNOWN_AGENT_CLIS,
  discoverAgentClis,
  isSupportedProtocol,
  mergeAvailableRuntimes,
  resetDiscoveryCache,
} from "../agent-discovery.ts";
import type { AvailableRuntime } from "../agent-discovery.ts";
import { AgentTaskService } from "../agent-task-service.ts";
import { createRuntimeRoutes } from "../routes/agent-tasks.ts";

/** Windows 上子进程/句柄偶发占住目录：清理失败不算测试失败 */
function safeRm(dir: string): void {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      Bun.sleepSync(50);
    }
  }
}

/**
 * 造一个「假 CLI」：Windows 是 `.cmd`（真实 npm 全局安装形状），类 Unix 是可执行脚本。
 *
 * @param dir - 放它的目录
 * @param name - 命令名
 * @param markerPath - 传了就「被执行时写 marker」（用来证明列表接口没 spawn）
 */
function writeStub(dir: string, name: string, markerPath?: string): string {
  if (process.platform === "win32") {
    const file = join(dir, `${name}.cmd`);
    const lines = ["@echo off"];
    if (markerPath !== undefined) lines.push(`>"${markerPath}" echo ran`);
    writeFileSync(file, `${lines.join("\r\n")}\r\n`, "utf-8");
    return file;
  }
  const file = join(dir, name);
  const lines = ["#!/bin/sh"];
  if (markerPath !== undefined) lines.push(`echo ran > "${markerPath}"`);
  writeFileSync(file, `${lines.join("\n")}\n`, "utf-8");
  chmodSync(file, 0o755);
  return file;
}

/** 造一张注册卡片（字段与 `RuntimeInfo` 契约一致） */
function runtimeInfo(overrides: Partial<RuntimeInfo> & { name: string }): RuntimeInfo {
  return {
    command: overrides.name,
    agentName: "",
    agentVersion: "",
    capabilities: { resume: false, loadSession: false, image: false },
    probeStatus: "unprobed",
    enabled: true,
    recentTaskCount: 0,
    ...overrides,
  };
}

describe("本机 agent CLI 发现 — discoverAgentClis", () => {
  let stubDir: string;
  let originalPath: string | undefined;

  beforeEach(() => {
    stubDir = mkdtempSync(join(tmpdir(), "feng-discovery-"));
    originalPath = process.env.PATH;
    // 只留夹具目录：断言不受本机真实安装的 cli 干扰
    process.env.PATH = stubDir;
    resetDiscoveryCache();
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    resetDiscoveryCache();
    safeRm(stubDir);
  });

  test("PATH 上装了的列出（Windows 是真实 .cmd 路径），没装的不出现", () => {
    const kimiStub = writeStub(stubDir, "kimi");
    writeStub(stubDir, "claude");

    const found = discoverAgentClis();
    const kimi = found.find((item) => item.name === "kimi");
    const claude = found.find((item) => item.name === "claude");

    expect(kimi).toBeDefined();
    expect(kimi?.command).toBe(kimiStub);
    if (process.platform === "win32") {
      // 关键：不是 PATH 里那份无后缀 shim，而是真正能拉起的 .cmd
      expect(kimi?.command.toLowerCase().endsWith(".cmd")).toBe(true);
    }
    expect(kimi?.args).toEqual(["acp"]);
    expect(kimi?.supported).toBe(true);
    expect(kimi?.installed).toBe(true);
    expect(claude?.protocol).toBe("claude-stream-json");

    // 没装的不出现在列表里（gemini 本机没有）
    expect(found.some((item) => item.name === "gemini")).toBe(false);
  });

  test("认识但协议没实现 → supported:false + 原因（不冒充可绑定）", () => {
    writeStub(stubDir, "opencode");
    writeStub(stubDir, "gemini");

    const found = discoverAgentClis();
    const opencode = found.find((item) => item.name === "opencode");
    const gemini = found.find((item) => item.name === "gemini");

    expect(opencode?.supported).toBe(false);
    expect(opencode?.detail).toContain("run --json");
    expect(gemini?.supported).toBe(false);
    expect(gemini?.detail.length).toBeGreaterThan(0);
  });

  test("发现的 args 与协议对齐（traecli 是 acp serve）", () => {
    writeStub(stubDir, "traecli");
    const traecli = discoverAgentClis().find((item) => item.name === "traecli");
    expect(traecli?.args).toEqual(["acp", "serve"]);
    expect(traecli?.protocol).toBe("acp");
    expect(traecli?.supported).toBe(true);
  });

  test("描述表自洽：supported 与 SUPPORTED_PROTOCOLS 一致", () => {
    for (const cli of KNOWN_AGENT_CLIS) {
      expect(cli.supported).toBe(isSupportedProtocol(cli.protocol));
    }
  });

  test("扫 PATH 不 spawn：夹具一次都没被执行", () => {
    const marker = join(stubDir, "executed.marker");
    writeStub(stubDir, "kimi", marker);
    writeStub(stubDir, "claude", marker);

    discoverAgentClis();
    expect(existsSync(marker)).toBe(false);
  });

  test("缓存：同 PATH 命中缓存不重扫，refresh 绕过缓存", () => {
    // 首扫：此时还没有 traecli
    expect(discoverAgentClis().some((item) => item.name === "traecli")).toBe(false);

    writeStub(stubDir, "traecli");
    // 缓存期内（PATH 未变）不重扫 → 新装的暂时看不到（这正是「懒发现」的代价，可 refresh）
    expect(discoverAgentClis({ path: stubDir }).some((item) => item.name === "traecli")).toBe(false);
    // 强制重扫 → 立刻看到
    expect(discoverAgentClis({ path: stubDir, refresh: true }).some((item) => item.name === "traecli")).toBe(true);
  });
});

describe("本机 agent CLI 发现 — mergeAvailableRuntimes", () => {
  test("注册项在前、同名发现项不重复列；三态独立", () => {
    const registered: RuntimeInfo[] = [
      runtimeInfo({
        name: "claude",
        command: process.execPath,
        executable: process.execPath,
        protocol: "claude-stream-json",
        probeStatus: "ok",
        agentName: "claude",
        agentVersion: "2.1.0",
      }),
      runtimeInfo({ name: "kimi", command: "/definitely/not/here/kimi", probeStatus: "unreachable", probeError: "找不到", probeErrorCode: "command_not_found" }),
    ];
    const discovered = [
      { name: "claude", label: "Claude Code", command: process.execPath, args: [], protocol: "claude-stream-json", supported: true, installed: true as const, detail: "PATH" },
      { name: "kimi", label: "Kimi CLI", command: "/opt/kimi", args: ["acp"], protocol: "acp", supported: true, installed: true as const, detail: "PATH" },
      { name: "codex", label: "Codex CLI", command: "/opt/codex", args: ["app-server"], protocol: "codex-app-server", supported: false, installed: true as const, detail: "协议未实现" },
    ];

    const merged = mergeAvailableRuntimes(registered, discovered);
    const byName = new Map(merged.map((item) => [item.name, item]));

    expect(merged.filter((item) => item.name === "claude")).toHaveLength(1);
    // 注册项赢（即便同名发现项也在）
    expect(byName.get("claude")?.source).toBe("registered");
    expect(byName.get("claude")?.registered).toBe(true);
    expect(byName.get("claude")?.status).toBe("ok");
    expect(byName.get("claude")?.version).toBe("2.1.0");
    // 注册但 PATH 里已经没有 → installed:false，探测态照旧独立可见
    expect(byName.get("kimi")?.installed).toBe(false);
    expect(byName.get("kimi")?.probeStatus).toBe("unreachable");
    expect(byName.get("kimi")?.status).toBe("unreachable");
    // 发现但不支持 → unsupported，且仍列出（不静默丢）
    expect(byName.get("codex")?.source).toBe("discovered");
    expect(byName.get("codex")?.installed).toBe(true);
    expect(byName.get("codex")?.supported).toBe(false);
    expect(byName.get("codex")?.status).toBe("unsupported");
    expect(byName.get("codex")?.registered).toBe(false);
  });

  test("注册项协议不在 dispatch 范围 → status: unsupported（老注册表也安全）", () => {
    const registered = [
      runtimeInfo({ name: "legacy", command: process.execPath, protocol: "codex-app-server" }),
    ];
    const merged = mergeAvailableRuntimes(registered, []);
    expect(merged[0]?.supported).toBe(false);
    expect(merged[0]?.status).toBe("unsupported");
  });
});

describe("GET /api/runtimes/available", () => {
  let dir: string;
  let stubDir: string;
  let originalPath: string | undefined;
  let service: AgentTaskService;
  let app: ReturnType<typeof createRuntimeRoutes>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "feng-discovery-api-"));
    stubDir = mkdtempSync(join(tmpdir(), "feng-discovery-api-path-"));
    originalPath = process.env.PATH;
    process.env.PATH = stubDir;
    resetDiscoveryCache();
    const registry = new AgentRuntimeRegistry({
      dataRoot: dir,
      entries: [
        {
          name: "local-agent",
          command: process.execPath,
          protocol: "claude-stream-json",
          enabled: true,
        },
      ],
    });
    service = new AgentTaskService({
      dataRoot: dir,
      registry,
      recoverOnStart: false,
      // 构造不再 mkdir（缺陷 1）；显式指派发目录，不碰真实 HOME
      defaultCwd: join(dir, "dispatch-workspace"),
    });
    app = createRuntimeRoutes(service);
  });

  afterEach(async () => {
    await service.close();
    process.env.PATH = originalPath;
    resetDiscoveryCache();
    safeRm(dir);
    safeRm(stubDir);
  });

  test("注册表 ∪ 发现；字段完整；**零 spawn**", async () => {
    const marker = join(stubDir, "executed.marker");
    const claudeStub = writeStub(stubDir, "claude", marker);
    const kimiStub = writeStub(stubDir, "kimi", marker);
    const traecliStub = writeStub(stubDir, "traecli", marker);
    writeStub(stubDir, "codex", marker);

    const res = await app.request("/available");
    expect(res.status).toBe(200);
    const body = (await res.json()) as AvailableRuntime[];
    expect(Array.isArray(body)).toBe(true);

    const byName = new Map(body.map((item) => [item.name, item]));
    // 注册项
    expect(byName.get("local-agent")?.source).toBe("registered");
    expect(byName.get("local-agent")?.registered).toBe(true);
    expect(byName.get("local-agent")?.installed).toBe(true);
    expect(byName.get("local-agent")?.probeStatus).toBe("unprobed");
    // 发现项：claude/kimi/traecli 各一条，路径是真实可执行文件
    for (const [name, expected] of [
      ["claude", claudeStub],
      ["kimi", kimiStub],
      ["traecli", traecliStub],
    ] as const) {
      const item = byName.get(name);
      expect(item).toBeDefined();
      expect(item?.source).toBe("discovered");
      expect(item?.registered).toBe(false);
      expect(item?.installed).toBe(true);
      expect(item?.supported).toBe(true);
      expect(item?.status).toBe("unprobed");
      expect(item?.command).toBe(expected);
    }
    // 不支持协议：列出来但不冒充可绑定
    expect(byName.get("codex")?.status).toBe("unsupported");
    expect(byName.get("codex")?.supported).toBe(false);

    // 红线：整个列表接口没有 spawn 过任何目标进程
    expect(existsSync(marker)).toBe(false);
  });

  test("?refresh=1 绕过缓存（装完 CLI 立刻可见）", async () => {
    const first = (await (await app.request("/available")).json()) as AvailableRuntime[];
    expect(first.some((item) => item.name === "gemini")).toBe(false);

    writeStub(stubDir, "gemini");
    const cached = (await (await app.request("/available")).json()) as AvailableRuntime[];
    expect(cached.some((item) => item.name === "gemini")).toBe(false);

    const refreshed = (await (await app.request("/available?refresh=1")).json()) as AvailableRuntime[];
    expect(refreshed.some((item) => item.name === "gemini")).toBe(true);
  });
});

describe("本机 agent CLI 发现 — merge 信号同源（缺陷 3）", () => {
  test("注册项 installed 按注入的 PATH/PATHEXT/平台判定，与 discovery 一套信号", () => {
    const dir = mkdtempSync(join(tmpdir(), "feng-merge-signal-"));
    try {
      writeStub(dir, "signal-cli");
      const registered: RuntimeInfo[] = [
        runtimeInfo({ name: "signal-cli", command: "signal-cli", executable: "signal-cli", protocol: "acp" }),
      ];
      // 真实 PATH 上没有 signal-cli → installed:false
      const realPath = mergeAvailableRuntimes(registered, []);
      expect(realPath.find((i) => i.name === "signal-cli")?.installed).toBe(false);
      // 注入桩目录（与 discovery 同源的信号）→ installed:true
      const injected = mergeAvailableRuntimes(registered, [], {
        path: dir,
        pathext: ".CMD",
        platform: "win32",
      });
      expect(injected.find((i) => i.name === "signal-cli")?.installed).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("派发目录懒创建（缺陷 1：HOME 不可写不再 404）", () => {
  test("构造不 mkdir：defaultCwd 指向必败路径也不抛；派发时回退数据根内", async () => {
    const dir = mkdtempSync(join(tmpdir(), "feng-lazy-mkdir-"));
    // 占位：defaultCwd 的父级是一个「文件」→ mkdirSync 必败
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "not a directory", "utf-8");
    try {
      let service: AgentTaskService | undefined;
      // 构造不得因目录建不了而抛（旧实现会炸，路由整组 404）
      expect(() => {
        service = new AgentTaskService({
          dataRoot: dir,
          recoverOnStart: false,
          defaultCwd: join(blocker, "under", "file"),
        });
      }).not.toThrow();

      // 派发路径走 ensureDispatchCwd：中立目录失败 → 回退 dataRoot/dispatch-workspace
      // （池任务不 spawn，纯落库——正好只验证目录回退）
      const pool = await service!.submit({ content: "懒创建回退验证", claimPolicy: "pool" });
      expect(pool.status).toBe("created");
      expect(existsSync(join(dir, "dispatch-workspace"))).toBe(true);

      return service!.close().then(() => {
        rmSync(dir, { recursive: true, force: true });
      });
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      throw err;
    }
  });
});
