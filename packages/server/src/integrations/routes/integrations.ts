/**
 * @fengagent/server — `/api/integrations` 路由（外部平台入站触发 P1）
 *
 * 与前端（KG）对齐的契约：
 *
 * | 方法 | 路径 | 说明 |
 * |---|---|---|
 * | GET | `/api/integrations` | 集成列表（id/name/platform/type/status/lastEventAt/lastError/ruleCount） |
 * | GET | `/api/integrations/events?limit=&integration=` | 事件日志（倒序；含 dispatchedTaskId / approvalStatus） |
 * | GET | `/api/integrations/:id` | 详情（规则 + 凭据引用名，**不回真值**） |
 * | POST | `/api/integrations` | 新增 / 编辑（带 `id` 即编辑） |
 * | POST | `/api/integrations/:id/enabled` | 启停 `{enabled:boolean}` |
 * | POST | `/api/integrations/:id/test` | 连通性测试 |
 * | POST | `/api/integrations/:id/poll` | 手动轮询一次（GitHub；演示/排障用） |
 * | DELETE | `/api/integrations/:id` | 删除 |
 *
 * 错误统一 `{error:{message,code}}`（与 `/api/agents`、`/api/squads` 同契约）。
 */

import { Hono } from "hono";
import type { Context } from "hono";
import type { IntegrationPlatform, IntegrationRule, IntegrationUpsertRequest } from "../types.ts";
import type { IntegrationService } from "../service.ts";

/** 合法平台（P1） */
const PLATFORMS: readonly IntegrationPlatform[] = ["github", "feishu"];

/** 读 JSON 体 */
async function readJson(c: Context): Promise<Record<string, unknown> | Response> {
  try {
    const body = (await c.req.json()) as unknown;
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: { message: "请求体必须是 JSON 对象", code: "bad_request" } }, 400);
    }
    return body as Record<string, unknown>;
  } catch {
    return c.json({ error: { message: "请求体不是合法 JSON", code: "bad_request" } }, 400);
  }
}

/** 统一错误响应 */
function fail(c: Context, err: unknown): Response {
  const message = err instanceof Error ? err.message : String(err);
  const notFound = /不存在/.test(message);
  return c.json(
    { error: { message, code: notFound ? "not_found" : "bad_request" } },
    notFound ? 404 : 400,
  );
}

/** 请求体 → 集成 upsert 请求（校验字段类型） */
function toUpsertRequest(body: Record<string, unknown>): IntegrationUpsertRequest {
  const name = typeof body["name"] === "string" ? body["name"].trim() : "";
  if (name === "") throw new Error("name 不能为空");
  const platform = body["platform"];
  if (typeof platform !== "string" || !PLATFORMS.includes(platform as IntegrationPlatform)) {
    throw new Error("platform 只能是 github / feishu");
  }
  const credentials = body["credentials"];
  if (credentials !== undefined && (credentials === null || typeof credentials !== "object" || Array.isArray(credentials))) {
    throw new Error("credentials 必须是 {key: 'secret://NAME'} 对象");
  }
  const rules = body["rules"];
  if (rules !== undefined && !Array.isArray(rules)) throw new Error("rules 必须是数组");
  const config = body["config"];
  if (config !== undefined && (config === null || typeof config !== "object" || Array.isArray(config))) {
    throw new Error("config 必须是对象");
  }
  return {
    ...(typeof body["id"] === "string" && body["id"] !== "" ? { id: body["id"] } : {}),
    name,
    platform: platform as IntegrationPlatform,
    ...(typeof body["enabled"] === "boolean" ? { enabled: body["enabled"] } : {}),
    ...(credentials === undefined ? {} : { credentials: credentials as Record<string, string> }),
    ...(config === undefined ? {} : { config: config as Record<string, unknown> }),
    ...(rules === undefined ? {} : { rules: rules as IntegrationRule[] }),
  };
}

/**
 * 创建 `/api/integrations` 路由。
 *
 * @param service - 入站触发服务
 */
export function createIntegrationRoutes(service: IntegrationService): Hono {
  const app = new Hono();

  // 列表
  app.get("/", (c) => {
    c.header("Cache-Control", "no-cache");
    return c.json({ integrations: service.list() });
  });

  // 事件日志（静态段必须先于 /:id）
  app.get("/events", (c) => {
    c.header("Cache-Control", "no-cache");
    const integration = c.req.query("integration");
    const rawLimit = Number(c.req.query("limit") ?? "50");
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, rawLimit)) : 50;
    return c.json({
      events: service.events({
        ...(integration === undefined || integration === "" ? {} : { integrationId: integration }),
        limit,
      }),
    });
  });

  // 新建 / 编辑
  app.post("/", async (c) => {
    const body = await readJson(c);
    if (body instanceof Response) return body;
    try {
      const created = await service.upsert(toUpsertRequest(body));
      return c.json(created, 201);
    } catch (err) {
      return fail(c, err);
    }
  });

  // 详情
  app.get("/:id", (c) => {
    c.header("Cache-Control", "no-cache");
    try {
      return c.json(service.detail(c.req.param("id")));
    } catch (err) {
      return fail(c, err);
    }
  });

  // 启停
  app.post("/:id/enabled", async (c) => {
    const body = await readJson(c);
    if (body instanceof Response) return body;
    if (typeof body["enabled"] !== "boolean") {
      return c.json({ error: { message: "enabled 必须是布尔值", code: "bad_request" } }, 400);
    }
    try {
      return c.json(await service.setEnabled(c.req.param("id"), body["enabled"]));
    } catch (err) {
      return fail(c, err);
    }
  });

  // 连通性测试
  app.post("/:id/test", async (c) => {
    try {
      return c.json(await service.test(c.req.param("id")));
    } catch (err) {
      return fail(c, err);
    }
  });

  // 手动轮询（GitHub 演示 / 排障；飞书返回 409）
  app.post("/:id/poll", async (c) => {
    try {
      const supported = await service.pollNow(c.req.param("id"));
      if (!supported) {
        return c.json(
          { error: { message: "该集成不支持手动轮询（飞书是 WS 长连接）", code: "not_supported" } },
          409,
        );
      }
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });

  // 删除
  app.delete("/:id", async (c) => {
    try {
      await service.remove(c.req.param("id"));
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });

  return app;
}
