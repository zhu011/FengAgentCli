// MCP 配置面板（P3-2 前端）e2e — 真后端（DSH 2dcb92f 起 /api/agents/:id/mcp CRUD + probe）。
// 用法：node packages/web-ui/e2e/mcp-smoke.mjs
// 前置：bun run build:web-ui
//
// 隔离：真 server + 临时数据根（dist junction），照 task-pool-smoke 模式。
//
// 覆盖（P3-2 前端验收点，全部走浏览器 UI）：
//   ① 配置页「MCP」区渲染 + 空态
//   ② UI 添加 stdio server（repo 自带 fake-mcp-server.ts fixture）→ 列表出现 + 已挂载徽章 + mcp.json 落盘
//   ③ 敏感值口径：env 落盘（mcp.json 有值）但 API 视图只回 key（envKeys），值不出现在响应
//   ④ 测试连接（probe）：fake server → connected + 工具清单（echo）；broken → error 原样展示
//   ⑤ 重名 409 原样展示
//   ⑥ 启停：停用 → 未启用 + mounted 摘除；启用 → 已挂载
//   ⑦ 删除 → 列表移除（mcp.json 条目消失）→ 空态回归

import { spawn, execSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const REPO = process.env.FENG_REPO ?? "D:/AgentCode/FengAgentCli";
const PORT = 4241;
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = process.env.E2E_SHOT_DIR ?? join(REPO, ".verify-mcp");

const MCP_FIXTURE = join(REPO, "packages/server/src/__tests__/fixtures/fake-mcp-server.ts");

/** e2e 跑在 node 下（process.execPath 是 node，跑不了 TS fixture）——解析 bun 绝对路径给 stdio command */
function resolveBun() {
  try {
    return execSync("where bun", { windowsHide: true }).toString().split(/\r?\n/)[0].trim();
  } catch {
    return "bun";
  }
}
const BUN = resolveBun();

const dataRoot = mkdtempSync(join(tmpdir(), "feng-mcp-e2e-data-"));
mkdirSync(join(dataRoot, "packages/web-ui"), { recursive: true });
symlinkSync(join(REPO, "packages/web-ui/dist"), join(dataRoot, "packages/web-ui/dist"), "junction");

const serverProc = spawn(BUN, [join(REPO, "packages/server/src/entry.ts")], {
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

/** mcp.json（落盘校验） */
function mcpJson() {
  const f = join(dataRoot, "agents", "mcp-bot", "mcp.json");
  try {
    return JSON.parse(readFileSync(f, "utf-8"));
  } catch {
    return null;
  }
}

let passed = 0, failed = 0;
const check = (n, ok) => { console.log((ok ? "PASS " : "FAIL ") + n); ok ? passed++ : failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

try {
  await waitReady();

  // 被测智能体（配置页不依赖 runtime 绑定，无需注册 runtime）
  const created = await fetch(`${BASE}/api/agents`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "mcp-bot", displayName: "MCP 配置测试员" }),
  });
  check("前置：创建智能体 mcp-bot", created.status === 201);

  // ① 深链 → 详情 → 配置页 → MCP 区空态
  await page.goto(`${BASE}/?view=teams&sub=agents`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-agent-id="mcp-bot"]', { timeout: 15_000 });
  await page.locator('[data-agent-id="mcp-bot"]').click();
  await page.waitForSelector('[data-testid="agent-overview"]', { timeout: 8000 });
  await page.locator('.tm-subnav__chip', { hasText: "配置" }).click();
  await page.waitForSelector('[data-testid="agent-mcp"]', { timeout: 5000 });
  await page.waitForSelector('[data-testid="mcp-empty"]', { timeout: 5000 });
  check("① 配置页「MCP」区渲染 + 空态", true);

  // ② UI 添加 stdio server（fake-mcp fixture + 一条 env 敏感值）
  await page.locator('button', { hasText: "添加 server" }).click();
  await page.waitForSelector('[data-testid="mcp-add-form"]', { timeout: 5000 });
  await page.locator('[aria-label="MCP 名称"]').fill("fake-mcp");
  await page.locator('[aria-label="MCP command"]').fill(BUN);
  await page.locator('[aria-label="MCP args"]').fill(MCP_FIXTURE);
  await page.locator('[data-testid="mcp-add-form"] textarea').fill("SECRET_TOKEN=topsecret-xyz-123");
  await page.getByRole("button", { name: "添加", exact: true }).click();
  await page.waitForSelector('[data-mcp-name="fake-mcp"]', { timeout: 8000 });
  const rowText = await page.locator('[data-mcp-name="fake-mcp"]').textContent();
  check("② 添加后列表出现 + stdio·已挂载徽章 + env key 计数",
    (rowText ?? "").includes("stdio") && (rowText ?? "").includes("已挂载") && (rowText ?? "").includes("env 1"));

  // ③ 敏感值口径：落盘有值、API 视图只有 key
  const fileView = mcpJson();
  const listView = await (await fetch(`${BASE}/api/agents/mcp-bot/mcp`)).json();
  const listRaw = JSON.stringify(listView);
  check("③ mcp.json 落盘（command/env 值在内）+ API 视图只回 key（值不泄漏）",
    fileView?.servers?.["fake-mcp"]?.command === BUN &&
    fileView?.servers?.["fake-mcp"]?.env?.SECRET_TOKEN === "topsecret-xyz-123" &&
    Array.isArray(listView) && listView[0]?.envKeys?.includes("SECRET_TOKEN") &&
    !listRaw.includes("topsecret-xyz-123"));

  // ⑤ 重名 409 原样展示（先于 probe，复用已开的表单思路）
  await page.locator('button', { hasText: "添加 server" }).click();
  await page.waitForSelector('[data-testid="mcp-add-form"]', { timeout: 5000 });
  await page.locator('[aria-label="MCP 名称"]').fill("fake-mcp");
  await page.locator('[aria-label="MCP command"]').fill(BUN);
  await page.getByRole("button", { name: "添加", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="agent-mcp"] .ag-page__hint--error')?.textContent?.includes("已存在"),
    null, { timeout: 8000 },
  );
  check("⑤ 重名 → 409 原样展示", true);
  await page.locator('button', { hasText: "收起表单" }).click();
  await sleep(200);

  // ④ 测试连接：fake server → connected + 工具清单
  await page.locator('[data-mcp-name="fake-mcp"] button', { hasText: "测试连接" }).click();
  await page.waitForSelector('[data-testid="mcp-probe-result"]', { timeout: 30_000 });
  const probeText = await page.locator('[data-testid="mcp-probe-result"]').textContent();
  check("④ probe connected：连接成功 + 工具数与清单（echo）",
    (probeText ?? "").includes("连接成功") && (probeText ?? "").includes("echo"));

  mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: join(OUT, "mcp-pane-probe-ok.png"), fullPage: true });

  // ④b 测试连接：broken → error 原样展示（连不上不崩、不 500）
  await page.locator('button', { hasText: "添加 server" }).click();
  await page.waitForSelector('[data-testid="mcp-add-form"]', { timeout: 5000 });
  await page.locator('[aria-label="MCP 名称"]').fill("broken");
  await page.locator('[aria-label="MCP command"]').fill("no-such-mcp-binary");
  await page.getByRole("button", { name: "添加", exact: true }).click();
  await page.waitForSelector('[data-mcp-name="broken"]', { timeout: 8000 });
  await page.locator('[data-mcp-name="broken"] button', { hasText: "测试连接" }).click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="mcp-probe-result"]')?.textContent?.includes("连接失败"),
    null, { timeout: 30_000 },
  );
  check("④b probe error：失败原因原样展示", true);
  await page.screenshot({ path: join(OUT, "mcp-pane-probe-error.png"), fullPage: true });

  // ⑥ 启停：停用 → 未启用 + mounted 摘除；启用 → 回已挂载
  await page.locator('[data-mcp-name="fake-mcp"] button', { hasText: "停用" }).click();
  await page.waitForFunction(
    () => document.querySelector('[data-mcp-name="fake-mcp"]')?.textContent?.includes("未启用"),
    null, { timeout: 8000 },
  );
  const listDisabled = await (await fetch(`${BASE}/api/agents/mcp-bot/mcp`)).json();
  check("⑥ 停用 → 徽章未启用 + API mounted=false",
    listDisabled.find((s) => s.name === "fake-mcp")?.mounted === false);
  await page.locator('[data-mcp-name="fake-mcp"] button', { hasText: "启用" }).click();
  await page.waitForFunction(
    () => document.querySelector('[data-mcp-name="fake-mcp"]')?.textContent?.includes("已挂载"),
    null, { timeout: 8000 },
  );
  check("⑥b 启用 → 徽章回已挂载", true);

  // ⑦ 删除：两个都删 → 列表空态回归 + mcp.json 条目消失
  for (const name of ["fake-mcp", "broken"]) {
    await page.locator(`[data-mcp-name="${name}"] button`, { hasText: "删除" }).click();
    await page.waitForFunction(
      (n) => !document.querySelector(`[data-mcp-name="${n}"]`),
      name, { timeout: 8000 },
    );
  }
  await page.waitForSelector('[data-testid="mcp-empty"]', { timeout: 5000 });
  const fileAfter = mcpJson();
  const serversLeft = fileAfter ? Object.keys(fileAfter.servers ?? {}) : [];
  check("⑦ 删除 → 空态回归 + mcp.json 无残留条目", serversLeft.length === 0);

  await page.screenshot({ path: join(OUT, "mcp-pane-empty-after-delete.png"), fullPage: true });
} finally {
  await browser.close().catch(() => {});
  try { process.kill(-serverProc.pid); } catch { /* already gone */ }
  for (const d of [dataRoot]) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* Windows 句柄延迟 */ }
  }
}
console.log(failed === 0 ? `ALL PASS (${passed})` : `${failed} FAILED / ${passed} passed`);
process.exit(failed === 0 ? 0 : 1);
