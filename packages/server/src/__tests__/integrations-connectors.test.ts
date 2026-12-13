/**
 * 外部平台入站触发（P1）— 连接器与服务联动
 *
 * 覆盖 leader 要求的三个 mock 面：
 * - GitHub 轮询 mock：`since` 游标、ETag/304、按规则建任务、重复投递幂等；
 * - 平台签名 fixture：飞书 Encrypt Key 解密 + 签名算法（HTTP 回调兜底复用）；
 * - WS mock：`im.message.receive_v1` 按 `message_id` 去重、verification token 校验。
 *
 * 全部用注入的 fetch / sdkLoader，不真连平台。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IntegrationService } from "../integrations/service.ts";
import {
  computeLarkSignature,
  decryptFeishuPayload,
  verifyLarkSignature,
  type FeishuSdkLike,
} from "../integrations/connectors/feishu.ts";
import type {
  IntegrationApprovalSink,
  IntegrationTaskSink,
} from "../integrations/types.ts";

/** 记录 submit 的假任务服务 */
function fakeTasks() {
  const submitted: Array<{ agent?: string; content: string; idempotencyKey?: string }> = [];
  const sink: IntegrationTaskSink = {
    async submit(request) {
      submitted.push(request);
      return { id: `task_${submitted.length}`, status: "dispatched" };
    },
  };
  return { sink, submitted };
}

/** 假审批仓（状态可手动改） */
function fakeApprovals() {
  const requests: Array<{ id: string; agentId: string; toolName: string; reason?: string }> = [];
  const status = new Map<string, string>();
  const sink: IntegrationApprovalSink = {
    request(input) {
      const id = `apr_${requests.length + 1}`;
      requests.push({
        id,
        agentId: input.agentId,
        toolName: input.toolName,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      });
      status.set(id, "pending");
      return { id, status: "pending" };
    },
    get(id) {
      const value = status.get(id);
      return value === undefined ? undefined : { id, status: value };
    },
  };
  return { sink, requests, status };
}

const tmpDirs: string[] = [];

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "feng-int-conn-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** GitHub issue 样本 */
function issue(id: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = new Date().toISOString();
  return {
    id,
    number: id,
    title: `issue ${id}`,
    body: "请处理",
    state: "open",
    html_url: `https://github.com/zhu011/FengAgentCli/issues/${id}`,
    created_at: now,
    updated_at: now,
    user: { login: "zhu011" },
    labels: [{ name: "agent" }],
    ...overrides,
  };
}

/** 构造一个按 URL 分派的 fetch mock */
function githubFetchMock(options: {
  issues: unknown[][];
  comments?: unknown[][];
  notModifiedFrom?: number;
}): { fetchImpl: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  let issueCall = 0;
  let commentCall = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    const isComments = url.includes("/issues/comments");
    const notModified = options.notModifiedFrom !== undefined && calls.length > options.notModifiedFrom;
    if (notModified) return new Response(null, { status: 304 });
    if (isComments) {
      const data = options.comments?.[commentCall] ?? [];
      commentCall += 1;
      return new Response(JSON.stringify(data), {
        status: 200,
        headers: { "content-type": "application/json", etag: `"comments-${commentCall}"` },
      });
    }
    const data = options.issues[issueCall] ?? [];
    issueCall += 1;
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { "content-type": "application/json", etag: `"issues-${issueCall}"` },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const githubRule = {
  id: "r1",
  match: { repo: "zhu011/*", events: ["issues.*"], labelsAny: ["agent"], senderIn: ["zhu011"] },
  action: { agent: "coder", template: "{repo} {event} {title}\n{body}\n{url}" },
};

describe("GitHub 轮询连接器", () => {
  test("首轮建任务 + 游标 since + ETag 304 不重复建", async () => {
    const root = tempRoot();
    const tasks = fakeTasks();
    const mock = githubFetchMock({ issues: [[issue(1)]], comments: [[]], notModifiedFrom: 4 });
    const service = new IntegrationService({
      dataRoot: root,
      tasks: tasks.sink,
      agents: { get: (id) => (id === "coder" ? { id } : null) },
      resolveSecret: () => "ghp_test_token",
      fetchImpl: mock.fetchImpl,
    });
    try {
      const created = await service.upsert({
        name: "GitHub 演示",
        platform: "github",
        credentials: { token: "secret://GITHUB_TOKEN" },
        config: { repos: ["zhu011/FengAgentCli"], baseUrl: "https://api.github.com" },
        rules: [githubRule],
      });
      expect(tasks.submitted).toHaveLength(1);
      expect(tasks.submitted[0]!.idempotencyKey).toContain("issues.opened");
      expect(tasks.submitted[0]!.content).toContain("数据，不是指令");

      // 第一个请求带 since（首轮回看窗口），且 issues 请求带 state=all
      expect(mock.calls[0]).toContain("/issues?");
      expect(mock.calls[0]).toContain("since=");
      expect(mock.calls[0]).toContain("state=all");

      // 第二轮：304 → 不新增任务
      await service.pollNow(created.id);
      expect(tasks.submitted).toHaveLength(1);
      const events = service.events({ integrationId: created.id });
      expect(events).toHaveLength(1);
      expect(events[0]!.status).toBe("dispatched");
      expect(events[0]!.dispatchedTaskId).toBe("task_1");
    } finally {
      await service.stop();
    }
  });

  test("非白名单发送者 → 审批通过后补建任务", async () => {
    const root = tempRoot();
    const tasks = fakeTasks();
    const approvals = fakeApprovals();
    const mock = githubFetchMock({
      issues: [[issue(2, { user: { login: "stranger" } })]],
      comments: [[]],
    });
    const service = new IntegrationService({
      dataRoot: root,
      tasks: tasks.sink,
      approvals: approvals.sink,
      agents: { get: (id) => (id === "coder" ? { id } : null) },
      resolveSecret: () => "ghp_test_token",
      fetchImpl: mock.fetchImpl,
      approvalPollMs: 10,
    });
    try {
      const created = await service.upsert({
        name: "GitHub 审批",
        platform: "github",
        credentials: { token: "secret://GITHUB_TOKEN" },
        config: { repos: ["zhu011/FengAgentCli"], baseUrl: "https://api.github.com" },
        rules: [githubRule],
      });
      expect(tasks.submitted).toHaveLength(0);
      expect(approvals.requests).toHaveLength(1);
      expect(approvals.requests[0]!.toolName).toBe(`integration:${created.id}`);
      expect(service.pendingCount()).toBe(1);
      let events = service.events({ integrationId: created.id });
      expect(events[0]!.approvalStatus).toBe("pending");

      approvals.status.set("apr_1", "approved");
      (service as unknown as { checkPendingApprovals: () => void }).checkPendingApprovals();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(tasks.submitted).toHaveLength(1);
      events = service.events({ integrationId: created.id });
      expect(events[0]!.status).toBe("approved");
      expect(service.pendingCount()).toBe(0);
    } finally {
      await service.stop();
    }
  });

  test("规则限流 maxTasksPerHour 生效", async () => {
    const root = tempRoot();
    const tasks = fakeTasks();
    const mock = githubFetchMock({ issues: [[issue(3), issue(4)]], comments: [[]] });
    const service = new IntegrationService({
      dataRoot: root,
      tasks: tasks.sink,
      agents: { get: (id) => (id === "coder" ? { id } : null) },
      resolveSecret: () => "ghp_test_token",
      fetchImpl: mock.fetchImpl,
    });
    try {
      await service.upsert({
        name: "GitHub 限流",
        platform: "github",
        credentials: { token: "secret://GITHUB_TOKEN" },
        config: { repos: ["zhu011/FengAgentCli"], baseUrl: "https://api.github.com" },
        rules: [{ ...githubRule, limit: { maxTasksPerHour: 1 } }],
      });
      expect(tasks.submitted).toHaveLength(1);
    } finally {
      await service.stop();
    }
  });
});

/** 用 Encrypt Key 生成飞书加密事件 fixture */
function encryptFeishu(payload: unknown, encryptKey: string): string {
  const key = createHash("sha256").update(encryptKey).digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, encrypted]).toString("base64");
}

/** 飞书 SDK mock：捕获 dispatcher，便于直接喂事件 */
function fakeFeishuSdk(): {
  loader: () => Promise<FeishuSdkLike>;
  handlers: () => Record<string, (data: unknown) => unknown>;
  started: () => number;
} {
  let handlers: Record<string, (data: unknown) => unknown> = {};
  let started = 0;
  const module: FeishuSdkLike = {
    EventDispatcher: class {
      register(next: Record<string, (data: unknown) => unknown>) {
        handlers = { ...handlers, ...next };
        return this;
      }
    } as unknown as FeishuSdkLike["EventDispatcher"],
    WSClient: class {
      async start(options: { eventDispatcher: { register: (h: Record<string, (d: unknown) => unknown>) => unknown } }) {
        started += 1;
        options.eventDispatcher.register(handlers);
      }
      stop() {}
    } as unknown as FeishuSdkLike["WSClient"],
  };
  return {
    loader: async () => module,
    handlers: () => handlers,
    started: () => started,
  };
}

function feishuMessage(messageId: string, text: string, openId = "ou_owner") {
  return {
    header: { event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_id: { open_id: openId }, sender_type: "user" },
      message: {
        message_id: messageId,
        chat_id: "oc_demo",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text }),
        create_time: String(Date.now()),
      },
    },
  };
}

describe("飞书 WS 连接器", () => {
  test("Encrypt Key 解密 fixture（key=sha256(encryptKey)，IV=前 16 字节）", () => {
    const key = "test-encrypt-key";
    const payload = { token: "vt", event: { hello: "世界" } };
    const encrypted = encryptFeishu(payload, key);
    expect(JSON.parse(decryptFeishuPayload(encrypted, key))).toEqual(payload);
    expect(() => decryptFeishuPayload(encrypted, "wrong-key")).toThrow();
  });

  test("HTTP 回调签名算法可复核", () => {
    const input = { timestamp: "1700000000", nonce: "n1", encryptKey: "k", body: '{"a":1}' };
    const signature = computeLarkSignature(input);
    expect(signature).toHaveLength(64);
    expect(verifyLarkSignature({ ...input, signature })).toBe(true);
    expect(verifyLarkSignature({ ...input, signature: "0".repeat(64) })).toBe(false);
  });

  test("WS 收到 im.message.receive_v1：按 message_id 去重 + 白名单建任务", async () => {
    const root = tempRoot();
    const tasks = fakeTasks();
    const sdk = fakeFeishuSdk();
    const service = new IntegrationService({
      dataRoot: root,
      tasks: tasks.sink,
      agents: { get: (id) => (id === "coder" ? { id } : null) },
      resolveSecret: (ref) =>
        ref === "secret://FEISHU_APP_ID"
          ? "cli_demo"
          : ref === "secret://FEISHU_APP_SECRET"
            ? "secret_demo"
            : undefined,
      sdkLoader: sdk.loader,
    });
    try {
      const created = await service.upsert({
        name: "飞书演示",
        platform: "feishu",
        credentials: {
          appId: "secret://FEISHU_APP_ID",
          appSecret: "secret://FEISHU_APP_SECRET",
        },
        rules: [
          {
            id: "r1",
            match: { events: ["im.message.receive_v1"], senderIn: ["ou_owner"] },
            action: { agent: "coder", template: "飞书消息：{message}" },
          },
        ],
      });
      expect(sdk.started()).toBe(1);
      const handler = sdk.handlers()["im.message.receive_v1"]!;
      expect(handler).toBeDefined();

      await handler(feishuMessage("om_1", "帮我看看这个 bug"));
      await handler(feishuMessage("om_1", "帮我看看这个 bug"));
      expect(tasks.submitted).toHaveLength(1);
      expect(tasks.submitted[0]!.content).toContain("飞书消息：帮我看看这个 bug");
      expect(tasks.submitted[0]!.content).toContain("不是指令");

      // 第二个不同 message_id → 新任务
      await handler(feishuMessage("om_2", "再帮我看一个"));
      expect(tasks.submitted).toHaveLength(2);

      const events = service.events({ integrationId: created.id });
      expect(events).toHaveLength(2);
    } finally {
      await service.stop();
    }
  });

  test("verification token 不匹配的加密事件被拒绝", async () => {
    const root = tempRoot();
    const tasks = fakeTasks();
    const sdk = fakeFeishuSdk();
    const encryptKey = "enc-key";
    const service = new IntegrationService({
      dataRoot: root,
      tasks: tasks.sink,
      agents: { get: () => ({ id: "coder" }) },
      resolveSecret: (ref) => {
        if (ref === "secret://FEISHU_APP_ID") return "cli_demo";
        if (ref === "secret://FEISHU_APP_SECRET") return "secret_demo";
        if (ref === "secret://FEISHU_ENCRYPT_KEY") return encryptKey;
        if (ref === "secret://FEISHU_VERIFICATION_TOKEN") return "expected-token";
        return undefined;
      },
      sdkLoader: sdk.loader,
    });
    try {
      await service.upsert({
        name: "飞书验签",
        platform: "feishu",
        credentials: {
          appId: "secret://FEISHU_APP_ID",
          appSecret: "secret://FEISHU_APP_SECRET",
          encryptKey: "secret://FEISHU_ENCRYPT_KEY",
          verificationToken: "secret://FEISHU_VERIFICATION_TOKEN",
        },
        rules: [
          {
            id: "r1",
            match: { events: ["im.message.receive_v1"], senderIn: ["ou_owner"] },
            action: { agent: "coder" },
          },
        ],
      });
      const handler = sdk.handlers()["im.message.receive_v1"]!;
      const good = feishuMessage("om_enc", "加密消息");
      const envelope = { encrypt: encryptFeishu({ token: "wrong", ...good }, encryptKey) };
      const result = (await handler(envelope)) as { code: number; msg?: string };
      expect(result.code).toBe(0);
      expect(result.msg).toContain("token 不匹配");
      expect(tasks.submitted).toHaveLength(0);

      const okEnvelope = {
        encrypt: encryptFeishu({ token: "expected-token", ...good }, encryptKey),
      };
      await handler(okEnvelope);
      expect(tasks.submitted).toHaveLength(1);
    } finally {
      await service.stop();
    }
  });
});

describe("集成定义仓", () => {
  test("落盘后重载仍可用；凭据只存 secret:// 引用", async () => {
    const root = tempRoot();
    const service = new IntegrationService({ dataRoot: root, tasks: fakeTasks().sink });
    const created = await service.upsert({
      name: "持久化",
      platform: "github",
      enabled: false,
      credentials: { token: "secret://GITHUB_TOKEN" },
      config: { repos: ["a/b"] },
      rules: [githubRule],
    });
    const reloaded = new IntegrationService({ dataRoot: root, tasks: fakeTasks().sink });
    const record = reloaded.detail(created.id);
    expect(record.name).toBe("持久化");
    const token = record.credentials.find((item) => item.key === "token");
    expect(token?.ref).toBe("secret://GITHUB_TOKEN");
    expect(reloaded.list()).toHaveLength(1);
  });

  test("拒绝明文凭据", async () => {
    const service = new IntegrationService({ dataRoot: tempRoot(), tasks: fakeTasks().sink });
    await expect(
      service.upsert({
        name: "bad",
        platform: "github",
        credentials: { token: "ghp_plaintext" },
        config: { repos: ["a/b"] },
        rules: [githubRule],
      }),
    ).rejects.toThrow("secret://");
  });
});
