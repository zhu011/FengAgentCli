/**
 * @fengagent/server — 批次（P3-3a 团队并行）测试
 *
 * 覆盖（docs/TEAM-PARALLEL.md P3-3a 范围：队长拆、all 汇合、失败换人、上限 8、TTL）：
 * 1. `dispatchBatch` 建批次 + 成员任务并行派发；运行树三层（队长根 → 批次节点 →
 *    成员节点），成员 run 的 parentRunId = 批次 id；同批内 busy 成员进 rejected；
 * 2. 全部成员终态 → 批次 completed；进度读模型 done/total/failed；
 * 3. 失败成员 + onMemberFailure=retry → 换空闲成员重派（reassignmentCount 递增，
 *    转派链 = 同批新任务）；换人耗尽 → 批次 partial；
 * 4. 并发上限：batchMax=2 时第 3 个成员停 pending，槽空出后泵补派；
 * 5. 取消批次：未终态成员 cancelled、批次 cancelled（已完成结果保留）；
 * 6. 幂等：同队长任务 + 同标题 10s 内重复 → 同一 batchId；
 * 7. TTL：终态批次 + 成员任务/run 一起删，running 批次不清。
 *
 * 不 spawn 子进程（FakeTasks），真端到端由 squads-smoke / batch e2e 覆盖。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRegistry, SquadStore } from "@fengagent/agent";
import type { AgentTaskRecord } from "@fengagent/agent";
import { SquadService } from "../squad-service.ts";
import type { AgentTaskDto, AgentTaskService as AgentTaskServiceType } from "../agent-task-service.ts";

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

/** 假执行服务：记录派发、可手动结算终态（含 cancel） */
class FakeTasks {
  private readonly tasks = new Map<string, AgentTaskDto>();
  private readonly waiters = new Map<string, Set<(task: AgentTaskDto) => void>>();
  private readonly submitted: Array<{ agent?: string; content: string }> = [];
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
    this.submitted.push({ agent: request.agent, content: request.content });
    return dto;
  }

  getTask(id: string): AgentTaskDto | null {
    return this.tasks.get(id) ?? null;
  }

  waitForTerminal(id: string): Promise<AgentTaskDto> {
    const current = this.tasks.get(id);
    if (!current) return Promise.reject(new Error(`任务不存在: ${id}`));
    if (this.isTerminal(current.status)) return Promise.resolve(current);
    return new Promise<AgentTaskDto>((resolve) => {
      const set = this.waiters.get(id) ?? new Set<(task: AgentTaskDto) => void>();
      set.add(resolve);
      this.waiters.set(id, set);
    });
  }

  private isTerminal(status: string): boolean {
    return status === "replied" || status === "failed" || status === "cancelled";
  }

  cancel(id: string): AgentTaskDto {
    const current = this.tasks.get(id);
    if (!current) throw new Error(`任务不存在: ${id}`);
    if (this.isTerminal(current.status)) return current;
    const next: AgentTaskDto = { ...current, status: "cancelled" };
    this.tasks.set(id, next);
    for (const waiter of this.waiters.get(id) ?? []) waiter(next);
    this.waiters.delete(id);
    return next;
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

  /** 找第 n 次 submit 的执行任务 id（按提交序） */
  nth(n: number): string {
    return `at_${n}`;
  }

  get submitLog(): ReadonlyArray<{ agent?: string; content: string }> {
    return this.submitted;
  }
}

interface Fixture {
  dir: string;
  store: SquadStore;
  tasks: FakeTasks;
  squads: SquadService;
}

function makeFixture(options: { batchMax?: number; maxBatchReassignments?: number } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "feng-squad-batch-"));
  const agents = new AgentRegistry({ dataRoot: dir, workdir: dir });
  for (const id of ["leader", "coder", "writer", "tester"]) agents.create({ id, runtime: "fake" });
  const store = new SquadStore(join(dir, "sessions.db"));
  const tasks = new FakeTasks();
  const squads = new SquadService({
    store,
    agentRegistry: agents,
    tasks: tasks as unknown as AgentTaskServiceType,
    waitTimeoutMs: 5_000,
    batchMax: options.batchMax,
    ...(options.maxBatchReassignments !== undefined ? { maxBatchReassignments: options.maxBatchReassignments } : {}),
  });
  squads.createSquad({
    id: "sq_b",
    name: "批次队",
    leaderId: "leader",
    members: [
      { memberType: "agent", memberId: "coder", role: "开发" },
      { memberType: "agent", memberId: "writer", role: "文档" },
      { memberType: "agent", memberId: "tester", role: "测试" },
    ],
  });
  return { dir, store, tasks, squads };
}

/** 组一条队长任务（派批次前先建好） */
async function makeLeaderTask(f: Fixture): Promise<string> {
  const dispatched = await f.squads.dispatchTask("sq_b", {
    content: "队长任务：拆分并行开发",
    mode: "leader",
  });
  // 队长自己的执行任务立刻结算（批次挂它的任务 id 上）
  f.tasks.finish(f.tasks.nth(1), "replied", { result: "队长已拆分" });
  return dispatched.taskId;
}

describe("批次（P3-3a 团队并行）", () => {
  let f: Fixture;

  afterEach(() => {
    safeRm(f.dir);
  });

  test("三层树 + all 汇合：3 成员并行 → 全终态 → 批次 completed + 进度读模型", async () => {
    f = makeFixture();
    const leaderTaskId = await makeLeaderTask(f);

    const batch = await f.squads.dispatchBatch({
      squadId: "sq_b",
      leaderTaskId,
      assignments: [
        { memberId: "coder", content: "实现 A 模块" },
        { memberId: "writer", content: "写 A 的文档" },
        { memberId: "tester", content: "测 A 的接口" },
      ],
    });
    expect(batch.dispatched).toHaveLength(3);
    expect(batch.rejected).toHaveLength(0);

    // 运行树三层：队长根 → 批次节点（origin=batch）→ 3 个成员节点
    const runs = f.squads.listRuns("sq_b");
    const batchNode = runs.find((r) => r.id === batch.batchId);
    expect(batchNode?.origin).toBe("batch");
    expect(batchNode?.parentRunId).not.toBeNull(); // 挂队长 run 下
    const members = runs.filter((r) => r.parentRunId === batch.batchId);
    expect(members).toHaveLength(3);
    expect(members.map((m) => m.assignee).sort()).toEqual(["coder", "tester", "writer"]);

    // 全部终态 → 批次 completed（at_2/3/4 是三个成员的执行任务）
    f.tasks.finish(f.tasks.nth(2), "replied", { result: "A 完成" });
    f.tasks.finish(f.tasks.nth(3), "replied", { result: "文档完成" });
    f.tasks.finish(f.tasks.nth(4), "replied", { result: "测试完成" });
    await Bun.sleep(50); // track 是异步收口

    const progress = f.squads.batchProgress("sq_b", batch.batchId);
    expect(progress.batch.status).toBe("completed");
    expect(progress.progress).toEqual({ done: 3, total: 3, failed: 0 });
    expect(progress.members).toHaveLength(3);
  });

  test("busy 成员进 rejected，批次照常成立", async () => {
    f = makeFixture();
    const leaderTaskId = await makeLeaderTask(f);

    // 先占用 coder（在飞成员任务）
    const first = await f.squads.dispatchBatch({
      squadId: "sq_b",
      leaderTaskId,
      assignments: [{ memberId: "coder", content: "第一件事" }],
    });
    // 第二批：coder 在飞 → rejected；writer 正常
    const second = await f.squads.dispatchBatch({
      squadId: "sq_b",
      leaderTaskId,
      assignments: [
        { memberId: "coder", content: "第二件事" },
        { memberId: "writer", content: "并行文档" },
      ],
      batchTitle: "第二批（含忙成员）",
    });
    expect(second.rejected).toEqual([
      { memberId: "coder", code: "agent_busy", message: expect.stringContaining("coder") },
    ]);
    expect(second.dispatched).toHaveLength(1);
    expect(first.batchId).not.toBe(second.batchId);
  });

  test("失败换人（retry）：换空闲成员重派 + 转派链；耗尽 → partial", async () => {
    f = makeFixture({ maxBatchReassignments: 1 });
    const leaderTaskId = await makeLeaderTask(f);

    const batch = await f.squads.dispatchBatch({
      squadId: "sq_b",
      leaderTaskId,
      assignments: [
        { memberId: "coder", content: "容易失败的事" },
        { memberId: "writer", content: "稳定的事" },
      ],
      onMemberFailure: "retry",
    });
    expect(batch.dispatched).toHaveLength(2);

    // coder 失败（at_2）时 writer 还在跑（占着围栏）→ 唯一空闲非队长成员是 tester
    f.tasks.finish(f.tasks.nth(2), "failed", { error: "写崩了" });
    await Bun.sleep(50);

    // retry：换人 → tester 接手（at_4，同批新任务，reassignmentCount=1）
    const tasks = f.store.listBatchTasks(batch.batchId);
    const retried = tasks.find((t) => t.assigneeId === "tester");
    expect(retried).toBeDefined();
    expect(retried?.reassignmentCount).toBe(1);
    expect(retried?.batchId).toBe(batch.batchId);
    // 转派链：新 run 的 parentRunId = 批次 id（挂在批次节点下）
    expect(retried?.runId).toBeDefined();
    const retriedRun = f.store.getRun(retried!.runId!);
    expect(retriedRun?.parentRunId).toBe(batch.batchId);

    f.tasks.finish(f.tasks.nth(3), "replied", { result: "稳定完成" });
    f.tasks.finish(f.tasks.nth(4), "replied", { result: "tester 救场完成" });
    await Bun.sleep(50);
    // 重试链语义：换人后活干完了，但原始失败任务留在批次里（转派链可见）→
    // 批次收敛 partial（失败 1 已被 tester 救场），progress.failed=1 如实反映
    const progress = f.squads.batchProgress("sq_b", batch.batchId);
    expect(progress.batch.status).toBe("partial");
    expect(progress.progress).toEqual({ done: 3, total: 3, failed: 1 });
  });

  test("并发上限：batchMax=2 → 第 3 个 pending，槽空出后泵补派", async () => {
    f = makeFixture({ batchMax: 2 });
    const leaderTaskId = await makeLeaderTask(f);

    const batch = await f.squads.dispatchBatch({
      squadId: "sq_b",
      leaderTaskId,
      assignments: [
        { memberId: "coder", content: "并行 1" },
        { memberId: "writer", content: "并行 2" },
        { memberId: "tester", content: "并行 3" },
      ],
    });
    expect(batch.dispatched).toHaveLength(2);
    expect(batch.rejected).toHaveLength(0); // tester 排队（不是忙）

    // tester 的任务停在 pending（无 run）
    const tasks0 = f.store.listBatchTasks(batch.batchId);
    const queued = tasks0.find((t) => t.assigneeId === "tester");
    expect(queued?.status).toBe("pending");
    expect(queued?.runId).toBeUndefined();

    // coder 完成 → 槽空出 → 泵把 tester 派出去
    f.tasks.finish(f.tasks.nth(2), "replied", { result: "并行 1 完成" });
    await Bun.sleep(50);
    const tasks1 = f.store.listBatchTasks(batch.batchId);
    const pumped = tasks1.find((t) => t.assigneeId === "tester");
    expect(pumped?.status).toBe("running");
    expect(pumped?.runId).toBeDefined();

    f.tasks.finish(f.tasks.nth(3), "replied", { result: "并行 2 完成" });
    f.tasks.finish(f.tasks.nth(4), "replied", { result: "并行 3 完成" });
    await Bun.sleep(50);
    expect(f.squads.batchProgress("sq_b", batch.batchId).batch.status).toBe("completed");
  });

  test("取消批次：未终态成员 cancelled，批次 cancelled", async () => {
    f = makeFixture();
    const leaderTaskId = await makeLeaderTask(f);
    const batch = await f.squads.dispatchBatch({
      squadId: "sq_b",
      leaderTaskId,
      assignments: [
        { memberId: "coder", content: "会被取消的活" },
        { memberId: "writer", content: "先完成的活" },
      ],
    });
    f.tasks.finish(f.tasks.nth(3), "replied", { result: "先完成了" });
    const cancelled = await f.squads.cancelBatch("sq_b", batch.batchId);
    expect(cancelled.batch.status).toBe("cancelled");
    await Bun.sleep(50);
    const progress = f.squads.batchProgress("sq_b", batch.batchId);
    expect(progress.batch.status).toBe("cancelled");
    // 已完成的成员保留，未终态的取消
    expect(progress.members.find((m) => m.memberId === "writer")?.status).toBe("completed");
    expect(progress.members.find((m) => m.memberId === "coder")?.status).toBe("cancelled");
  });

  test("幂等：同队长任务 + 同标题 10s 内 → 同一 batchId", async () => {
    f = makeFixture();
    const leaderTaskId = await makeLeaderTask(f);
    const assignments = [
      { memberId: "coder", content: "实现 X" },
      { memberId: "writer", content: "写 X 文档" },
    ];
    const a = await f.squads.dispatchBatch({ squadId: "sq_b", leaderTaskId, assignments });
    const b = await f.squads.dispatchBatch({ squadId: "sq_b", leaderTaskId, assignments });
    expect(b.batchId).toBe(a.batchId);
  });

  test("TTL：终态批次连成员任务/run 一起删，running 不清", async () => {
    f = makeFixture();
    const leaderTaskId = await makeLeaderTask(f);
    const done = await f.squads.dispatchBatch({
      squadId: "sq_b",
      leaderTaskId,
      assignments: [{ memberId: "coder", content: "快活" }],
    });
    f.tasks.finish(f.tasks.nth(2), "replied", { result: "完成" });
    await Bun.sleep(50);
    expect(f.squads.batchProgress("sq_b", done.batchId).batch.status).toBe("completed");

    const running = await f.squads.dispatchBatch({
      squadId: "sq_b",
      leaderTaskId,
      assignments: [{ memberId: "writer", content: "慢活" }],
      batchTitle: "慢活批次（保持 running）",
    });

    const removed = f.store.deleteTerminalBatchesBefore(Date.now() + 1_000);
    expect(removed).toContain(done.batchId);
    expect(removed).not.toContain(running.batchId);
    expect(f.store.getBatch(done.batchId)).toBeUndefined();
    expect(f.store.listBatchTasks(done.batchId)).toHaveLength(0);
    expect(f.store.getBatch(running.batchId)?.status).toBe("running");
  });

  test("入参校验：空 assignments / 非成员 / 非队长任务", async () => {
    f = makeFixture();
    const leaderTaskId = await makeLeaderTask(f);
    await expect(
      f.squads.dispatchBatch({ squadId: "sq_b", leaderTaskId, assignments: [] }),
    ).rejects.toThrow("assignments 不能为空");
    await expect(
      f.squads.dispatchBatch({
        squadId: "sq_b",
        leaderTaskId,
        assignments: [{ memberId: "stranger", content: "不在队里" }],
      }),
    ).rejects.toThrow("成员不在小队里");
    await expect(
      f.squads.dispatchBatch({
        squadId: "sq_b",
        leaderTaskId: "sqt_nonexistent",
        assignments: [{ memberId: "coder", content: "任意" }],
      }),
    ).rejects.toThrow("队长任务不存在");
  });
});
