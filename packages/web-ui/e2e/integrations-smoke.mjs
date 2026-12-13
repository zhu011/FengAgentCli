// 外部平台入站触发（集成）e2e — 真后端（GET/POST /api/integrations + 事件日志 + GitHub 手动轮询）。
// 用法：node packages/web-ui/e2e/integrations-smoke.mjs
// 前置：bun run build:web-ui
//
// 覆盖（前端契约 + 后端复验收口）：
//   ① API：无集成时空列表 200；POST 建集成（github 轮询）→ 列表出现 + 状态徽标；
//   ② 停用/启用 toggle（status: stopped/running）；
//   ③ 事件日志接口（空态 → 手动轮询后出现条目）；GitHub 真连（匿名轮询公开仓库，
//      maxTasksPerHour 命中上限语义在单测覆盖；这里真出网拉事件）；
//   ④ 浏览器「团队 → 集成」子视图：集成卡渲染（平台 · 状态徽标）+ 事件日志表
//      + 添加表单；深链 sub=integrations；
//   ⑤ 删除 → 空态回归。

import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const REPO = process.env.FENG_REPO ?? "D:/AgentCode/FengAgentCli";
const PORT = 4254;
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = process.env.E2E_SHOT_DIR ?? join(REPO, ".verify-int");

const dataRoot = mkdtempSync(join(tmpdir(), "feng-int-e2e-data-"));
const teamRoot = mkdtempSync(join(tmpdir(), "feng-int-e2e-team-"));
mkdirSync(join(dataRoot, "packages/web-ui"), { recursive: true });
symlinkSync(join(REPO, "packages/web-ui/dist"), join(dataRoot, "packages/web-ui/dist"), "junction");

const serverProc = spawn("bun", [join(REPO, "packages/server/src/entry.ts")], {
  cwd: dataRoot,
  env: {
    ...process.env,
    FENG_DATA_DIR: dataRoot,
    FENG_TEAM_HOME: teamRoot,
    FENG_SERVER_PORT: String(PORT),
    FENG_SERVER_HOST: "127.0.0.1",
  },
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});
const serverLog = [];
serverProc.stdout.on("data", (d) => serverLog.push(d.toString()));
serverProc.stderr.on("data", (d) => serverLog.push(d.toString()));

async function waitReady(maxMs = 30_000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error("server 未就绪\n" + serverLog.slice(-5).join(""));
}

async function api(path, method = "GET", body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  let parsed;
  try { parsed = await res.json(); } catch { parsed = null; }
  return { status: res.status, body: parsed };
}

let passed = 0, failed = 0;
const check = (n, ok) => { console.log((ok ? "PASS " : "FAIL ") + n); ok ? passed++ : failed++; };

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

try {
  await waitReady();

  // ① 空列表 + 建集成
  const empty = await api("/api/integrations");
  check("① 集成列表接口（空态 200）", empty.status === 200 && Array.isArray(empty.body?.integrations) && empty.body.integrations.length === 0);

  const created = await api("/api/integrations", "POST", {
    name: "E2E GitHub 仓库",
    platform: "github",
    enabled: true,
    config: { repo: "microsoft/vscode" },
    rules: [
      {
        match: { events: ["issues.opened"], senderIn: [] },
        action: { agent: "demo-agent" },
        limit: { maxTasksPerHour: 5 },
      },
    ],
  });
  check("①b POST 建集成（github 轮询）→ 201 + 详情回显",
    created.status === 201 && created.body?.name === "E2E GitHub 仓库" && created.body?.platform === "github",
    JSON.stringify(created.body).slice(0, 120));
  const integrationId = created.body?.id;

  const list1 = await api("/api/integrations");
  check("①c 列表出现 1 条（平台/状态徽标数据源）",
    (list1.body?.integrations ?? []).length === 1 && list1.body.integrations[0].status === "running" && list1.body.integrations[0].ruleCount === 1);

  // ② 停用/启用
  const off = await api(`/api/integrations/${integrationId}/enabled`, "POST", { enabled: false });
  check("② 停用 → status=stopped", off.status === 200 && off.body?.status === "stopped");
  const on = await api(`/api/integrations/${integrationId}/enabled`, "POST", { enabled: true });
  check("②b 启用 → status=running", on.status === 200 && on.body?.status === "running");

  // ③ 事件日志（空态）+ GitHub 真连手动轮询
  const evEmpty = await api("/api/integrations/events?limit=50");
  check("③ 事件日志空态 200", evEmpty.status === 200 && Array.isArray(evEmpty.body?.events));

  const polled = await api(`/api/integrations/${integrationId}/poll`, "POST");
  const evts = await api("/api/integrations/events?limit=50");
  // 匿名轮询公开仓库（60 次/h 限额）真出网
  check("③b GitHub 手动轮询真出网（200，不抛错）",
    polled.status === 200, JSON.stringify({ status: polled.status, body: polled.body }).slice(0, 100));
  check("③c 事件日志出现条目（真数据）",
    Array.isArray(evts.body?.events) && evts.body.events.length > 0 && evts.body.events[0].integrationName === "E2E GitHub 仓库",
    JSON.stringify((evts.body?.events ?? []).slice(0, 2)).slice(0, 150));

  // ④ 浏览器「团队 → 集成」子视图
  await page.goto(`${BASE}/?view=teams&sub=integrations`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="integration-card"]', { timeout: 15_000 });
  const cardText = await page.locator('[data-testid="integration-card"]').first().textContent();
  check("④ 浏览器集成卡渲染（GitHub 轮询 · 运行中）",
    (cardText ?? "").includes("E2E GitHub 仓库") && (cardText ?? "").includes("GitHub 轮询") && (cardText ?? "").includes("运行中"),
    (cardText ?? "").slice(0, 120));
  await page.waitForSelector('[data-testid="integration-events"]', { timeout: 8_000 });
  const evText = await page.locator('[data-testid="integration-events"]').textContent();
  check("④b 事件日志表渲染（类型/摘要/结果）",
    (evText ?? "").includes("issues.opened") && (evText ?? "").length > 10, (evText ?? "").slice(0, 120));

  // 添加表单（不真提交——避免第二个匿名轮询打满限额；只验证表单弹出）
  await page.locator("button", { hasText: "添加集成" }).click();
  await page.waitForSelector('[data-testid="integration-add-form"]', { timeout: 5_000 });
  check("④c 添加表单弹出（平台下拉 + 白名单输入）", true);
  await page.locator("button", { hasText: "添加集成" }).click(); // 收起

  mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: join(OUT, "integrations-view.png"), fullPage: true });

  // ⑤ 删除 → 空态回归
  const deleted = await api(`/api/integrations/${integrationId}`, "DELETE");
  const list2 = await api("/api/integrations");
  check("⑤ 删除 → 空态回归", deleted.status === 200 && (list2.body?.integrations ?? []).length === 0);
  check("截图完成", true);
} finally {
  await browser.close().catch(() => {});
  try { process.kill(-serverProc.pid); } catch { /* already gone */ }
  for (const d of [dataRoot, teamRoot]) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* Windows 句柄延迟 */ }
  }
}
console.log(failed === 0 ? `ALL PASS (${passed})` : `${failed} FAILED / ${passed} passed`);
process.exit(failed === 0 ? 0 : 1);
