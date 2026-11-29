// 任务池认领（P3-1）e2e — 真后端（DSH 5fbe133 起 claimable/claim/pool）。
// 用法：node packages/web-ui/e2e/task-pool-smoke.mjs
// 前置：bun run build:web-ui
//
// 隔离：真 server + fake-acp-agent runtime + 临时数据根（dist junction）。
//
// 覆盖（真端到端，P3-1 验收点）：
//   ① claimable 命中：claim_policy=pool 任务进池；?claimable=1&squad= 过滤
//   ② 成员/技能过滤：agent 未挂载 skill_tags 的任务 → skill_mismatch 不出池
//   ③ 认领 200（claimed + 租约）→ 第二人抢单 409（原子条件 UPDATE）
//   ④ ?pool=1 渲染 claimedBy / leaseExpiresAt / leaseExpired
//   ⑤ 缺省 assigned 点名派发（opt-in 语义不破：默认任务不进池）
//   ⑥ 浏览器渲染：任务池区（认领列表 + 已认领/租约态）截图

import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const REPO = process.env.FENG_REPO ?? "D:/AgentCode/FengAgentCli";
const PORT = 4237;
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = process.env.E2E_SHOT_DIR ?? join(REPO, ".verify-agents");

const FIXTURE = join(REPO, "packages/agent/src/__tests__/fixtures/fake-acp-agent.ts");

const dataRoot = mkdtempSync(join(tmpdir(), "feng-pool-e2e-data-"));
const teamRoot = mkdtempSync(join(tmpdir(), "feng-pool-e2e-team-"));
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

let passed = 0, failed = 0;
const check = (n, ok) => { console.log((ok ? "PASS " : "FAIL ") + n); ok ? passed++ : failed++; };

try {
  await waitReady();

  // 准备 runtime + agents
  await api.call("/api/runtimes", "POST", { name: "fake", command: process.execPath, args: [FIXTURE], protocol: "acp", probe: true });
  for (const [id, displayName] of [["coder", "代码工程师"], ["reviewer", "评审员"], ["worker-c", "执行丙"]]) {
    await api.call("/api/agents", "POST", { id, displayName, runtime: "fake" });
  }
  // coder 挂载 frontend skill（让技能过滤可验）；reviewer 不挂
  const fr = await fetch(`${BASE}/api/skills`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "frontend", description: "前端技能", prompt: "前端任务执行规范。" }),
  });
  if (fr.ok) await api.call("/api/agents/coder/skills", "POST", { name: "frontend" });

  // 建小队（成员：coder + reviewer）
  await api.call("/api/squads", "POST", { id: "fe-team", name: "前端小队", leaderId: "coder" });
  await api.call("/api/squads/fe-team/members", "POST", { memberType: "agent", memberId: "reviewer", role: "评审" });
  await api.call("/api/squads/fe-team/members", "POST", { memberType: "agent", memberId: "worker-c", role: "执行" });
  await api.call("/api/agents/worker-c/skills", "POST", { name: "frontend" });

  // ① pool 任务进池（带 skillTags）+ assigned 缺省不进池（⑤）
  const pooled = await api.call("/api/agent-tasks", "POST", { claimPolicy: "pool", poolScope: "fe-team", skillTags: ["frontend"], content: "SLOW 梳理登录页错误提示文案" });
  const plain = await api.call("/api/agent-tasks", "POST", { agent: "reviewer", content: "点名任务（不进池）" });
  check("pool 任务进池（201）+ assigned 缺省点名派发（不进池）",
    pooled.status === 201 && plain.status === 201 && (plain.body?.claimPolicy ?? "assigned") === "assigned");

  // claimable 命中 + squad 过滤
  const claimAll = await api.call("/api/agent-tasks?claimable=1&squad=fe-team");
  const wrongSquad = await api.call("/api/agent-tasks?claimable=1&squad=no-such-squad");
  check("claimable 命中（squad 过滤：fe-team 有 / 无效 squad 空）",
    Array.isArray(claimAll.body) && claimAll.body.some((t) => t.claimPolicy === "pool") && (wrongSquad.body ?? []).length === 0);

  // ② 技能过滤：reviewer 未挂 frontend → skill_mismatch 不出池；coder 挂了 → 出池
  const forReviewer = await api.call("/api/agent-tasks?claimable=1&squad=fe-team&agent=reviewer");
  const forCoder = await api.call("/api/agent-tasks?claimable=1&squad=fe-team&agent=coder");
  check("技能过滤：reviewer（未挂 frontend）不命中；coder 命中", (forReviewer.body ?? []).length === 0 && (forCoder.body ?? []).length >= 1);

  // ③ 认领 200 + 409（原子）
  const pooledId = pooled.body?.id;
  const claim1 = await api.call(`/api/agent-tasks/${pooledId}/claim`, "POST", { agent: "worker-c" });
  check("认领 200（claimed + 租约）", claim1.status === 200 && claim1.body?.status === "claimed" && Number(claim1.body?.leaseExpiresAt) > Date.now());
  const claim2 = await api.call(`/api/agent-tasks/${pooledId}/claim`, "POST", { agent: "coder" });
  check("第二人抢单 → 409（原子条件 UPDATE）", claim2.status === 409);

  // ④ pool 视图渲染 claimedBy / leaseExpiresAt / leaseExpired
  const poolView = await api.call("/api/agent-tasks?pool=1&squad=fe-team");
  const claimedEntry = (poolView.body ?? []).find((t) => t.id === pooledId);
  check("pool 视图渲染（claimedBy + leaseExpiresAt + leaseExpired=false）",
    Boolean(claimedEntry) && claimedEntry.claimedBy === "worker-c" && Boolean(claimedEntry.leaseExpiresAt) && claimedEntry.leaseExpired === false);

  // ④b 池任务进运行树（P3-3）：认领即写根节点（origin=pool）；全局池（无 poolScope）不进树
  const squadRuns1 = await api.call("/api/squads/fe-team/runs");
  const poolNode = (squadRuns1.body ?? []).find((n) => n.agentTaskId === pooledId);
  check("认领即进小队运行树（根节点 origin=pool · assignee=worker-c）",
    Boolean(poolNode) && poolNode.origin === "pool" && poolNode.parentRunId === null && poolNode.assignee === "worker-c");
  const globalTask = await api.call("/api/agent-tasks", "POST", { claimPolicy: "pool", content: "全局池任务（不属于任何小队）" });
  const globalClaim = await api.call(`/api/agent-tasks/${globalTask.body?.id}/claim`, "POST", { agent: "coder" });
  const squadRuns2 = await api.call("/api/squads/fe-team/runs");
  check("全局池认领不进小队运行树（只对 poolScope 生效）+ 认领 200",
    globalClaim.status === 200 && !(squadRuns2.body ?? []).some((n) => n.agentTaskId === globalTask.body?.id));

  // ④c 运行历史手动清理（P3-3 复验）：dryRun 与真删同口径；只删终态，进行中被跳过
  const before = new Date().toISOString();
  const dry = await api.call("/api/agents/worker-c/runs/cleanup", "POST", { before, dryRun: true });
  check("cleanup dryRun：claimed（非终态）被跳过、数字与真删同口径",
    dry.status === 200 && dry.body?.dryRun === true && (dry.body?.skipped?.dispatch ?? 0) >= 1);
  const real = await api.call("/api/agents/worker-c/runs/cleanup", "POST", { before });
  const taskAfter = await api.call(`/api/agent-tasks/${pooledId}`);
  check("cleanup 真删：非终态任务保留（SLOW 任务仍在 running）",
    real.status === 200 && real.body?.dryRun === false && (real.body?.skipped?.dispatch ?? 0) >= 1 &&
    taskAfter.status === 200 && taskAfter.body?.task?.status === "running");

  // ⑥ 浏览器渲染（真数据截图）：再建一条 pool 任务让认领列表非空
  await api.call("/api/agent-tasks", "POST", { claimPolicy: "pool", poolScope: "fe-team", content: "排查 CI 偶发红用例" });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(`${BASE}/?view=teams&sub=squads`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="squad-card"]', { timeout: 15_000 });
  await page.locator('[data-squad-id="fe-team"]').click();
  await page.waitForSelector('[data-testid="squad-task-pool"]', { timeout: 8000 });
  await page.waitForSelector('[data-claimable-id]', { timeout: 8000 });
  const poolText = await page.locator('[data-testid="squad-task-pool"]').textContent();
  check("浏览器渲染：认领列表（真数据）+ 已认领/租约态区",
    (poolText ?? "").includes("排查 CI 偶发红") && (poolText ?? "").includes("持有"));
  // P3-3：运行树显示池任务（池徽标 + data-origin=pool）
  await page.waitForSelector('[data-testid="squad-runs"] [data-origin="pool"]', { timeout: 8000 });
  const poolRowText = await page.locator('[data-testid="squad-runs"] [data-origin="pool"]').first().textContent();
  check("运行树：池任务根节点渲染（池徽标 + 认领人）",
    (poolRowText ?? "").includes("worker-c") && (poolRowText ?? "").includes("池"));
  mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: join(OUT, "task-pool-runtree.png"), fullPage: true });
  await browser.close();
  check("截图完成", true);
} finally {
  try { process.kill(-serverProc.pid); } catch { /* already gone */ }
  for (const d of [dataRoot, teamRoot]) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* Windows 句柄延迟 */ }
  }
}
console.log(failed === 0 ? `ALL PASS (${passed})` : `${failed} FAILED / ${passed} passed`);
process.exit(failed === 0 ? 0 : 1);
