/**
 * @fengagent/tools — `dispatch_tasks` 内置工具（批量派发，P3-3a）
 *
 * 小队队长用它把**可拆分的任务**一次并行派给多个成员：
 *   `[{ agent: "coder", task: "实现 A" }, { agent: "writer", task: "写文档" }]`
 * → 服务端建批次（`squad_batch`）+ 逐成员建任务并行派发，**建完即返回**
 * （`rejected` 是忙/派不出去的名单，不判整批失败）；全部成员终态后
 * 队长会被唤醒收一轮汇总（join=all 汇合）。
 *
 * 与 `dispatch_task` 的关系：单条版保留（兼容 P2）；批量版只在「队长 +
 * briefing 给了 squad/leader_task」的场景有意义。工具本身不碰进程/协议，
 * 真正的批次编排由 `@fengagent/server` 的 `SquadService.dispatchBatch` 注入
 * （`createDispatchTasksTool(handler)`），tools 包不反向依赖 server。
 */

import { z } from "zod";
import type { ToolDefinition, ToolResult } from "@fengagent/core/tool";

/** 单条分配（成员 + 任务文本） */
export interface BatchAssignmentRequest {
  /** 目标成员（智能体 id，必须在小队里） */
  memberId: string;
  /** 交给它的自包含任务文本 */
  content: string;
}

/** 批量派发请求（工具入参 → 服务层） */
export interface DispatchTasksRequest {
  squadId: string;
  leaderTaskId: string;
  assignments: BatchAssignmentRequest[];
  /** 成员失败策略：report（默认）/ retry（换人重试）/ skip */
  onMemberFailure?: "report" | "retry" | "skip";
  /** 批次标题（缺省取第一条正文首行） */
  batchTitle?: string;
}

/** 批量派发结果（服务层 → 工具结果） */
export interface DispatchTasksOutcome {
  batchId: string;
  title: string;
  status: string;
  dispatched: Array<{ memberId: string; taskId: string }>;
  rejected: Array<{ memberId: string; code: string; message: string }>;
}

/** 服务层注入的批次派发实现 */
export type DispatchTasksHandler = (
  input: DispatchTasksRequest,
  context: { sessionId: string; workdir: string },
) => Promise<DispatchTasksOutcome>;

/** 工具入参 schema */
const dispatchTasksSchema = z.object({
  squad: z.string().min(1).describe("小队 id（briefing 里给了）"),
  leader_task: z.string().min(1).describe("你的队长任务 id（briefing 里给了，批次挂它下面）"),
  assignments: z
    .array(
      z.object({
        agent: z.string().min(1).describe("成员的智能体 id（roster 里选）"),
        task: z.string().min(1).describe("交给该成员的自包含任务文本"),
      }),
    )
    .min(1)
    .max(32)
    .describe("成员分配清单：每个成员一条独立子任务（可拆分的任务才并行）"),
  on_member_failure: z
    .enum(["report", "retry", "skip"])
    .optional()
    .describe("成员失败策略：report=只汇报（默认）；retry=换空闲成员重试；skip=视为完成"),
  batch_title: z.string().min(1).optional().describe("批次标题（缺省取第一条任务首行）"),
});

/** 工具入参类型 */
export type DispatchTasksInput = z.infer<typeof dispatchTasksSchema>;

/** 工具输出元数据 */
export interface DispatchTasksMetadata {
  batchId: string;
  dispatched: number;
  rejected: number;
}

/**
 * 创建 `dispatch_tasks` 工具（队长批量派发）。
 *
 * @param handler - 批次派发实现（生产 = `SquadService.dispatchBatch`）
 */
export function createDispatchTasksTool(
  handler: DispatchTasksHandler,
): ToolDefinition<DispatchTasksInput, DispatchTasksMetadata> {
  return {
    name: "dispatch_tasks",
    description:
      "小队队长批量派发：把**可拆分**的任务一次并行派给多个成员（各自干自己那份，" +
      "全部完成后你会被唤醒收一份汇总）。建完即返回——忙的成员进 rejected 名单（可改派），" +
      "不要自己轮询。任务文本必须自包含（成员看不到本会话上下文）。" +
      "强依赖、必须串行的任务不要用这个（用 dispatch_task 单条派）。",

    inputSchema: dispatchTasksSchema,

    async execute(input, context): Promise<ToolResult<DispatchTasksMetadata>> {
      try {
        const outcome = await handler(
          {
            squadId: input.squad,
            leaderTaskId: input.leader_task,
            assignments: input.assignments.map((a) => ({ memberId: a.agent, content: a.task })),
            ...(input.on_member_failure === undefined ? {} : { onMemberFailure: input.on_member_failure }),
            ...(input.batch_title === undefined ? {} : { batchTitle: input.batch_title }),
          },
          { sessionId: context.sessionId, workdir: context.workdir },
        );
        const lines = [`批次 ${outcome.batchId}（${outcome.title}）已建：${outcome.dispatched.length} 个成员并行在跑（join=all，全部终态后唤醒你汇总）`];
        if (outcome.rejected.length > 0) {
          lines.push(
            `被拒 ${outcome.rejected.length} 个：` +
              outcome.rejected.map((r) => `${r.memberId}（${r.code}：${r.message}）`).join("；"),
          );
        }
        return {
          content: lines.join("\n"),
          isError: false,
          metadata: {
            batchId: outcome.batchId,
            dispatched: outcome.dispatched.length,
            rejected: outcome.rejected.length,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: `批量派发失败：${message}`,
          isError: true,
          metadata: { batchId: "", dispatched: 0, rejected: 0 },
        };
      }
    },

    // 批量派发同样是「对 agent 之外的可见效果」：进副作用台账，未决时不静默重放
    sideEffect: () => "non-idempotent",
    isConcurrencySafe: () => true,
    renderUse: (input) =>
      `dispatch_tasks(${input.assignments.map((a) => a.agent).join(",")}) → ${input.assignments.length} 条并行`,
    renderResult: (result) =>
      result.isError || result.metadata === undefined
        ? "批量派发失败"
        : `批次已建（${result.metadata.dispatched} 派出 / ${result.metadata.rejected} 被拒）`,
  };
}
