// 本机 agent CLI 自动发现 e2e — 真后端（`GET /api/runtimes/available` + 发现→注册→绑定→探测）。
// 用法：node packages/web-ui/e2e/runtime-discovery-smoke.mjs（或 bun run smoke:discovery）
//
// 桩 CLI 用 `where bun` 解析出的 bun 拉起夹具（不再依赖 process.execPath），
// 因此本文件在 node（playwright/Windows 兼容）与 bun 下都能跑；
// 浏览器段（⑧-⑪）需要 playwright，用 node 跑。
//
// 覆盖（真端到端，不烧真实模型）：
//   ① 进页只扫 PATH：claude / kimi / traecli 各出一条 discovered（真实 .cmd 路径），
//      installed / supported 为 true、status=unprobed、registered=false；
//   ② 发现 ≠ 可用：gemini 列出来但 status=unsupported（不冒充可绑定）；
//   ③ 零 spawn：列表接口调用后桩 CLI 的 marker 文件不存在；
//   ④ 选中 → POST /api/runtimes（用发现项 name/command/args/protocol 预填）→ 201；
//   ⑤ 绑定 → PATCH /api/agents/:id {runtime} → agent.md 真落盘；
//   ⑥ 探测 → POST /api/runtimes/:name/probe → probeStatus=ok（桩进程真跑过，marker 出现）；
//   ⑦ 再看列表：这三条变成 source=registered / status=ok（发现与注册合流，不重复列）。
//   ⑧ 浏览器下拉（KG）：配置页下拉列出 discovered fengagent（「未注册，选中即注册」）；
//   ⑨ gemini 选项「已安装 · 不支持」且禁选；选中 fengagent → 保存绑定 →
//      前端自动注册（POST /api/runtimes）+ 绑定落盘 agent.md；
//   ⑩ 探测变绿 → available 合流 registered/ok 不重复；成员库卡片在线。
//
// 隔离：临时 FENG_DATA_DIR + 临时 PATH 桩目录（桩目录在前，本机真 claude/kimi 不会抢）。
import { spawn, execSync } from "node:child_process";
import { delimiter, join } from "node:path";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { chromium } from "playwright";

const REPO = process.env.FENG_REPO ?? "D:/AgentCode/FengAgentCli";
const PORT = 4231;
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = process.env.E2E_SHOT_DIR ?? join(REPO, ".verify-discovery");

/** 桩 CLI 用 bun 拉起 TS 夹具；node 跑时 process.execPath 是 node，得显式找 bun */
function resolveBun() {
  try {
    return execSync("where bun", { windowsHide: true }).toString().split(/\r?\n/)[0].trim();
  } catch {
    return "bun";
  }
}

const dataRoot = mkdtempSync(join(tmpdir(), "feng-discovery-e2e-data-"));
const stubDir = mkdtempSync(join(tmpdir(), "feng-discovery-e2e-bin-"));
const marker = join(stubDir, "executed.marker");

// 预置「空注册表」：默认注册表本来就含 kimi/claude（预置可选），那样它们会是
// registered 而不是 discovered。这里要验的是**发现链路**，所以从「一个都没注册」开始
// （等价于用户把预置项删掉 / 新机器上还没注册过的状态）。
writeFileSync(join(dataRoot, "runtimes.json"), `${JSON.stringify({ runtimes: [], probes: {} }, null, 2)}\n`, "utf-8");

const ACP_FIXTURE = join(REPO, "packages/agent/src/__tests__/fixtures/fake-acp-agent.ts");
const CLAUDE_FIXTURE = join(REPO, "packages/agent/src/__tests__/fixtures/fake-claude-stream-json.ts");

/**
 * 造一个桩 CLI：Windows 是 `.cmd`（npm 全局安装的真实形状），类 Unix 是可执行脚本。
 * @param {string} name 命令名
 * @param {string} fixture 要跑的夹具
 * @param {boolean} touchMarker 被执行时写 marker（用来证明「列表零 spawn / 探测真 spawn」）
 */
function writeStub(name, fixture, touchMarker) {
  const bun = resolveBun();
  if (process.platform === "win32") {
    const file = join(stubDir, `${name}.cmd`);
    const lines = ["@echo off"];
    if (touchMarker) lines.push(`>"${marker}" echo ran`);
    lines.push(`"${bun}" "${fixture}" %*`);
    writeFileSync(file, `${lines.join("\r\n")}\r\n`, "utf-8");
    return file;
  }
  const file = join(stubDir, name);
  const lines = ["#!/bin/sh"];
  if (touchMarker) lines.push(`echo ran > "${marker}"`);
  lines.push(`exec "${bun}" "${fixture}" "$@"`);
  writeFileSync(file, `${lines.join("\n")}\n`, "utf-8");
  chmodSync(file, 0o755);
  return file;
}

const stubs = {
  claude: writeStub("claude", CLAUDE_FIXTURE, true),
  kimi: writeStub("kimi", ACP_FIXTURE, true),
  traecli: writeStub("traecli", ACP_FIXTURE, true),
  gemini: writeStub("gemini", ACP_FIXTURE, false),
  // KG 浏览器段专用：API 段不注册它，保持 discovered 到浏览器下拉里再消费
  fengagent: writeStub("fengagent", ACP_FIXTURE, false),
};

const serverProc = spawn("bun", [join(REPO, "packages/server/src/entry.ts")], {
  cwd: REPO,
  env: {
    ...process.env,
    FENG_DATA_DIR: dataRoot,
    FENG_SERVER_PORT: String(PORT),
    FENG_SERVER_HOST: "127.0.0.1",
    // 桩目录在前：发现的 claude/kimi/traecli 一定是桩，不受本机真实安装影响
    PATH: `${stubDir}${delimiter}${process.env.PATH ?? ""}`,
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
    } catch {
      /* not ready */
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`server 未就绪\n${serverLog.slice(-8).join("")}`);
}

async function getJson(path) {
  const res = await fetch(`${BASE}${path}`);
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

async function sendJson(path, method, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

function agentMd(id) {
  try {
    return readFileSync(join(dataRoot, "agents", id, "agent.md"), "utf-8");
  } catch {
    return null;
  }
}

let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
  if (ok) passed++;
  else failed++;
};

const NAMES = ["claude", "kimi", "traecli"];

try {
  await waitReady();

  // ① 进页只扫 PATH：三条 discovered
  const first = await getJson("/api/runtimes/available");
  check("GET /api/runtimes/available → 200 数组", first.status === 200 && Array.isArray(first.body), `status=${first.status}`);
  const byName = new Map((first.body ?? []).map((item) => [item.name, item]));

  for (const name of NAMES) {
    const item = byName.get(name);
    check(`${name}: 一条 discovered（未注册）`, item?.source === "discovered" && item?.registered === false, JSON.stringify(item));
    check(
      `${name}: 真实可执行路径（${process.platform === "win32" ? ".cmd" : "脚本"}，位于桩目录）`,
      typeof item?.command === "string" && item.command.startsWith(stubDir),
      item?.command,
    );
    check(
      `${name}: installed / supported / probeStatus 三个独立信号`,
      item?.installed === true && item?.supported === true && item?.status === "unprobed" && item?.probeStatus === "unprobed",
      JSON.stringify({ status: item?.status, probeStatus: item?.probeStatus }),
    );
  }

  // ② 发现 ≠ 可用
  const gemini = byName.get("gemini");
  check(
    "gemini: 列出来但 supported=false / status=unsupported（不冒充可绑定）",
    gemini?.supported === false && gemini?.status === "unsupported",
    JSON.stringify(gemini),
  );

  // ③ 零 spawn：列表接口跑完，桩一次都没被执行
  check("列表接口零 spawn（marker 不存在）", !markerExists());

  // ④ 选中 → 注册（预填发现项）
  for (const name of NAMES) {
    const item = byName.get(name);
    const created = await sendJson("/api/runtimes", "POST", {
      name: item.name,
      command: item.command,
      args: item.args,
      protocol: item.protocol,
    });
    check(`${name}: 选中 → POST /api/runtimes 201（预填 name/command/args/protocol）`, created.status === 201, `status=${created.status}`);
  }

  // ⑤ 绑定 + ⑥ 探测
  for (const name of NAMES) {
    const agentId = `bind-${name}`;
    const agent = await sendJson("/api/agents", "POST", {
      id: agentId,
      displayName: `绑定 ${name}`,
      runtime: null,
    });
    check(`${name}: 前置建智能体 ${agentId}`, agent.status === 201, `status=${agent.status}`);

    const bound = await sendJson(`/api/agents/${agentId}`, "PATCH", { runtime: name });
    check(`${name}: PATCH /api/agents/:id {runtime} 绑定成功`, bound.status === 200 && bound.body?.runtime === name, `status=${bound.status} body=${JSON.stringify(bound.body?.runtime)}`);
    check(`${name}: 绑定真落盘（agent.md frontmatter）`, (agentMd(agentId) ?? "").includes(`runtime: ${name}`), agentMd(agentId)?.slice(0, 60));

    const probed = await sendJson(`/api/runtimes/${name}/probe`, "POST", {});
    check(
      `${name}: 探测变绿（probeStatus=ok + 版本非空）`,
      probed.status === 200 && probed.body?.probeStatus === "ok" && typeof probed.body?.agentVersion === "string" && probed.body.agentVersion !== "",
      JSON.stringify({ status: probed.status, probeStatus: probed.body?.probeStatus, version: probed.body?.agentVersion, error: probed.body?.probeError }),
    );
  }

  // 探测确实 spawn 过（marker 出现）—— 与「列表零 spawn」互为对照
  check("探测真 spawn（marker 出现）", markerExists());

  // ⑦ 合流：再进列表，三条变 registered / ok，且不重复列
  const after = await getJson("/api/runtimes/available?refresh=1");
  const afterByName = new Map((after.body ?? []).map((item) => [item.name, item]));
  for (const name of NAMES) {
    const item = afterByName.get(name);
    const count = (after.body ?? []).filter((entry) => entry.name === name).length;
    check(
      `${name}: 注册后合流为 registered / status=ok（不重复列）`,
      item?.source === "registered" && item?.registered === true && item?.status === "ok" && count === 1,
      JSON.stringify({ source: item?.source, status: item?.status, count }),
    );
  }

  // ──────────────────────────────────────────────
  // ⑧-⑩ 浏览器全链（KG）：下拉 discovered → 选中即注册+绑定 → 探测变绿 → 合流
  // ──────────────────────────────────────────────
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    const uiBot = await sendJson("/api/agents", "POST", { id: "ui-bot", displayName: "下拉绑定测试员" });
    check("⑧ 前置：创建智能体 ui-bot", uiBot.status === 201, `status=${uiBot.status}`);

    await page.goto(`${BASE}/?view=teams&sub=agents`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-agent-id="ui-bot"]', { timeout: 15_000 });
    await page.locator('[data-agent-id="ui-bot"]').click();
    await page.waitForSelector('[data-testid="agent-overview"]', { timeout: 8000 });
    await page.locator('.tm-subnav__chip', { hasText: "配置" }).click();
    await page.waitForSelector('[data-testid="runtime-select"]', { timeout: 8000 });

    // ⑧ 下拉：discovered fengagent（未注册标记）+ 已注册三条（在线）
    const fengOpt = await page.locator('[data-testid="runtime-select"] option[value="fengagent"]').textContent();
    check("⑧ 下拉出现 discovered fengagent（未注册，选中即注册）",
      (fengOpt ?? "").includes("未注册，选中即注册"), fengOpt ?? "");
    const kimiOpt = await page.locator('[data-testid="runtime-select"] option[value="kimi"]').textContent();
    check("⑧b 已注册项带探测态（kimi · 在线）", (kimiOpt ?? "").includes("在线"), kimiOpt ?? "");

    // ⑧c 运行时页（原「成员库」）：发现区列出未注册 fengagent（可一键注册）与 gemini（不支持灰卡）
    await page.goto(`${BASE}/?view=teams&sub=members`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="discovered-grid"]', { timeout: 8000 });
    const fengCard = await page.locator('[data-discovered-name="fengagent"]').textContent();
    check("⑧c 运行时页发现区：fengagent 未注册卡（含一键注册）",
      (fengCard ?? "").includes("未注册") && (fengCard ?? "").includes("注册"), fengCard ?? "");
    const gemCard = await page.locator('[data-discovered-name="gemini"]').textContent();
    check("⑧d 运行时页发现区：gemini「已安装 · 不支持」灰卡", (gemCard ?? "").includes("已安装 · 不支持"), gemCard ?? "");
    mkdirSync(OUT, { recursive: true });
    await page.screenshot({ path: join(OUT, "discovery-runtime-page.png"), fullPage: true });

    // 回配置页继续绑定链
    await page.goto(`${BASE}/?view=teams&sub=agents`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-agent-id="ui-bot"]', { timeout: 15_000 });
    await page.locator('[data-agent-id="ui-bot"]').click();
    await page.waitForSelector('[data-testid="agent-overview"]', { timeout: 8000 });
    await page.locator('.tm-subnav__chip', { hasText: "配置" }).click();
    await page.waitForSelector('[data-testid="runtime-select"]', { timeout: 8000 });

    // ⑨ gemini：已安装 · 不支持，且禁选
    const gemini = page.locator('[data-testid="runtime-select"] option[value="gemini"]');
    check("⑨ gemini 选项「已安装 · 不支持」且禁选（不冒充可绑定）",
      ((await gemini.textContent()) ?? "").includes("已安装 · 不支持") && (await gemini.isDisabled()),
      (await gemini.textContent()) ?? "");

    // ⑨b 选中 fengagent → 保存绑定（前端自动 POST /api/runtimes 注册 + PATCH 绑定）
    await page.locator('[data-testid="runtime-select"]').selectOption("fengagent");
    await page.locator("button", { hasText: "保存绑定" }).click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="agent-config"] .ag-page__hint')?.textContent?.includes("已保存"),
      null, { timeout: 8000 },
    );
    check("⑨b 选中 fengagent → 前端自动注册 + 绑定落盘 agent.md",
      (agentMd("ui-bot") ?? "").includes("runtime: fengagent"), (agentMd("ui-bot") ?? "").slice(0, 80));

    // ⑩ 探测变绿 → available 合流 registered/ok 不重复
    const probed = await sendJson("/api/runtimes/fengagent/probe", "POST", {});
    check("⑩ fengagent 探测变绿（probeStatus=ok）",
      probed.status === 200 && probed.body?.probeStatus === "ok",
      JSON.stringify({ status: probed.status, probeStatus: probed.body?.probeStatus, error: probed.body?.probeError }));
    const merged = await getJson("/api/runtimes/available?refresh=1");
    const fengEntries = (merged.body ?? []).filter((e) => e.name === "fengagent");
    check("⑩b available 合流：fengagent 单条 registered/ok（不重复列）+ 探测版本回填",
      fengEntries.length === 1 && fengEntries[0]?.registered === true && fengEntries[0]?.status === "ok"
        && typeof fengEntries[0]?.version === "string" && fengEntries[0].version !== "",
      JSON.stringify(fengEntries.map((e) => ({ registered: e.registered, status: e.status, version: e.version }))));

    // ⑩c 成员库：fengagent 卡片渲染
    await page.goto(`${BASE}/?view=teams&sub=members`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-runtime-name="fengagent"]', { timeout: 15_000 });
    check("⑩c 运行时页：fengagent 注册卡片渲染", true);
    mkdirSync(OUT, { recursive: true });
    await page.screenshot({ path: join(OUT, "discovery-members.png"), fullPage: true });

    // ⑩d 重进配置页：fengagent 已是注册项（在线），不再带「未注册」
    await page.goto(`${BASE}/?view=teams&sub=agents`, { waitUntil: "domcontentloaded" });
    await page.locator('[data-agent-id="ui-bot"]').click();
    await page.waitForSelector('[data-testid="agent-overview"]', { timeout: 8000 });
    await page.locator('.tm-subnav__chip', { hasText: "配置" }).click();
    await page.waitForSelector('[data-testid="runtime-select"]', { timeout: 8000 });
    const fengAfter = await page.locator('[data-testid="runtime-select"] option[value="fengagent"]').textContent();
    check("⑩d 重进下拉：fengagent 已为注册项（在线，无未注册标记）",
      !(fengAfter ?? "").includes("未注册") && (fengAfter ?? "").includes("在线"), fengAfter ?? "");
    await page.screenshot({ path: join(OUT, "discovery-config-dropdown.png"), fullPage: true });
    check("截图完成", true);
  } finally {
    await browser.close().catch(() => {});
  }
} catch (err) {
  console.error("E2E 异常:", err);
  console.error(serverLog.slice(-15).join(""));
  failed++;
} finally {
  if (process.platform === "win32") {
    // detached 的子进程在 Windows 上要整棵树杀掉，否则 bun 会留着端口
    spawn("taskkill", ["/pid", String(serverProc.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-serverProc.pid, "SIGTERM");
    } catch {
      serverProc.kill();
    }
  }
  // 等子进程真正退出再清理（Windows 上目录/DB 句柄会短暂占住）
  await new Promise((r) => setTimeout(r, 1500));
  for (const dir of [dataRoot, stubDir]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理不是断言 */
    }
  }
}

function markerExists() {
  try {
    readFileSync(marker);
    return true;
  } catch {
    return false;
  }
}

console.log(`\n--- ${passed} passed, ${failed} failed ---`);
if (failed > 0) process.exit(1);
