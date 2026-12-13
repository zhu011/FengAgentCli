/**
 * `/api/integrations` 路由契约测试（前端「集成」子视图消费面）
 *
 * 不连平台：连接器用空实现，验证 HTTP 形状、凭据掩码、启停/删除/事件日志。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IntegrationService } from "../integrations/service.ts";
import { createIntegrationRoutes } from "../integrations/routes/integrations.ts";
import type { ConnectorContext, IntegrationConnector } from "../integrations/types.ts";

const dirs: string[] = [];

function makeApp(): {
  app: Hono;
  service: IntegrationService;
} {
  const root = mkdtempSync(join(tmpdir(), "feng-int-api-"));
  dirs.push(root);
  const service = new IntegrationService({
    dataRoot: root,
    tasks: {
      async submit() {
        return { id: "task_1", status: "dispatched" };
      },
    },
    resolveSecret: (ref) => (ref === "secret://GITHUB_TOKEN" ? "ghp_x" : undefined),
    connectorFactory: (_context: ConnectorContext): IntegrationConnector => ({
      async start() {},
      async stop() {},
    }),
  });
  const app = new Hono();
  app.route("/api/integrations", createIntegrationRoutes(service));
  return { app, service };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("/api/integrations", () => {
  test("创建 → 列表（凭据只回引用 + hasValue）→ 详情", async () => {
    const { app } = makeApp();
    const created = await app.request("/api/integrations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "GitHub 演示",
        platform: "github",
        credentials: { token: "secret://GITHUB_TOKEN" },
        config: { repos: ["zhu011/FengAgentCli"] },
        rules: [
          {
            id: "r1",
            match: { repo: "zhu011/*", events: ["issues.opened"], senderIn: ["zhu011"] },
            action: { agent: "coder", template: "{title}" },
          },
        ],
      }),
    });
    expect(created.status).toBe(201);
    const detail = (await created.json()) as Record<string, unknown>;
    expect(typeof detail["id"]).toBe("string");
    expect(detail["platform"]).toBe("github");
    expect(detail["type"]).toBe("github-poll");
    expect(detail["status"]).toBe("running");
    expect(detail["ruleCount"]).toBe(1);
    const credentials = detail["credentials"] as Array<Record<string, unknown>>;
    expect(credentials[0]!["ref"]).toBe("secret://GITHUB_TOKEN");
    expect(credentials[0]!["hasValue"]).toBe(true);
    expect(JSON.stringify(detail)).not.toContain("ghp_x");

    const list = (await (await app.request("/api/integrations")).json()) as {
      integrations: Array<Record<string, unknown>>;
    };
    expect(list.integrations).toHaveLength(1);
    expect(list.integrations[0]!["lastEventAt"]).toBeUndefined();

    const one = await app.request(`/api/integrations/${String(detail["id"])}`);
    expect(one.status).toBe(200);
    const oneBody = (await one.json()) as Record<string, unknown>;
    expect(oneBody["config"]).toEqual({ repos: ["zhu011/FengAgentCli"] });
    expect(oneBody["rules"]).toHaveLength(1);
  });

  test("事件日志接口按集成过滤并带前端字段", async () => {
    const { app, service } = makeApp();
    const created = (await (
      await app.request("/api/integrations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "事件",
          platform: "github",
          credentials: { token: "secret://GITHUB_TOKEN" },
          config: { repos: ["a/b"] },
          rules: [
            {
              id: "r1",
              match: { events: ["issues.opened"], senderIn: ["zhu011"] },
              action: { agent: "coder" },
            },
          ],
        }),
      })
    ).json()) as { id: string };

    await service.ingest(created.id, {
      platform: "github",
      eventType: "issues.opened",
      deliveryId: "issue-1-123",
      sender: "zhu011",
      summary: "#1 hello",
      payload: { repo: "a/b", title: "hello", number: 1 },
      occurredAt: "2026-12-13T00:00:00Z",
      repo: "a/b",
    });

    const response = await app.request(`/api/integrations/events?integration=${created.id}&limit=10`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      events: Array<Record<string, unknown>>;
    };
    expect(body.events).toHaveLength(1);
    expect(body.events[0]!["integration"]).toBe(created.id);
    expect(body.events[0]!["integrationName"]).toBe("事件");
    expect(body.events[0]!["dispatchedTaskId"]).toBe("task_1");
    expect(body.events[0]!["summary"]).toContain("hello");
  });

  test("启停 / 测试 / 删除 / 参数校验", async () => {
    const { app } = makeApp();
    const created = (await (
      await app.request("/api/integrations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "启停",
          platform: "github",
          credentials: { token: "secret://GITHUB_TOKEN" },
          config: { repos: ["a/b"] },
          rules: [{ id: "r1", match: {}, action: { agent: "coder" } }],
        }),
      })
    ).json()) as { id: string };

    const disabled = await app.request(`/api/integrations/${created.id}/enabled`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disabled.status).toBe(200);
    expect(((await disabled.json()) as Record<string, unknown>)["enabled"]).toBe(false);

    const tested = await app.request(`/api/integrations/${created.id}/test`, { method: "POST" });
    expect(tested.status).toBe(200);
    expect(typeof ((await tested.json()) as Record<string, unknown>)["ok"]).toBe("boolean");

    const bad = await app.request("/api/integrations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "x", platform: "wechat" }),
    });
    expect(bad.status).toBe(400);

    const plain = await app.request("/api/integrations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "明文",
        platform: "github",
        credentials: { token: "ghp_plain" },
        config: {},
        rules: [],
      }),
    });
    expect(plain.status).toBe(400);

    const removed = await app.request(`/api/integrations/${created.id}`, { method: "DELETE" });
    expect(removed.status).toBe(200);
    const missing = await app.request(`/api/integrations/${created.id}`);
    expect(missing.status).toBe(404);
  });
});
