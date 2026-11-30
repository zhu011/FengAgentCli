/**
 * #5「团队可选」——运行时探测改成**按需（懒）**。
 *
 * 起因：旧实现 `AgentTaskService` 构造时就 `probeAll()`，纯对话用户每次启动都会被
 * spawn 一遍 fengagent / dsh / kimi / claude（#4 只是把日志降噪了，探测本身还在）。
 * 现在的口径：
 *
 * 1. **启动不探测**：构造服务后一个 runtime 都不 spawn，卡片是 `unprobed`（灰态，不是报错）；
 * 2. **进团队页才探测**：前端请求运行时状态才触发 —— 前端在团队 / 智能体 / 运行时页
 *    挂载时调 `POST /api/runtimes/probe`（等结果），`GET /api/runtimes` 也兜底触发一次
 *    懒探测（后台探）；纯对话路径（`GET /api/agent-tasks`）不碰探测；
 * 3. 重复进页 / 并发请求合并成一次 spawn（新鲜期内直接回缓存）；
 * 4. 显式刷新（`?probe=1` / 「重新探测」）不受新鲜期限制，且**等服务探测完**再回。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentTaskService } from "../agent-task-service.ts";
import { AgentRuntimeRegistry } from "../agent-runtimes.ts";
import { createAgentTaskRoutes, createRuntimeRoutes } from "../routes/agent-tasks.ts";

/** 探测成功的固定结果 */
function okProbe(): {
  agentName: string;
  agentVersion: string;
  capabilities: { resume: boolean; loadSession: boolean; image: boolean };
  probedAt: string;
} {
  return {
    agentName: "fake",
    agentVersion: "1.0.0",
    capabilities: { resume: false, loadSession: false, image: false },
    probedAt: new Date().toISOString(),
  };
}

/** Windows 上子进程/句柄可能短暂占住目录：删不掉也不算测试失败 */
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

interface Harness {
  service: AgentTaskService;
  registry: AgentRuntimeRegistry;
  /** 探测器被调用次数（= 真的 spawn 了几次） */
  calls: () => number;
  root: string;
}

/**
 * 造一个「一个可用 runtime + 计数探针」的服务。
 *
 * @param probeFreshMs - 新鲜期（测试默认 60s，合并/去重用例自己传 0）
 */
function makeHarness(probeFreshMs = 60_000): Harness {
  const root = mkdtempSync(join(tmpdir(), "feng-probe-lazy-"));
  const dataRoot = join(root, "data");
  mkdirSync(dataRoot, { recursive: true });
  let probeCalls = 0;
  const registry = new AgentRuntimeRegistry({
    dataRoot,
    entries: [{ name: "fake", command: process.execPath, args: ["acp"], enabled: true }],
    probeFreshMs,
    probe: async () => {
      probeCalls += 1;
      // 留一点在飞窗口，便于验证并发请求合并
      await Bun.sleep(20);
      return okProbe();
    },
  });
  const service = new AgentTaskService({
    dataRoot,
    registry,
    defaultCwd: join(root, "work"),
    recoverOnStart: false,
    pool: { sweepIntervalMs: 0 },
  });
  return { service, registry, calls: () => probeCalls, root };
}

describe("#5 探测懒加载：启动不探测，进团队页才探测", () => {
  let harness: Harness | undefined;

  afterEach(async () => {
    await harness?.service.close();
    if (harness !== undefined) safeRm(harness.root);
    harness = undefined;
  });

  test("启动不探测任何 runtime：0 次 spawn，卡片是 unprobed 灰态", async () => {
    harness = makeHarness();

    // 给后台任何「顺手探测」留出机会：启动路径必须一次都不探
    await Bun.sleep(30);
    expect(harness.calls()).toBe(0);

    const cards = harness.service.listRuntimes();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.probeStatus).toBe("unprobed");
    // 灰态不是报错：不该带 probeError / probeErrorCode
    expect(cards[0]!.probeError).toBeUndefined();
    expect(cards[0]!.probeErrorCode).toBeUndefined();
  });

  test("请求运行时状态（进团队页）才触发探测，探完卡片变 ok", async () => {
    harness = makeHarness();
    const routes = createRuntimeRoutes(harness.service);

    const res = await routes.request("/");
    expect(res.status).toBe(200);
    // 首屏不阻塞：立刻拿到（此时可能还没探完），探测在后台跑
    const first = (await res.json()) as Array<{ probeStatus: string }>;
    expect(first).toHaveLength(1);

    await harness.registry.whenProbesSettled();
    expect(harness.calls()).toBe(1);
    expect(harness.service.listRuntimes()[0]!.probeStatus).toBe("ok");
    expect(harness.service.listRuntimes()[0]!.agentName).toBe("fake");
  });

  test("前端触发口 POST /probe：等探测结果；与 GET 懒探测并发只 spawn 一次", async () => {
    harness = makeHarness();
    const routes = createRuntimeRoutes(harness.service);

    // TeamsPage 挂载时：health-check 的 GET 懒探测 + 显式 POST /probe 会同时到，
    // 复用同一轮在飞探测（否则一次进页 spawn 两遍）。
    const [getRes, probeRes] = await Promise.all([
      routes.request("/"),
      routes.request("/probe", { method: "POST" }),
    ]);
    expect(getRes.status).toBe(200);
    expect(probeRes.status).toBe(200);
    expect(harness.calls()).toBe(1);

    // POST /probe 是「等结果」语义：响应回来时卡片已是 ok
    const cards = (await probeRes.json()) as Array<{ probeStatus: string }>;
    expect(cards[0]!.probeStatus).toBe("ok");
    await harness.registry.whenProbesSettled();
    expect(harness.calls()).toBe(1);
  });

  test("纯对话 / 只读快照不触发探测", async () => {
    harness = makeHarness();
    const routes = createRuntimeRoutes(harness.service);
    const taskRoutes = createAgentTaskRoutes(harness.service);

    // chat 页从不请求 /api/runtimes；它这条路径（任务列表）必须完全不碰探测
    const tasksRes = await taskRoutes.request("/");
    expect(tasksRes.status).toBe(200);

    // 只读快照（?cached=1）同样不触发
    const cachedRes = await routes.request("/?cached=1");
    expect(cachedRes.status).toBe(200);
    const cached = (await cachedRes.json()) as Array<{ probeStatus: string }>;
    expect(cached[0]!.probeStatus).toBe("unprobed");

    await Bun.sleep(30);
    expect(harness.calls()).toBe(0);
  });

  test("新鲜期内重复进页 / 并发请求合并成一次 spawn", async () => {
    harness = makeHarness(60_000);
    const routes = createRuntimeRoutes(harness.service);

    // 两个并发请求：复用同一个在飞探测
    await Promise.all([routes.request("/"), routes.request("/")]);
    await harness.registry.whenProbesSettled();
    expect(harness.calls()).toBe(1);

    // 新鲜期内再进页：直接回缓存，不再 spawn
    const again = await routes.request("/");
    expect(again.status).toBe(200);
    await harness.registry.whenProbesSettled();
    expect(harness.calls()).toBe(1);
  });

  test("?probe=1 显式刷新：不受新鲜期限制，且等探测完成再回", async () => {
    harness = makeHarness(60_000);
    const routes = createRuntimeRoutes(harness.service);

    await routes.request("/");
    await harness.registry.whenProbesSettled();
    expect(harness.calls()).toBe(1);

    const refreshed = await routes.request("/?probe=1");
    expect(refreshed.status).toBe(200);
    // 显式刷新是「等结果」语义：响应回来时已经探完
    expect(harness.calls()).toBe(2);
    const cards = (await refreshed.json()) as Array<{ probeStatus: string }>;
    expect(cards[0]!.probeStatus).toBe("ok");
  });
});
