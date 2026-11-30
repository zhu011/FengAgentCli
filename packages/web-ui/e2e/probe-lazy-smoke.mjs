// 懒探测（#4 收尾：探测懒加载 + 默认 on）e2e — 真后端。
// 用法：node packages/web-ui/e2e/probe-lazy-smoke.mjs
// 前置：bun run build:web-ui
//
// 覆盖（前端契约）：
//   ① API 层：注册但未探测的 runtime，GET /api/runtimes 返回 probeStatus=unprobed
//      （灰态前置；服务端启动不探测的断言在 DSH 的单测里，本 e2e 只管前端行为）；
//   ② chat 页不触发探测：纯对话页不发任何 /runtimes/probe 请求（网络监听 0 次）；
//   ③ 进团队页才探测：进入 ?view=teams（运行时/成员库子视图）后恰好触发一次
//      POST /api/runtimes/probe（TeamsPage 挂载时一次，非轮询）；
//   ④ 未探测灰态：页面上后注册的 runtime 卡片显示灰色「未探测」chip，
//      不显示红色错误。

import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const REPO = process.env.FENG_REPO ?? "D:/AgentCode/FengAgentCli";
const PORT = 4243;
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = process.env.E2E_SHOT_DIR ?? join(REPO, ".verify-lazy");

const dataRoot = mkdtempSync(join(tmpdir(), "feng-lazy-e2e-"));
mkdirSync(join(dataRoot, "packages/web-ui"), { recursive: true });
symlinkSync(join(REPO, "packages/web-ui/dist"), join(dataRoot, "packages/web-ui/dist"), "junction");

const serverProc = spawn("bun", [join(REPO, "packages/server/src/entry.ts")], {
  cwd: dataRoot,
  env: {
    ...process.env,
    FENG_DATA_DIR: dataRoot,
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

let passed = 0, failed = 0;
const check = (n, ok) => { console.log((ok ? "PASS " : "FAIL ") + n); ok ? passed++ : failed++; };

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
/** 捕获所有探测类请求（进团队页才该出现） */
const probeRequests = [];
page.on("request", (req) => {
  const url = req.url();
  if (url.includes("/api/runtimes/probe") || (url.includes("/api/runtimes") && url.includes("probe=1"))) {
    probeRequests.push(`${req.method()} ${url}`);
  }
});

try {
  await waitReady();

  // ① 注册但未探测 → probeStatus=unprobed（命令须真实存在：注册有 PATH 校验；
  //    探测留给进团队页，注册时不探测）
  const reg = await fetch(`${BASE}/api/runtimes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "lazy-x", command: process.execPath, args: ["acp"] }),
  });
  const cards1 = await (await fetch(`${BASE}/api/runtimes`)).json();
  const lazyX = cards1.find((r) => r.name === "lazy-x");
  check("① 注册未探测：probeStatus=unprobed（不探测、不报错）",
    reg.status === 201 && lazyX?.probeStatus === "unprobed" && !lazyX?.probeError);

  // ② chat 页不触发探测（纯对话 2.5s 网络监听）
  await page.goto(`${BASE}/?view=chat`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("textarea, .chat-input, .gr-layout", { timeout: 15_000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 2500));
  check("② chat 页零探测请求（网络监听 0 次）", probeRequests.length === 0);

  // ③ 进团队页（成员库 = 运行时卡片）才触发探测：恰好一次 POST /api/runtimes/probe
  await page.goto(`${BASE}/?view=teams&sub=members`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="runtime-card"]', { timeout: 15_000 });
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="runtime-card"]').length > 0,
    null, { timeout: 15_000 },
  );
  await new Promise((r) => setTimeout(r, 1500));
  check("③ 进团队页触发一次探测（POST /api/runtimes/probe ≥ 1 次且非轮询节流）",
    probeRequests.length >= 1 && probeRequests.length <= 2);
  // lazy-x 被探测后：node 不是 ACP server → unreachable（真配置问题），不再是未探测
  const lazyXAfter = await (await fetch(`${BASE}/api/runtimes`)).json();
  const lazyXCard = lazyXAfter.find((r) => r.name === "lazy-x");
  check("③b 探测后 lazy-x 收敛为 unreachable（真配置问题，非灰态）",
    lazyXCard?.probeStatus === "unreachable" && Boolean(lazyXCard?.probeError));

  // ④ 未探测灰态：页面上后注册一个新 runtime → 轮询刷新后卡片显示灰「未探测」而非红错
  await fetch(`${BASE}/api/runtimes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "lazy-y", command: process.execPath, args: ["acp"] }),
  });
  await page.waitForSelector('[data-runtime-name="lazy-y"]', { timeout: 12_000 });
  await page.waitForFunction(
    () => document.querySelector('[data-runtime-name="lazy-y"]')?.textContent?.includes("未探测"),
    null, { timeout: 12_000 },
  );
  const lazyYCard = await page.locator('[data-runtime-name="lazy-y"]').textContent();
  check("④ 未探测灰态：新注册卡片显示「未探测」chip、无红色错误",
    (lazyYCard ?? "").includes("未探测") && !(lazyYCard ?? "").includes("不可达"));

  mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: join(OUT, "probe-lazy-members.png"), fullPage: true });
  check("截图完成", true);
} finally {
  await browser.close().catch(() => {});
  try { process.kill(-serverProc.pid); } catch { /* already gone */ }
  for (const d of [dataRoot]) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* Windows 句柄延迟 */ }
  }
}
console.log(failed === 0 ? `ALL PASS (${passed})` : `${failed} FAILED / ${passed} passed`);
process.exit(failed === 0 ? 0 : 1);
