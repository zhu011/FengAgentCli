#!/usr/bin/env bun
/**
 * scripts/smoke-binary.ts — 编译二进制冒烟（#5）
 *
 * 为什么需要它：`bun build --compile` 打出的单文件里，`import(String(id))`
 * 这类动态 import 的模块解析发生在**运行时**，相对路径 / workspace 包名不会
 * 进产物 —— 源码直跑全绿，二进制一启动就 `Cannot find module`。这类断链只在
 * 真二进制上暴露，所以必须用真实产物做冒烟，而不是源码测试。
 *
 * 检查项：
 * 1. （默认）执行 `bun run build:binary:current` 真编译当前平台；
 * 2. `dist/<binary> --version`：退出码 0，输出含 `FengAgentCli v`；
 * 3. 起 `dist/<binary> acp`，发一次 ACP `initialize`，必须收到
 *    `agentInfo` 响应（NDJSON over stdio）；
 * 4. 任一步的 stdout/stderr 出现 `Cannot find module` 直接失败（带原始输出）。
 *
 * 用法：
 *   bun run smoke:binary                 # 编译 + 冒烟
 *   bun run smoke:binary -- --skip-build # 复用 dist/ 里已有产物
 *   bun run smoke:binary -- --binary=dist/fengagent-win-x64.exe
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";

/** ACP initialize 请求（协议版本 1，与 packages/server/src/acp-stdio.ts 对齐） */
export const INITIALIZE_REQUEST = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: 1, clientCapabilities: {} },
});

/** 当前平台的默认产物名（与 scripts/build.ts 的 ALL_TARGETS 一致） */
export function binaryFileName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (platform === "win32") return "fengagent-win-x64.exe";
  if (platform === "darwin" && arch === "arm64") return "fengagent-darwin-arm64";
  return "fengagent-linux-x64";
}

/** 断链判定：二进制加载插件失败时 Bun 会把这个错误打到 stderr */
export function hasMissingModule(text: string): boolean {
  return /Cannot find module/i.test(text);
}

/** 冒烟结果 */
export interface SmokeCheck {
  ok: boolean;
  detail: string;
  /** 原始输出（失败时贴给用户看） */
  output?: string;
}

const ROOT = resolve(import.meta.dirname, "..");

/** 从子进程 stdout 读一行 NDJSON（带超时） */
async function readLine(
  stream: ReadableStream<Uint8Array>,
  timeoutMs: number,
): Promise<string | null> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + timeoutMs;

  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(1, deadline - Date.now());
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolveTimeout) =>
          setTimeout(() => resolveTimeout({ done: true, value: undefined }), remaining),
        ),
      ]);
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value ?? new Uint8Array(), { stream: true });
      const newline = buffer.indexOf("\n");
      if (newline >= 0) return buffer.slice(0, newline).trim();
    }
    return buffer.trim() || null;
  } finally {
    reader.releaseLock();
  }
}

/** 运行 `--version` 并检查输出 */
export async function checkVersion(binary: string): Promise<SmokeCheck> {
  const proc = Bun.spawn([binary, "--version"], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const output = `stdout:\n${stdout}\nstderr:\n${stderr}`;
  if (hasMissingModule(output)) {
    return { ok: false, detail: "二进制启动即 Cannot find module（插件动态 import 断链）", output };
  }
  if (proc.exitCode !== 0) {
    return { ok: false, detail: `--version 退出码 ${proc.exitCode}`, output };
  }
  if (!/FengAgentCli v/i.test(stdout)) {
    return { ok: false, detail: "--version 输出里没有 FengAgentCli 版本号", output };
  }
  return { ok: true, detail: stdout.trim() };
}

/** 起 ACP 服务，发一次 initialize，检查 agentInfo */
export async function checkAcpHandshake(
  binary: string,
  timeoutMs = 20_000,
): Promise<SmokeCheck> {
  const proc = Bun.spawn([binary, "acp"], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "pipe",
  });
  let stderrText = "";
  const stderrDrain = new Response(proc.stderr)
    .text()
    .then((text) => {
      stderrText = text;
    })
    .catch(() => {});

  try {
    proc.stdin.write(`${INITIALIZE_REQUEST}\n`);
    await proc.stdin.flush();

    const line = await readLine(proc.stdout, timeoutMs);
    if (!line) {
      return {
        ok: false,
        detail: "ACP initialize 无响应（超时或进程提前退出）",
        output: stderrText,
      };
    }
    if (hasMissingModule(line)) {
      return { ok: false, detail: "ACP 启动即 Cannot find module", output: line };
    }

    let response: {
      result?: { agentInfo?: { name?: string; version?: string } };
      error?: { message?: string };
    };
    try {
      response = JSON.parse(line) as typeof response;
    } catch {
      return { ok: false, detail: `initialize 响应不是 JSON：${line.slice(0, 200)}`, output: line };
    }
    if (response.error) {
      return { ok: false, detail: `initialize 返回错误：${response.error.message ?? "unknown"}` };
    }
    const name = response.result?.agentInfo?.name;
    if (!name) {
      return { ok: false, detail: "initialize 响应缺少 agentInfo.name", output: line };
    }
    return {
      ok: true,
      detail: `agentInfo: ${name} ${response.result?.agentInfo?.version ?? ""}`.trim(),
    };
  } finally {
    proc.kill();
    await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 3000))]);
    await stderrDrain;
  }
}

/** 编译当前平台的二进制 */
async function buildBinary(): Promise<number> {
  console.log("→ bun run build:binary:current");
  const proc = Bun.spawn(["bun", "run", "build:binary:current"], {
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
  });
  return await proc.exited;
}

/** CLI 参数 */
interface Options {
  skipBuild: boolean;
  binary: string;
}

function parseOptions(argv: string[]): Options {
  let skipBuild = false;
  let binary = resolve(ROOT, "dist", binaryFileName());
  for (const arg of argv) {
    if (arg === "--skip-build") skipBuild = true;
    else if (arg.startsWith("--binary=")) binary = resolve(ROOT, arg.slice("--binary=".length));
  }
  return { skipBuild, binary };
}

async function main(): Promise<number> {
  const options = parseOptions(process.argv.slice(2));

  if (!options.skipBuild) {
    const code = await buildBinary();
    if (code !== 0) {
      console.error(`✗ 编译失败（退出码 ${code}）`);
      return 1;
    }
  } else {
    console.log("→ 跳过编译（--skip-build），复用 dist/");
  }

  if (!existsSync(options.binary)) {
    console.error(`✗ 找不到二进制：${options.binary}`);
    return 1;
  }
  console.log(`\n→ 冒烟目标：${options.binary}\n`);

  const version = await checkVersion(options.binary);
  if (!version.ok) {
    console.error(`✗ --version 检查失败：${version.detail}`);
    if (version.output) console.error(version.output);
    return 1;
  }
  console.log(`✓ --version：${version.detail}`);

  const acp = await checkAcpHandshake(options.binary);
  if (!acp.ok) {
    console.error(`✗ ACP initialize 握手失败：${acp.detail}`);
    if (acp.output) console.error(acp.output);
    return 1;
  }
  console.log(`✓ ACP initialize：${acp.detail}`);

  console.log("\n✓ 二进制冒烟通过（--version + ACP initialize）");
  return 0;
}

if (import.meta.main) {
  process.exit(await main());
}
