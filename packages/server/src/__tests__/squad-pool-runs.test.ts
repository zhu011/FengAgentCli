/**
 * @fengagent/server — 池任务进小队运行树（P3-3）测试
 *
 * 覆盖：
 * 1. `recordPoolClaim` 建**根节点**（`origin=pool`、`parentRunId=null`、assignee=认领人），
 *    幂等（同一 agentTaskId 重复登记不重复插）；
 * 2. 执行终态 → 节点收口 completed；
 * 3. 租约退回 → 节点 cancelled，迟到的执行终态不会覆盖；
 * 4. 队长/成员节点来源仍是 leader / member；
 * 5. 认领路径真的会调 `onClaimed`（AgentTaskService ↔ SquadService 的接线）；
 * 6. 全局池（`poolScope` 空）不进任何小队运行树。
 *
 * 这里**不 spawn 子进程**：本机沙箱禁止 uv_spawn，端到端派发由
 * `agent-task-pool.test.ts`（fake ACP runtime）在常规 CI/开发机覆盖；本文件只验
 * 「运行树写入与收口」这段纯逻辑 + 接线。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRegistry, SquadStore } from "@fengagent/agent";
import type { AgentTaskRecord } from "@fengagent/agent";
import { AgentTaskService } from "../agent-task-service.ts";
import type { AgentTaskDto, AgentTaskService as AgentTaskServiceType } from "../agent-task-service.ts";
import { AgentRuntimeRegistry } from "../agent-runtimes.ts";
import { SquadService } from "../squad-service.ts";

/** Windows 上子进程 cwd 会占住目录句柄：删不掉也不算失败（清理不是断言） */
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

/** 假执行服务：记录派发、可手动结算终态（SquadService 只用这几个方法） */
class FakeTasks {
  private readonly tasks = new Map<string, AgentTaskDto>();
  private readonly waiters = new Map<string, Set<(task: AgentTaskDto) => void>>();
  private seq = 0;

  async submit(request: { agent?: string; runtime?: string; content: string }): Promise<AgentTaskDto> {
    const id = `at_${++this.seq}`;
    const dto: AgentTaskDto = {
      id,
      fromSession: "",
      runtime: request.runtime ?? "fake",
      ...(request.agent === undefined ? {} : { agentId: request.agent }),
      status: "running",
      content: request.content,
      createdAt: new Date().toISOString(),
    };
    this.tasks.set(id, dto);
    return dto;
  }

  getTask(id: string): AgentTaskDto | null {
    return this.tasks.get(id) ?? null;
  }

  /** 预置一条「正在跑」的任务（模拟认领后已派发的执行任务） */
  seed(id: string): void {
    this.tasks.set(id, {
      id,
      fromSession: "",
      runtime: "fake",
      status: "running",
      content: `seeded ${id}`,
      createdAt: new Date().toISOString(),
    });
  }

  waitForTerminal(id: string): Promise<AgentTaskDto> {
    const current = this.tasks.get(id);
    if (!current) return Promise.reject(new Error(`任务不存在: ${id}`));
    if (current.status === "replied" || current.status === "failed") return Promise.resolve(current);
    return new Promise<AgentTaskDto>((resolve) => {
      const set = this.waiters.get(id) ?? new Set<(task: AgentTaskDto) => void>();
      set.add(resolve);
      this.waiters.set(id, set);
    });
  }

  /** 结算一条执行任务（模拟成员跑完/跑挂） */
  finish(id: string, status: "replied" | "failed", patch: { result?: string; error?: string } = {}): void {
    const current = this.tasks.get(id);
    if (!current) throw new Error(`任务不存在: ${id}`);
    const next: AgentTaskDto = { ...current, status, ...patch };
    this.tasks.set(id, next);
    for (const waiter of this.waiters.get(id) ?? []) waiter(next);
    this.waiters.delete(id);
  }
}

interface Fixture {
  dir: string;
  store: SquadStore;
  tasks: FakeTasks;
  squads: SquadService;
  agents: AgentRegistry;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "feng-squad-pool-"));
  const agents = new AgentRegistry({ dataRoot: dir, workdir: dir });
  for (const id of ["leader", "coder", "writer"]) agents.create({ id, runtime: "fake" });
  const store = new SquadStore(join(dir, "sessions.db"));
  const tasks = new FakeTasks();
  const squads = new SquadService({
    store,
    agentRegistry: agents,
    tasks: tasks as unknown as AgentTaskServiceType,
    waitTimeoutMs: 5_000,
  });
  squads.createSquad({
    id: "sq_pool",
    name: "池子队",
    leaderId: "leader",
    members: [
      { memberType: "agent", memberId: "coder", role: "开发" },
      { memberType: "agent", memberId: "writer", role: "文档" },
    ],
  });
  return { dir, store, tasks, squads, agents };
}

/** 组一条池任务记录（只填运行树用得到的字段） */
function poolTask(patch: Partial<AgentTaskRecord> = {}): AgentTaskRecord {
  return {
    id: "at_pool_1",
    runtime: "fake",
    content: "池任务：写一段运行树说明",
    fromSession: "",
    cwd: "",
    status: "dispatched",
    claimPolicy: "pool",
    poolScope: "sq_pool",
    agentId: "writer",
    createdAt: Date.now(),
    ...patch,
  } as AgentTaskRecord;
}

describe("池任务进小队运行树 — P3-3", () => {
  let f: Fixture;

  afterEach(() => {
    safeRm(f.dir);
  });

  test("认领登记建根节点（origin=pool）；幂等；终态收口 completed", async () => {
    f = makeFixture();
    f.tasks.seed("at_pool_1");
    f.squads.recordPoolClaim(poolTask());

    const node = f.squads.listRuns("sq_pool").find((item) => item.agentTaskId === "at_pool_1");
    expect(node).toBeDefined();
    expect(node!.origin).toBe("pool");
    expect(node!.parentRunId).toBeNull();
    expect(node!.assignee).toBe("writer");
    expect(node!.status).toBe("running");

    // 幂等：重复登记不新增节点
    f.squads.recordPoolClaim(poolTask());
    expect(f.squads.listRuns("sq_pool").filter((item) => item.agentTaskId === "at_pool_1")).toHaveLength(1);

    // 执行终态 → 节点 completed
    f.tasks.finish("at_pool_1", "replied", { result: "写完了" });
    await Bun.sleep(20);
    const done = f.squads.listRuns("sq_pool").find((item) => item.agentTaskId === "at_pool_1");
    expect(done!.status).toBe("completed");
  });

  test("租约退回 → 节点 cancelled；迟到的执行终态不会覆盖", async () => {
    f = makeFixture();
    f.tasks.seed("at_pool_2");
    f.squads.recordPoolClaim(poolTask({ id: "at_pool_2" }));
    f.squads.closePoolTask("at_pool_2", "租约过期，已退回任务池");

    const cancelled = f.squads.listRuns("sq_pool").find((item) => item.agentTaskId === "at_pool_2");
    expect(cancelled!.status).toBe("cancelled");

    f.tasks.finish("at_pool_2", "replied");
    await Bun.sleep(20);
    const after = f.squads.listRuns("sq_pool").find((item) => item.agentTaskId === "at_pool_2");
    expect(after!.status).toBe("cancelled");
  });

  test("队长/成员节点来源不变；全局池不进任何小队", async () => {
    f = makeFixture();
    const dispatched = await f.squads.dispatchTask("sq_pool", { content: "队长：拆一下任务" });
    const leaderNode = f.squads.listRuns("sq_pool").find((item) => item.id === dispatched.runId);
    expect(leaderNode!.origin).toBe("leader");
    expect(leaderNode!.parentRunId).toBeNull();

    const child = await f.squads.dispatchToMember({
      squadId: "sq_pool",
      leaderTaskId: dispatched.taskId,
      memberId: "coder",
      content: "成员：写实现",
    });
    const memberNode = f.squads.listRuns("sq_pool").find((item) => item.id === child.runId);
    expect(memberNode!.origin).toBe("member");
    expect(memberNode!.parentRunId).toBe(dispatched.runId);

    const before = f.squads.listRuns("sq_pool").length;
    f.squads.recordPoolClaim(poolTask({ id: "at_global", poolScope: undefined }));
    expect(f.squads.listRuns("sq_pool").length).toBe(before);
  });

  test("认领路径真的会调 onClaimed（AgentTaskService ↔ SquadService 接线）", async () => {
    f = makeFixture();
    const registry = new AgentRuntimeRegistry({
      dataRoot: f.dir,
      entries: [{ name: "fake", command: "bun", args: [], enabled: true }],
    });
    let claimed: AgentTaskRecord | null = null;
    const service = new AgentTaskService({
      dataRoot: f.dir,
      registry,
      agentRegistry: f.agents,
      autoProbe: false,
      recoverOnStart: false,
      pool: {
        sweepIntervalMs: 0,
        scope: {
          hasSquad: (squadId) => f.store.getSquad(squadId) !== undefined,
          hasAgentMember: (squadId, agentId) => f.store.hasAgentMember(squadId, agentId),
          skillsFor: () => [],
          onClaimed: (task) => {
            claimed = task;
            f.squads.recordPoolClaim(task);
          },
          onRequeued: (taskId, reason) => f.squads.closePoolTask(taskId, reason),
        },
      },
    });
    // 不真 spawn：认领后的派发在沙箱里会被拒，这里只验「认领 → 运行树」这一段
    (service as unknown as { startDispatch: () => void }).startDispatch = () => {};

    const pooled = await service.submit({
      content: "池任务：接力测试",
      claimPolicy: "pool",
      poolScope: "sq_pool",
      runtime: "fake",
    });
    const result = service.claimTask(pooled.id, "writer");
    expect(result.ok).toBe(true);
    expect(claimed).not.toBeNull();
    expect(claimed!.agentId).toBe("writer");

    const node = f.squads.listRuns("sq_pool").find((item) => item.agentTaskId === pooled.id);
    expect(node).toBeDefined();
    expect(node!.origin).toBe("pool");
    await service.close();
  });
});
