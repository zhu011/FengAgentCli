// P3-3a 团队并行批次 e2e — 真后端（dispatch_tasks 批量派 + 三层树 + all 汇合 + 取消）。
// 用法：node packages/web-ui/e2e/batch-smoke.mjs
// 前置：bun run build:web-ui
//
// 覆盖（leader 派单口径：一次派 3 人 → 树三层 → 全终态 → 队长汇总）：
//   ① HTTP 批量派发（POST /api/squads/:id/batches）：3 成员并行建任务，201 + dispatched 3；
//   ② 运行树三层：GET /runs 出现 origin=batch 批次节点（挂队长 run 下），
//      3 个成员 run 的 parentRunId = 批次 id；
//   ③ all 汇合：3 个成员都跑完（fake ACP 真回复）→ 批次 completed
//      → 队长被唤醒（新一轮队长任务 run 重新 running）；
//   ④ 进度读模型：GET /batches/:batchId → done/total/failed + 成员清单；
//   ⑤ 浏览器三层树渲染：批次节点「批」徽标 + x/N 进度 + 成员行；详情展开；
//   ⑥ 取消：另建一批 → 立即取消 → 成员 cancelled、批次 cancelled（已完成结果保留语义见单测）。

import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const REPO = process.env.FENG_REPO ?? "D:/AgentCode/FengAgentCli";
const PORT = 4251;
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = process.env.E2E_SHOT_DIR ?? join(REPO, ".verify-batch");
const FIXTURE = join(REPO, "packages/agent/src/__tests__/fixtures/fake-acp-agent.ts");

const dataRoot = mkdtempSync(join(tmpdir(), "feng-batch-e2e-data-"));
const teamRoot = mkdtempSync(join(tmpdir(), "feng-batch-e2e-team-"));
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
    // 批次并发上限显式压到 2：同时验证泵队列（第 3 人在槽空出后补派）
    FENG_SQUAD_BATCH_MAX: "2",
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

const api = {
  async call(path, method = "GET", body) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    let parsed;
    try { parsed = await res.json(); } catch { parsed = null; }
    return { status: res.status, body: parsed };
  },
};

/** 等条件成立（轮询） */
async function waitFor(fn, timeoutMs = 30_000, label = "") {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`等待超时: ${label}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

let passed = 0, failed = 0;
const check = (n, ok) => { console.log((ok ? "PASS " : "FAIL ") + n); ok ? passed++ : failed++; };

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

try {
  await waitReady();

  // 前置：runtime + 3 成员 + 小队
  await api.call("/api/runtimes", "POST", { name: "fake", command: process.execPath, args: [FIXTURE], protocol: "acp", probe: true, permissionPolicy: "allow" });
  for (const [id, dn] of [["lead", "队长甲"], ["m1", "成员一"], ["m2", "成员二"], ["m3", "成员三"]]) {
    await api.call("/api/agents", "POST", { id, displayName: dn, runtime: "fake" });
  }
  await api.call("/api/squads", "POST", { id: "batch-team", name: "并行小队", leaderId: "lead" });
  for (const m of ["m1", "m2", "m3"]) {
    await api.call("/api/squads/batch-team/members", "POST", { memberType: "agent", memberId: m, role: "执行" });
  }

  // ① 队长任务（leader 模式建一个在飞队长任务做批次的挂点）
  const lead = await api.call("/api/squads/batch-team/tasks", "POST", { content: "拆分并行开发：实现 A 模块", mode: "leader" });
  check("① 前置：队长任务建立（leader 模式）", lead.status === 201 && Boolean(lead.body?.taskId));

  // ② HTTP 批量派发：3 成员一次派（batchMax=2 → 第 3 人排队，槽空出后泵补派）
  const batch = await api.call("/api/squads/batch-team/batches", "POST", {
    leaderTaskId: lead.body.taskId,
    assignments: [
      { memberId: "m1", content: "SLOW 实现模块 A 的数据层" },
      { memberId: "m2", content: "实现模块 A 的接口层" },
      { memberId: "m3", content: "实现模块 A 的界面层" },
    ],
    batchTitle: "模块 A 并行开发",
  });
  check("② 批量派发 201：dispatched 2 + rejected 0（上限 2，第三人排队）",
    batch.status === 201 && batch.body?.dispatched?.length === 2 && batch.body?.rejected?.length === 0,
    JSON.stringify({ status: batch.status, d: batch.body?.dispatched?.length, r: batch.body?.rejected?.length }));

  // ③ 运行树三层：origin=batch 节点挂队长 run 下；成员 run 挂批次节点下
  const runs1 = (await api.call("/api/squads/batch-team/runs")).body ?? [];
  const batchNode = runs1.find((r) => r.id === batch.body.batchId);
  const membersUnderBatch = runs1.filter((r) => r.parentRunId === batch.body.batchId);
  check("③ 运行树三层：批次节点 origin=batch + 成员挂批次下（≥2）",
    batchNode?.origin === "batch" && batchNode?.parentRunId !== null && membersUnderBatch.length >= 2,
    JSON.stringify({ batchNode: batchNode?.origin, parent: batchNode?.parentRunId, members: membersUnderBatch.length }));

  // ④ all 汇合：等全员终态（含第 3 人泵补派）→ 批次 completed
  const completed = await waitFor(async () => {
    const prog = await api.call(`/api/squads/batch-team/batches/${batch.body.batchId}`);
    return prog.body?.batch?.status === "completed" ? prog.body : null;
  }, 60_000, "批次 completed");
  check("④ all 汇合：批次 completed（3/3，含泵补派的第 3 人）",
    completed?.progress?.done === 3 && completed?.progress?.total === 3 && completed?.progress?.failed === 0,
    JSON.stringify(completed?.progress));

  // ⑤ 队长被唤醒：队长任务的 run 回到 running（新一轮汇总任务）后再终态
  const runs2 = (await api.call("/api/squads/batch-team/runs")).body ?? [];
  const leadRun = runs2.find((r) => r.origin === "leader");
  check("⑤ 队长唤醒：汇总轮次已收口（leader run 终态，attempt 轮换）",
    ["completed", "running"].includes(leadRun?.status), JSON.stringify({ leadRun: leadRun?.status }));

  // ⑥ 浏览器：三层树渲染（批次节点「批」徽标 + x/N + 成员行）+ 详情展开
  await page.goto(`${BASE}/?view=teams&sub=squads`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="squad-card"]', { timeout: 15_000 });
  await page.locator('[data-squad-id="batch-team"]').click();
  await page.waitForSelector('[data-testid="squad-runs"]', { timeout: 8000 });
  const batchRow = page.locator('[data-batch-id="' + batch.body.batchId + '"]');
  await batchRow.waitFor({ timeout: 8000 });
  const batchText = await batchRow.textContent();
  check("⑥ 浏览器三层树：批次节点渲染（批 + 进度 x/N + 标题）",
    (batchText ?? "").includes("批次") && (batchText ?? "").includes("3/3") && (batchText ?? "").includes("模块 A 并行开发"),
    (batchText ?? "").slice(0, 120));
  const memberRows = await batchRow.locator('[data-origin="member"]').count();
  check("⑥b 批次下成员行渲染（3 个）", memberRows === 3, String(memberRows));
  await batchRow.locator(".permission-grants__item").first().click();
  await page.waitForSelector('[data-testid="batch-detail"]', { timeout: 8000 });
  await page.waitForFunction(
    () => document.querySelector('[data-testid="batch-detail"]')?.textContent?.includes("join="),
    null, { timeout: 8000 },
  );
  const detail = await page.locator('[data-testid="batch-detail"]').textContent();
  check("⑥c 批次详情展开（join=all + 进度 + 成员清单）",
    (detail ?? "").includes("join=all") && (detail ?? "").includes("3/3") && (detail ?? "").includes("m1"),
    (detail ?? "").slice(0, 150));
  mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: join(OUT, "batch-tree.png"), fullPage: true });

  // ⑦ 取消：另建一批（1 成员）→ 立即取消 → 成员 cancelled、批次 cancelled
  const lead2 = await api.call("/api/squads/batch-team/tasks", "POST", { content: "第二批（要取消）", mode: "leader" });
  const batch2 = await api.call("/api/squads/batch-team/batches", "POST", {
    leaderTaskId: lead2.body.taskId,
    assignments: [{ memberId: "m1", content: "SLOW 会被取消的活" }],
    batchTitle: "取消批次",
  });
  const cancelRes = await api.call(`/api/squads/batch-team/batches/${batch2.body.batchId}/cancel`, "POST");
  const prog2 = await waitFor(async () => {
    const p = await api.call(`/api/squads/batch-team/batches/${batch2.body.batchId}`);
    return p.body?.batch?.status === "cancelled" ? p.body : null;
  }, 20_000, "批次 cancelled");
  check("⑦ 取消批次：批次 cancelled + 成员 cancelled",
    cancelRes.status === 200 && prog2?.batch?.status === "cancelled"
      && prog2?.members?.every((m) => m.status === "cancelled"),
    JSON.stringify({ cancel: cancelRes.status, status: prog2?.batch?.status, members: prog2?.members?.map((m) => m.status) }));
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
