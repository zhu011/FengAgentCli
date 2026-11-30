/**
 * #4「新用户启动日志报错」回归测试 —— 探测噪音分级。
 *
 * 复现：全新环境（fengagent / dsh / kimi 都没装）启动 CLI，默认注册表会逐个
 * 探测，旧实现里每个 runtime 会打一条
 *   [ERROR] [agent-runtimes] [probe] dsh: spawn 失败: Executable not found in $PATH
 * 加一条
 *   [WARN] [agent-runtimes] [probe] dsh 不可达(handshake_failed): ...
 * 三连刷屏，看起来像启动就崩了，其实只是「没配置运行时」。
 *
 * 断言口径：
 * 1. 未安装的**可选**运行时：不 spawn、不产生 ERROR/WARN，只留一条 INFO，
 *    卡片原因说「未检测到 …（可选）」；
 * 2. 用户**显式配置**过、但命令找不到：仍然 WARN（这是真配置问题），
 *    并且原因可行动（提示改成绝对路径）；
 * 3. 命令在、但起不来/握手失败：归类成 handshake_failed 且只有一条 WARN；
 * 4. 「命令不存在」不能因为错误信息被包装成「进程已退出」就误判成握手失败
 *    —— AcpClient 要把 spawn 原因带进 reject 信息，classify 才能分对类。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeDriver } from "@fengagent/agent";
import {
  AgentRuntimeRegistry,
  classifyProbeError,
  type RuntimeEntry,
} from "../agent-runtimes.ts";

/** 必定不存在的命令名（别用真实命令，避免跑在不同机器上结果不一样） */
const MISSING = "fengagent-definitely-not-installed-9d3f";

interface Captured {
  error: string[];
  warn: string[];
  info: string[];
}

/** 捕获 console 三档日志（createLogger 用的就是它们） */
function captureConsole(): { logs: Captured; restore: () => void } {
  const logs: Captured = { error: [], warn: [], info: [] };
  const origError = console.error;
  const origWarn = console.warn;
  const origLog = console.log;
  console.error = (...args: unknown[]) => {
    logs.error.push(args.map(String).join(" "));
  };
  console.warn = (...args: unknown[]) => {
    logs.warn.push(args.map(String).join(" "));
  };
  console.log = (...args: unknown[]) => {
    logs.info.push(args.map(String).join(" "));
  };
  return {
    logs,
    restore: () => {
      console.error = origError;
      console.warn = origWarn;
      console.log = origLog;
    },
  };
}

describe("#4 探测噪音分级：未安装（可选）不是故障", () => {
  let dir: string;
  let captured: ReturnType<typeof captureConsole>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "feng-probe-noise-"));
    captured = captureConsole();
  });

  afterEach(() => {
    captured.restore();
    rmSync(dir, { recursive: true, force: true });
  });

  test("可选运行时没装：不 spawn、不报 ERROR/WARN，只一条 INFO", async () => {
    let spawnCalls = 0;
    const registry = new AgentRuntimeRegistry({
      dataRoot: dir,
      entries: [{ name: "dsh", command: MISSING, args: ["acp"], enabled: true, optional: true }],
      probe: async () => {
        spawnCalls += 1;
        throw new Error("不应该 spawn：命令都不在 PATH 里");
      },
    });

    const card = await registry.probe("dsh");

    expect(spawnCalls).toBe(0);
    expect(card.probeStatus).toBe("unreachable");
    expect(card.probeErrorCode).toBe("command_not_found");
    expect(card.optional).toBe(true);
    expect(card.probeError).toContain("未检测到");
    expect(card.probeError).toContain("可选");

    // 新用户视角：启动不该出现 ERROR；也不该出现「不可达」的 WARN
    expect(captured.logs.error).toEqual([]);
    expect(captured.logs.warn).toEqual([]);
    const info = captured.logs.info.filter((line) => line.includes("[agent-runtimes]"));
    expect(info.length).toBe(1);
    expect(info[0]).toContain("未检测到 dsh 运行时（可选");
    expect(info[0]).not.toContain("不可达");
  });

  test("显式配置过、命令找不到：WARN 报真问题（不再降级成握手失败）", async () => {
    let spawnCalls = 0;
    const registry = new AgentRuntimeRegistry({
      dataRoot: dir,
      entries: [{ name: "my-agent", command: MISSING, args: ["acp"], enabled: true }],
      probe: async () => {
        spawnCalls += 1;
        throw new Error("不应该 spawn：命令都不在 PATH 里");
      },
    });

    const card = await registry.probe("my-agent");

    expect(spawnCalls).toBe(0);
    expect(card.probeErrorCode).toBe("command_not_found");
    expect(card.probeError).toContain("运行时不可用");
    expect(card.probeError).toContain("绝对路径");
    expect(captured.logs.error).toEqual([]);
    const warn = captured.logs.warn.filter((line) => line.includes("[agent-runtimes]"));
    expect(warn.length).toBe(1);
    expect(warn[0]).toContain("my-agent");
    expect(warn[0]).toContain("command_not_found");
  });

  test("用户改过连接参数后 optional 被清掉（之后失败按真故障报）", async () => {
    const registry = new AgentRuntimeRegistry({
      dataRoot: dir,
      entries: [{ name: "dsh", command: MISSING, args: ["acp"], enabled: true, optional: true }],
      probe: async () => {
        throw new Error("不该被调用");
      },
    });
    expect(registry.get("dsh")?.optional).toBe(true);

    registry.update("dsh", { command: process.execPath });

    expect(registry.get("dsh")?.optional).toBeUndefined();
  });

  test("老 runtimes.json（没有 optional 字段）升级后自动补标记", async () => {
    // 模拟老版本落盘：默认条目已写进 json，但没有 optional
    writeFileSync(
      join(dir, "runtimes.json"),
      JSON.stringify({
        runtimes: [
          { name: "kimi", command: "kimi", args: ["acp"], enabled: true },
          { name: "mine", command: "my-agent", args: ["acp"], enabled: true },
        ],
      }),
      "utf-8",
    );
    const registry = new AgentRuntimeRegistry({
      dataRoot: dir,
      probe: async () => {
        throw new Error("不该被调用");
      },
    });

    expect(registry.get("kimi")?.optional).toBe(true);
    // 用户自己加的条目不会被误标成「可选」
    expect(registry.get("mine")?.optional).toBeUndefined();
  });

  test("命令在但起不来：handshake 失败只留一条 WARN，且保留原始原因", async () => {
    const registry = new AgentRuntimeRegistry({
      dataRoot: dir,
      entries: [
        {
          name: "broken",
          command: process.execPath,
          // 立刻退出的进程：能 spawn，但不可能完成 ACP initialize 握手
          args: ["--version"],
          enabled: true,
        } satisfies RuntimeEntry,
      ],
      probeTimeoutMs: 8_000,
    });

    const card = await registry.probe("broken");

    expect(card.probeStatus).toBe("unreachable");
    expect(card.probeErrorCode === "handshake_failed" || card.probeErrorCode === "spawn_failed").toBe(
      true,
    );
    expect(captured.logs.error).toEqual([]);
    const warn = captured.logs.warn.filter((line) => line.includes("[agent-runtimes]"));
    expect(warn.length).toBe(1);
    expect(warn[0]).toContain("broken");
  });

  test("AcpClient 把 spawn 原因带进错误信息 → classify 能分出 command_not_found", async () => {
    const driver = createRuntimeDriver(
      { name: "missing", command: MISSING, protocol: "acp" },
      { cwd: dir, requestTimeoutMs: 3_000, promptTimeoutMs: 3_000 },
    );
    let caught: unknown;
    try {
      await driver.initialize();
    } catch (err) {
      caught = err;
    } finally {
      await driver.close(200).catch(() => undefined);
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    // 关键：不能只剩「ACP 目标不可用（进程已退出）」，否则会被归成 handshake_failed
    expect(message).toContain("ACP 目标不可用");
    expect(classifyProbeError(caught).code).toBe("command_not_found");
    expect(classifyProbeError(caught).message).toContain("绝对路径");
  });
});
