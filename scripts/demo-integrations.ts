/**
 * 外部平台入站触发 P1 — 真连演示脚本
 *
 * 用法：
 *   bun run scripts/demo-integrations.ts
 *   DEMO_REPO=microsoft/vscode bun run scripts/demo-integrations.ts
 *
 * 行为：
 * 1. GitHub：真实出站轮询公开仓库（匿名 60 次/小时；配 GITHUB_TOKEN 可提高限额），
 *    按规则建「任务」（演示用记录型 sink，不真起 agent 子进程），打印事件日志；
 * 2. 飞书：若环境里有 FEISHU_APP_ID / FEISHU_APP_SECRET，则建真实 WS 长连接并等待
 *    一条 `im.message.receive_v1`（30s 超时）；没有凭据则明确跳过。
 *
 * 演示数据写在临时目录，跑完即删；不会碰你的真实 `<dataRoot>`。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IntegrationService } from "../packages/server/src/integrations/index.ts";

const repo = process.env.DEMO_REPO ?? "microsoft/vscode";
const dataRoot = mkdtempSync(join(tmpdir(), "feng-int-demo-"));
const submitted: Array<{ agent?: string; content: string; idempotencyKey?: string }> = [];

const service = new IntegrationService({
  dataRoot,
  tasks: {
    async submit(request) {
      submitted.push(request);
      return { id: `demo_task_${submitted.length}`, status: "dispatched" };
    },
  },
  agents: { get: (id) => (id === "demo-agent" ? { id } : null) },
  // 凭据从环境变量解析：GITHUB_TOKEN 可选（公开仓库可匿名）
  resolveSecret: (ref) => {
    const name = ref.startsWith("secret://") ? ref.slice("secret://".length) : ref;
    return process.env[name];
  },
});

function printGithubDemo(): void {
  console.log(`\n=== GitHub 轮询（真实出站）: ${repo} ===`);
  const events = service.events({ limit: 200 });
  const hit = events.filter((event) => event.status !== "skipped");
  console.log(
    `本轮收到 ${events.length} 条事件，命中规则 ${hit.length} 条（maxTasksPerHour=1，只演示一条）：`,
  );
  for (const event of hit.slice(0, 5)) {
    console.log(
      `- [${event.type}] ${event.summary} → ${event.dispatchedTaskId ?? event.approvalStatus ?? event.status}`,
    );
  }
  for (const task of submitted.slice(0, 1)) {
    console.log(`  幂等键: ${task.idempotencyKey}`);
    console.log(`  任务正文前 3 行:\n${task.content.split("\n").slice(0, 3).join("\n")}`);
  }
}

async function main(): Promise<void> {
  try {
    const github = await service.upsert({
      name: "GitHub 真连演示",
      platform: "github",
      credentials: process.env.GITHUB_TOKEN ? { token: "secret://GITHUB_TOKEN" } : {},
      config: {
        repos: [repo],
        // 回看 3 小时，保证活跃仓库必有一条；限流只建一条任务
        bootstrapWindowMinutes: 180,
        intervalMs: 60_000,
      },
      rules: [
        {
          id: "demo",
          match: { repo, events: ["issues.opened"], senderIn: ["*"] },
          action: {
            agent: "demo-agent",
            template: "GitHub {repo} 事件 {event}\n#{number} {title}\n{body}\n{url}",
          },
          limit: { maxTasksPerHour: 1 },
        },
      ],
    });
    printGithubDemo();
    console.log(`集成状态: ${github.status}${github.lastError ? ` (${github.lastError})` : ""}`);

    const appId = process.env.FEISHU_APP_ID;
    const appSecret = process.env.FEISHU_APP_SECRET;
    console.log("\n=== 飞书 WS（真实长连接） ===");
    if (appId === undefined || appSecret === undefined) {
      console.log(
        "跳过：未配置 FEISHU_APP_ID / FEISHU_APP_SECRET（企业自建应用凭据）。" +
          "配置后重跑本脚本，脚本会建真 WS 连接并等 30s 收一条 im.message.receive_v1。",
      );
      return;
    }
    const feishu = await service.upsert({
      name: "飞书真连演示",
      platform: "feishu",
      credentials: {
        appId: "secret://FEISHU_APP_ID",
        appSecret: "secret://FEISHU_APP_SECRET",
        ...(process.env.FEISHU_ENCRYPT_KEY
          ? { encryptKey: "secret://FEISHU_ENCRYPT_KEY" }
          : {}),
      },
      rules: [
        {
          id: "demo",
          match: { events: ["im.message.receive_v1"], senderIn: ["*"] },
          action: { agent: "demo-agent", template: "飞书消息：{message}" },
        },
      ],
    });
    console.log(`已建连: ${feishu.status}；请在 30s 内给机器人发一条消息…`);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && received.length === 0 && submitted.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const feishuEvents = service.events({ integrationId: feishu.id, limit: 5 });
    console.log(
      feishuEvents.length === 0 ? "30s 内没有收到消息。" : `收到 ${feishuEvents.length} 条事件：`,
    );
    for (const event of feishuEvents) console.log(`- ${event.summary} → ${event.status}`);
  } finally {
    await service.stop();
    rmSync(dataRoot, { recursive: true, force: true });
  }
}

void main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
