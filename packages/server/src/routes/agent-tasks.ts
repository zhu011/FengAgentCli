/**
 * @fengagent/server — Agents 外派面板路由（P2 契约）
 *
 * 与 WebUI `packages/web-ui/src/api/client.ts`（P3 已冻结）逐条对齐：
 *
 * | 方法 | 路径 | 作用 |
 * |---|---|---|
 * | GET | `/api/runtimes` | runtime 卡片数组（默认按需探测：回缓存 + 后台真探；`?probe=1` 等探测结果；`?cached=1` 只读缓存） |
 * | GET | `/api/runtimes/available` | 注册表 ∪ 本机 PATH 发现（只扫 PATH，**零 spawn**；`?refresh=1` 绕过发现缓存）——前端绑定下拉 / 「添加 runtime」用；字段：`source/registered/installed/supported/status` |
 * | GET | `/api/runtimes/protocols` | 表单可选的启动协议（+ 已知但未实现的） |
 * | POST | `/api/runtimes` | 新增 runtime（`{name,command,args?,protocol?,env?,enabled?}`；`probe=true` 先探测） |
 * | PATCH | `/api/runtimes/:name` | 编辑 runtime（只改 body 里出现的字段） |
 * | DELETE | `/api/runtimes/:name` | 删除 runtime |
 * | POST | `/api/runtimes/:name/enabled` | 启停 |
 * | POST | `/api/runtimes/:name/probe` | 探测单个 |
 * | POST | `/api/runtimes/probe` | 显式探测全部 |
 * | POST | `/api/runtimes/probe-candidate` | 表单「探测验证」（不落盘） |
 * | GET | `/api/agent-tasks` | `{tasks, nextCursor?, runtimes}`（`status`/`runtime`/`limit`/`cursor`）；`?claimable=1[&squad=]` → `ClaimableTaskDto[]`；`?pool=1[&squad=]` → `PoolTaskDto[]`（P3-1） |
 * | POST | `/api/agent-tasks` | 建任务并派发 → task；`claimPolicy=pool` 时只进池、不派发（P3-1） |
 * | POST | `/api/agent-tasks/:id/claim` | 原子认领池任务 `{agent}` → `{ok,status,leaseExpiresAt,task}`；输家 409（P3-1） |
 * | GET | `/api/agent-tasks/:id` | `{task, events}` |
 * | POST | `/api/agent-tasks/:id/cancel` | 取消（终态 409） |
 * | POST | `/api/agent-tasks/:id/retry` | 重试（新 attempt，事件留痕） |
 * | GET | `/api/agent-tasks/:id/stream` | SSE：snapshot → 事件回放（`?after=<seq>`）→ 实时 chunk |
 *
 * SSE 断线重连用 `?after=<seq>`（也接受 `Last-Event-ID`）：重连只补发 `seq` 之后的事件，
 * 不重复渲染历史时间线。
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { AgentTaskStatus } from "@fengagent/agent";
import { isTerminalTaskStatus } from "@fengagent/agent";
import { createLogger } from "@fengagent/shared";
import type { AgentTaskService, AgentTaskStreamEvent } from "../agent-task-service.ts";
import { TaskClaimError } from "../agent-task-service.ts";
import {
  KNOWN_AGENT_PROTOCOLS,
  RuntimeRegistryError,
  SUPPORTED_PROTOCOLS,
} from "../agent-runtimes.ts";
import type { RuntimeEntryInput } from "../agent-runtimes.ts";
import { AgentRuntimeBindingError } from "../agent-runtime-binding.ts";

const log = createLogger("agent-task-routes");

/** 合法状态枚举（请求参数校验用） */
const STATUSES: readonly AgentTaskStatus[] = [
  "created",
  "claimed",
  "dispatched",
  "running",
  "replied",
  "failed",
  "cancelled",
  "expired",
];

/** 简单事件队列（SSE writer 顺序写出；订阅回调只入队 + 唤醒） */
function createFrameQueue() {
  const pending: AgentTaskStreamEvent[] = [];
  let waiter: (() => void) | null = null;

  const push = (frame: AgentTaskStreamEvent): void => {
    pending.push(frame);
    const w = waiter;
    waiter = null;
    w?.();
  };
  const wake = (): void => {
    const w = waiter;
    waiter = null;
    w?.();
  };
  const next = (): Promise<AgentTaskStreamEvent | null> => {
    if (pending.length > 0) return Promise.resolve(pending.shift()!);
    return new Promise<AgentTaskStreamEvent | null>((resolve) => {
      waiter = () => resolve(pending.length > 0 ? pending.shift()! : null);
    });
  };
  return { push, wake, next };
}

/**
 * `/api/runtimes` 路由。
 *
 * 读：`GET /`（卡片，默认按需探测；`?probe=1` 等结果、`?cached=1` 只读缓存）、`GET /protocols`（表单可选项）。
 * 写：`POST /` 新增、`PATCH /:name` 编辑、`DELETE /:name` 删除、`POST /:name/enabled` 启停。
 * 探测：`POST /probe`（全部）、`POST /:name/probe`（单个）、`POST /probe-candidate`（表单里还没保存的配置）。
 *
 * 所有失败都回 `{error:{message,code}}`（与 `mcp-groups` 等接口同契约）：
 * `message` 是可以直接展示给人的具体原因（命令不存在 / 协议不支持 / spawn 失败 / 凭据缺失…），
 * `code` 是机器可读分类。**不允许静默失败**。
 *
 * @param service - 外派任务服务
 */
export function createRuntimeRoutes(service: AgentTaskService): Hono {
  const app = new Hono();

  /** 统一错误出口（`RuntimeRegistryError` 带 status；其余按 500） */
  const fail = (c: Context, err: unknown) => {
    const payload = toRuntimeErrorPayload(err);
    if (payload.status >= 500) {
      log.warn("runtimes", `运行时管理失败: ${payload.body.error.message}`);
    }
    return c.json(payload.body, payload.status);
  };

  // GET /protocols — 表单的协议候选（static 路由要先于 /:name 注册）
  app.get("/protocols", (c) =>
    c.json({
      supported: [...SUPPORTED_PROTOCOLS],
      known: Object.entries(KNOWN_AGENT_PROTOCOLS).map(([command, info]) => ({
        command,
        protocol: info.protocol,
        label: info.label,
      })),
      note: "dispatch 只实现了 acp 与 claude-stream-json；其它协议（如 opencode 的 run --json）会被明确拒绝。",
    }),
  );

  // GET /available — 注册表 ∪ PATH 自动发现（前端下拉 / 「添加 runtime」的数据源）
  //   只扫 PATH（statSync），**零 spawn**：版本/握手必须点「探测」（POST /:name/probe）；
  //   ?refresh=1 绕过 30s 发现缓存（刚装完 CLI 想立刻看到时用）。
  //   静态路由先于 /:name，避免被当成注册名。
  app.get("/available", (c) => {
    const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    return c.json(service.listAvailableRuntimes({ refresh }));
  });

  // GET / — runtime 卡片（探测**懒加载**：进「团队 / 智能体 / 运行时」页才走到这里）
  //   默认：立刻回缓存 + 后台按需探测一次（首屏可能是灰态「未探测」，探完由列表刷新带出）；
  //   ?probe=1：等探测跑完再回（「重新探测」按钮）；
  //   ?cached=1：只读缓存，不触发探测（纯快照）。
  app.get("/", async (c) => {
    const probe = c.req.query("probe");
    if (probe === "1" || probe === "true") {
      return c.json(await service.probeRuntimes());
    }
    if (c.req.query("cached") === "1" || probe === "0") {
      return c.json(service.listRuntimes());
    }
    return c.json(service.requestRuntimeProbe());
  });

  // POST / — 新增 runtime（body.probe=true 时先真探测，失败则不落盘）
  app.post("/", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      const list = await service.createRuntime(body as RuntimeEntryInput, {
        probe: body.probe === true,
      });
      return c.json(list, 201);
    } catch (err) {
      return fail(c, err);
    }
  });

  // POST /probe — 显式探测全部（页面「重新探测」按钮）
  app.post("/probe", async (c) => c.json(await service.probeRuntimes()));

  // POST /probe-candidate — 表单「探测验证」（不落盘，失败原因原样回）
  app.post("/probe-candidate", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return c.json(await service.probeRuntimeCandidate(body as RuntimeEntryInput));
  });

  // POST /:name/probe — 探测单个 runtime
  app.post("/:name/probe", async (c) => {
    try {
      return c.json(await service.probeRuntime(c.req.param("name")));
    } catch (err) {
      return fail(c, err);
    }
  });

  // PATCH /:name — 编辑（name 不可改；body 里没出现的字段保持原值）
  app.patch("/:name", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      return c.json(service.updateRuntime(c.req.param("name"), body as RuntimeEntryInput));
    } catch (err) {
      return fail(c, err);
    }
  });

  // DELETE /:name — 删除
  app.delete("/:name", (c) => {
    try {
      return c.json(service.deleteRuntime(c.req.param("name")));
    } catch (err) {
      return fail(c, err);
    }
  });

  // POST /:name/enabled — 启停某个 runtime（不影响历史任务）
  app.post("/:name/enabled", async (c) => {
    const name = c.req.param("name");
    const body = (await c.req.json().catch(() => ({}))) as { enabled?: unknown };
    if (typeof body.enabled !== "boolean") {
      return c.json({ error: { message: "enabled 必须是布尔值", code: "bad_request" } }, 400);
    }
    try {
      service.registry.setEnabled(name, body.enabled);
      return c.json(service.listRuntimes());
    } catch (err) {
      return fail(c, err);
    }
  });

  return app;
}

/** 错误 → HTTP 契约（`{error:{message,code}}` + 状态码） */
function toRuntimeErrorPayload(err: unknown): {
  status: 400 | 404 | 409 | 422 | 500;
  body: { error: { message: string; code: string } };
} {
  if (err instanceof RuntimeRegistryError) {
    return { status: err.status, body: err.toPayload() };
  }
  return {
    status: 500,
    body: {
      error: {
        message: err instanceof Error ? err.message : String(err),
        code: "internal_error",
      },
    },
  };
}

/**
 * `/api/agent-tasks` 路由。
 *
 * @param service - 外派任务服务
 */
export function createAgentTaskRoutes(service: AgentTaskService): Hono {
  const app = new Hono();

  // GET / — 列表 + runtime 卡片（契约：一次请求拿两屏数据）
  // 两种池视图是「平铺数组」，与既有 `{tasks,runtimes}` 契约分开，互不影响：
  //   ?claimable=1[&squad=][&agent=] → 可认领（池内 created）
  //   ?pool=1[&squad=]               → 池视图（含已被认领/租约态）
  app.get("/", (c) => {
    const squad = c.req.query("squad");
    const rawLimit = Number.parseInt(c.req.query("limit") ?? "", 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined;
    if (c.req.query("claimable") === "1") {
      const agent = c.req.query("agent");
      return c.json(
        service.listClaimableTasks({
          ...(squad === undefined || squad === "" ? {} : { squad }),
          ...(agent === undefined || agent === "" ? {} : { agent }),
          ...(limit === undefined ? {} : { limit }),
        }),
      );
    }
    if (c.req.query("pool") === "1") {
      return c.json(
        service.listPoolTasks({
          ...(squad === undefined || squad === "" ? {} : { squad }),
          ...(limit === undefined ? {} : { limit }),
        }),
      );
    }
    const rawStatus = c.req.query("status");
    const statuses =
      rawStatus === undefined || rawStatus === ""
        ? undefined
        : rawStatus
            .split(",")
            .map((s) => s.trim())
            .filter((s): s is AgentTaskStatus => (STATUSES as readonly string[]).includes(s));
    const runtime = c.req.query("runtime");
    const agentId = c.req.query("agentId");
    const groupId = c.req.query("groupId");
    const cursor = c.req.query("cursor");

    const page = service.listTasks({
      ...(statuses === undefined || statuses.length === 0 ? {} : { status: statuses }),
      ...(runtime === undefined || runtime === "" ? {} : { runtime }),
      ...(agentId === undefined || agentId === "" ? {} : { agentId }),
      ...(groupId === undefined || groupId === "" ? {} : { groupId }),
      ...(limit === undefined ? {} : { limit }),
      ...(cursor === undefined || cursor === "" ? {} : { cursor }),
    });
    return c.json({
      tasks: page.tasks,
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      runtimes: service.listRuntimes(),
    });
  });

  // POST / — 建任务并派发（`agent` 优先按绑定解析 runtime；`runtime` 保留兼容）
  //  P3-1：`claimPolicy=pool` 时只进池、不派发，且 `agent`/`runtime` 都可以不给。
  app.post("/", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const agent = typeof body.agent === "string" ? body.agent.trim() : "";
    const runtime = typeof body.runtime === "string" ? body.runtime.trim() : "";
    const content = typeof body.content === "string" ? body.content : "";
    const claimPolicy = body.claimPolicy;
    if (claimPolicy !== undefined && claimPolicy !== "assigned" && claimPolicy !== "pool") {
      return c.json({ error: "claimPolicy 只能是 assigned 或 pool" }, 400);
    }
    const toPool = claimPolicy === "pool";
    if (!toPool && agent === "" && runtime === "") {
      return c.json({ error: "agent 或 runtime 必填" }, 400);
    }
    if (content.trim() === "") return c.json({ error: "content 必填" }, 400);

    const fromSession =
      typeof body.fromSession === "string" && body.fromSession !== ""
        ? body.fromSession
        : undefined;
    const cwd = typeof body.cwd === "string" && body.cwd !== "" ? body.cwd : undefined;
    const groupId =
      typeof body.groupId === "string" && body.groupId !== "" ? body.groupId : undefined;
    const idempotencyKey =
      typeof body.idempotencyKey === "string" && body.idempotencyKey !== ""
        ? body.idempotencyKey
        : undefined;
    const poolScope =
      typeof body.poolScope === "string" && body.poolScope !== "" ? body.poolScope : undefined;
    const skillTags = Array.isArray(body.skillTags)
      ? body.skillTags.filter((tag): tag is string => typeof tag === "string" && tag !== "")
      : undefined;

    try {
      const task = await service.submit({
        ...(agent === "" ? {} : { agent }),
        ...(runtime === "" ? {} : { runtime }),
        content,
        ...(fromSession === undefined ? {} : { fromSession }),
        ...(cwd === undefined ? {} : { cwd }),
        ...(groupId === undefined ? {} : { groupId }),
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        ...(claimPolicy === undefined ? {} : { claimPolicy }),
        ...(poolScope === undefined ? {} : { poolScope }),
        ...(skillTags === undefined || skillTags.length === 0 ? {} : { skillTags }),
      });
      return c.json(task, 201);
    } catch (err) {
      if (err instanceof AgentRuntimeBindingError) {
        return c.json(err.toPayload(), err.status);
      }
      if (err instanceof TaskClaimError) {
        return c.json(err.toPayload(), err.status);
      }
      const message = err instanceof Error ? err.message : String(err);
      log.warn("create", `建任务失败: ${message}`);
      return c.json({ error: message }, 400);
    }
  });

  // POST /:id/claim — 原子认领池任务（P3-1）：条件 UPDATE 定胜负，输家 409
  app.post("/:id/claim", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const agent = typeof body.agent === "string" ? body.agent.trim() : "";
    if (agent === "") {
      return c.json({ error: { message: "agent 必填", code: "bad_request" } }, 400);
    }
    try {
      return c.json(service.claimTask(id, agent));
    } catch (err) {
      if (err instanceof TaskClaimError) {
        if (err.status >= 500) log.warn("claim", `认领失败: ${err.message}`);
        return c.json(err.toPayload(), err.status);
      }
      const message = err instanceof Error ? err.message : String(err);
      log.warn("claim", `认领异常: ${message}`);
      return c.json({ error: { message, code: "internal_error" } }, 500);
    }
  });

  // GET /:id — 详情 + 事件日志
  app.get("/:id", (c) => {
    const id = c.req.param("id");
    const task = service.getTask(id);
    if (!task) return c.json({ error: `任务不存在: ${id}` }, 404);
    return c.json({ task, events: service.listEvents(id) });
  });

  // POST /:id/cancel — 取消（终态 409）
  app.post("/:id/cancel", (c) => {
    const id = c.req.param("id");
    try {
      return c.json(service.cancel(id));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = message.startsWith("任务不存在") ? 404 : 409;
      return c.json({ error: message }, status);
    }
  });

  // POST /:id/retry — 重试（终态才有意义）
  app.post("/:id/retry", (c) => {
    const id = c.req.param("id");
    try {
      return c.json(service.retry(id));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = message.startsWith("任务不存在") ? 404 : 409;
      return c.json({ error: message }, status);
    }
  });

  // GET /:id/stream — SSE（snapshot → 历史事件 → 实时进度）
  app.get("/:id/stream", (c) => {
    const id = c.req.param("id");
    const snapshot = service.getTask(id);
    if (!snapshot) return c.json({ error: `任务不存在: ${id}` }, 404);

    const rawAfter = c.req.query("after") ?? c.req.header("Last-Event-ID") ?? "0";
    const parsedAfter = Number.parseInt(rawAfter, 10);
    const after = Number.isFinite(parsedAfter) && parsedAfter > 0 ? parsedAfter : 0;

    return streamSSE(c, async (stream) => {
      const queue = createFrameQueue();
      let closed = false;
      let seq = after;

      const write = async (frame: AgentTaskStreamEvent): Promise<void> => {
        if (frame.type === "event" && frame.event.seq > seq) seq = frame.event.seq;
        await stream.writeSSE(
          frame.type === "event"
            ? { event: frame.type, id: String(frame.event.seq), data: JSON.stringify(frame) }
            : { event: frame.type, data: JSON.stringify(frame) },
        );
      };

      // ① 快照（重连时先让 UI 对齐当前状态）
      await write({ type: "status", task: snapshot });
      // ② 事件回放（只补 after 之后的）
      for (const event of service.listEvents(id, after)) {
        await write({ type: "event", event });
      }
      if (isTerminalTaskStatus(snapshot.status)) return;

      // ③ 实时：订阅 + 心跳
      const unsubscribe = service.subscribe(id, (frame) => queue.push(frame));
      stream.onAbort(() => {
        closed = true;
        unsubscribe();
        queue.wake();
      });
      const heartbeat = setInterval(() => {
        void stream.write(": heartbeat\n\n").catch(() => undefined);
      }, 15_000);

      try {
        while (!closed) {
          const frame = await queue.next();
          if (frame === null) continue;
          await write(frame);
          if (frame.type === "status" && isTerminalTaskStatus(frame.task.status)) break;
        }
      } catch (err) {
        log.debug("stream", `SSE 写出中断: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        clearInterval(heartbeat);
        unsubscribe();
      }
    });
  });

  return app;
}

/** 供 server.ts 一次挂载两个前缀（导出便于测试） */
export function mountAgentTaskRoutes(app: Hono, service: AgentTaskService): void {
  app.route("/api/runtimes", createRuntimeRoutes(service));
  app.route("/api/agent-tasks", createAgentTaskRoutes(service));
}
