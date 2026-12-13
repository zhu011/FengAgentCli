/**
 * @fengagent/cli — CLI 入口
 *
 * 命令行参数解析、模式路由：
 * - 默认 CLI 模式：Ink TUI 交互界面
 * - `serve` 子命令：WebUI 服务模式（Stage 3）
 * - `--print` 或 stdin 非 TTY（管道输入） → 非交互 print 模式
 *
 * 参考 PRD 第 4.2.6 节。
 */

import React from "react";
import { render } from "ink";
import { App } from "./tui/app.tsx";
import { parseArgs, getHelpText, VERSION, type ArgParseError } from "./args.ts";
import { createAgent } from "./create-agent.ts";
import { runPrintMode } from "./print-mode.ts";
import { ensureWindowsConsoleUtf8 } from "./tui/win-console.ts";
import type { Session } from "@fengagent/core";
import { createLogger } from "@fengagent/shared";

const log = createLogger("cli");

/**
 * CLI 入口函数。
 *
 * 从 process.argv 解析参数，根据模式路由：
 * 1. --help / --version → 输出帮助/版本后退出
 * 2. `serve` 子命令 → WebUI 服务模式（暂未实现）
 * 3. `--print` 或 stdin 非 TTY（管道输入） → 非交互 print 模式
 * 4. 默认 → Ink TUI 交互模式
 */
export async function main(argv: string[]): Promise<void> {
  // ACP stdio 模式下 stdout 是协议专用通道（换行分隔 JSON-RPC 帧）。
  // 必须在**任何**输出之前把 console / process.stdout 改道到 stderr：
  // @fengagent/shared 的 logger 用 console.log（stdout）输出 info 日志，
  // 哪怕只多一个字节，宿主的 NDJSON 解析就会失败，最终只报「进程退出」。
  const stdioAcpMode = argv.includes("acp") && !argv.includes("--acp-http");
  if (stdioAcpMode) {
    const { redirectConsoleToStderr } = await import("@fengagent/server/acp-stdio");
    redirectConsoleToStderr();
  }

  // Windows 中文控制台（代码页 936）下确保 UTF-8 输出，避免 TUI 中文/emoji 乱码
  ensureWindowsConsoleUtf8();

  log.info("main", `CLI start, args=${argv.join(" ").slice(0, 50)}`);
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    const e = err as ArgParseError;
    process.stderr.write(`Error: ${e.message}\n\n`);
    process.stderr.write(getHelpText() + "\n");
    process.exit(1);
  }

  // --help
  if (parsed.help) {
    process.stdout.write(getHelpText() + "\n");
    return;
  }

  // --version
  if (parsed.version) {
    process.stdout.write(`FengAgentCli v${VERSION}\n`);
    return;
  }

  // serve 子命令 — 启动 WebUI 服务（Phase 2/3：经 createRuntime 插件化装配）
  if (parsed.serve) {
    const { startServer, createRuntimeAgent } = await import("@fengagent/server");
    const { resolve } = await import("node:path");

    // 模型/工具/上下文/存储/图/loop 全部经 createRuntime 装配；
    // 每个会话一个 RuntimeAgent 实例，共享同一 runtime（ctx.storage / ctx.graph）
    const runtimeResult = await createRuntimeAgent({ enableIntegrations: true });
    const config = runtimeResult.config;

    log.info("main", `serve mode (createRuntime) provider=${config.provider}, model=${config.model}, autoApproveTools=${config.autoApproveTools}`);

    // 静态文件目录（web-ui 构建产物）
    const staticDir = resolve(
      new URL(".", import.meta.url).pathname,
      "../../web-ui/dist",
    );

    log.info("main", `serve mode starting, staticDir=${staticDir}`);
    startServer({
      config,
      createAgent: () => runtimeResult.makeAgent(),
      staticDir,
      // Phase 3：跨重启恢复历史会话（与 ctx.storage 同一份 SessionStore）
      sessionStore: runtimeResult.sessionStore ?? undefined,
      // per-message LLM-judge（评测模块 judgeMessage）
      llmClient: runtimeResult.llmClient,
      // P2 小队与负责人确认（/api/squads + /api/approvals）
      ...(runtimeResult.squadService
        ? { squads: { service: runtimeResult.squadService } }
        : {}),
      // P1 外部平台入站触发：GitHub 轮询 + 飞书 WS 长连接（/api/integrations）
      ...(runtimeResult.integrationService
        ? { integrations: { service: runtimeResult.integrationService } }
        : {}),
      // Permissions 面板「收回」：permissions.json 规则列表 / 撤销 + 撤销后重载
      permissionRules: {
        workdir: process.cwd(),
        reload: () => {
          runtimeResult.permissionChecker.reload();
        },
      },
    });
    return;
  }

  // acp 子命令 — 启动 ACP 服务（Multica 运行时集成）
  //
  // 两种传输：
  // - 默认 stdio JSON-RPC：Multica 守护进程把运行时当子进程拉起（`fengagent acp`），
  //   用 stdin/stdout 管道跑 ACP，stdout 专用于协议帧。
  // - `--acp-http`：旧 HTTP + SSE 服务，供 WebUI / 人工调试。
  if (parsed.acp) {
    const { startAcpMode } = await import("./acp-mode.ts");
    await startAcpMode({ http: parsed.acpHttp });
    return;
  }

  // runtime 子命令 — 注册/卸载 Multica 本地运行时（全局安装后 `fengagent runtime install`）
  if (parsed.runtime) {
    const {
      installRuntimeRegistration,
      uninstallRuntimeRegistration,
      runtimeRegistrationPath,
    } = await import("./runtime-install.ts");

    if (parsed.runtime === "install") {
      const { file, registration, credentials, launch } = installRuntimeRegistration({
        seedGlobalConfig: !parsed.noGlobalConfig,
        dev: parsed.dev,
      });
      process.stdout.write(`FengAgentCli 已注册为 Multica 本地运行时：\n  ${file}\n`);
      process.stdout.write(
        `Multica 应能检测到 "${registration.displayName}" 运行时（launchHeader: ${registration.launchHeader}）。\n`,
      );
      process.stdout.write(
        `启动命令：${[registration.command, ...registration.args].join(" ")}\n`,
      );
      // 命令来源（#5）：绝对路径不依赖守护进程 PATH；裸名必须明确警告
      if (launch.source === "binary") {
        process.stdout.write(
          "  来源：编译二进制的绝对路径 —— 不依赖 Multica 守护进程的 PATH。\n",
        );
      } else if (launch.source === "global-shim") {
        process.stdout.write(
          "  来源：全局命令解析出的绝对路径 —— 不依赖 Multica 守护进程的 PATH。\n",
        );
      } else if (launch.source === "node-launcher" || launch.source === "bun-source") {
        process.stdout.write(
          "  来源：当前解释器 + 源码入口的绝对路径。\n" +
            "  注意：这个检出目录（以及上面的解释器路径）移动或删除后，运行时将无法启动；" +
            "想彻底摆脱仓库依赖，请 `bun run build:binary:current` 后用二进制注册。\n",
        );
      }
      if (launch.warning) {
        process.stdout.write(`\n⚠ ${launch.warning}\n`);
      }
      if (parsed.dev) {
        process.stdout.write(
          "\n[dev 模式] 未要求全局安装：注册的是当前源码入口。\n" +
            "  注意：这个检出目录（以及上面的 bun 路径）移动或删除后，运行时将无法启动；" +
            "换回全局安装的版本请直接执行 `fengagent runtime install`。\n",
        );
      }
      // Multica 接入前置：注册文件只在 daemon 启动时读取，且 daemon 必须已认证
      process.stdout.write(
        "\nMultica 接入前置（少一步都可能「检测不到」）：\n" +
          "  1) multica setup / multica login   — 守护进程完成登录与 server 配置\n" +
          "  2) multica daemon restart          — 新注册文件在 daemon 启动时才读取\n" +
          "  3) multica runtime list            — 能看到 FengAgentCli 即注册成功\n" +
          "  若 runtime list 有、派任务时却 spawn 失败，看 daemon 日志里的 PATH / Executable not found。\n",
      );
      if (credentials) {
        process.stdout.write(
          `\n已把项目级 Provider 凭据补齐到全局配置（${credentials.keys.length} 项）：\n` +
            `  ${credentials.path}\n` +
            "  用途：Multica 每次对话都在全新的空工作目录里拉起运行时，只有全局配置在任何工作目录都可见。\n",
        );
      } else if (!parsed.noGlobalConfig) {
        process.stdout.write(
          "\n未补齐全局配置：当前目录未找到项目级 .fengagent/config.json 凭据，" +
            "或全局配置中对应项已存在（保持不覆盖）。\n",
        );
      }
    } else {
      const file = uninstallRuntimeRegistration();
      if (file) {
        process.stdout.write(`已移除 Multica 运行时注册：\n  ${file}\n`);
      } else {
        process.stdout.write(`未找到运行时注册文件：${runtimeRegistrationPath()}\n`);
      }
    }
    return;
  }

  // 构建 CLI 参数覆盖
  const cliOverrides: Record<string, unknown> = {};
  if (parsed.model) {
    cliOverrides.model = parsed.model;
  }
  if (parsed.port) {
    cliOverrides.serverPort = parsed.port;
  }

  // 创建 Agent
  let agentResult;
  try {
    agentResult = await createAgent({
      cliArgs: cliOverrides,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Failed to initialize agent: ${message}\n`);

    // 提供更友好的错误提示
    if (message.includes("API_KEY")) {
      process.stderr.write(
        "\nPlease set the appropriate API key environment variable.\n" +
          "  Anthropic: export ANTHROPIC_API_KEY=sk-...\n" +
          "  OpenAI:    export OPENAI_API_KEY=sk-...\n" +
          "  OpenAI-Compatible: export OPENAI_COMPATIBLE_API_KEY=... OPENAI_COMPATIBLE_BASE_URL=...\n",
      );
    }
    process.exit(1);
  }

  const { agent, sessionStore, mcpResult } = agentResult;

  // 恢复已有会话（如果指定了 --session）
  let initialSession: Session | undefined;
  if (parsed.session) {
    if (!sessionStore) {
      process.stderr.write(
        "Error: Session store is not available. Cannot resume session.\n",
      );
      process.exit(1);
    }
    const loaded = sessionStore.loadSession(parsed.session);
    if (!loaded) {
      process.stderr.write(
        `Error: Session "${parsed.session}" not found.\n`,
      );
      process.exit(1);
    }
    initialSession = loaded;
  }

  // 判断模式：--print 或 stdin 非 TTY → print 模式，否则 → TUI 模式
  const isPiped = !process.stdin.isTTY;

  if (isPiped || parsed.print) {
    // 非交互模式：stdin → stdout
    const input = parsed.positional.join(" ");
    await runPrintMode({
      agent,
      input: input || undefined,
      session: initialSession,
    });

    // 关闭会话存储
    sessionStore?.close();
    return;
  }

  // TUI 交互模式
  //
  // `exitOnCtrlC: false` 是有意的（#3「问问题直接中断」）：Ink 默认把 Ctrl+C
  // 当成「退出整个应用」，会在 App 自己的中断逻辑之前就卸载整棵 TUI ——
  // 生成中按 Ctrl+C 想「停这一轮」，结果整个 CLI 退出。关掉它，Ctrl+C 的语义
  // 交给 App：运行中 = 中断本轮并回 idle；空闲 = 退出（见 app.tsx useInput）。
  //
  // 同理，漏网的 Promise 拒绝也不该让界面直接消失（Bun 默认会结束进程）：
  // 记一行原因，TUI 继续跑（用户还能继续提问 / 退出）。
  process.on("unhandledRejection", (reason: unknown) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    process.stderr.write(`[fengagent] 未处理的异步错误（界面继续运行）: ${message}\n`);
  });
  const instance = render(
    React.createElement(App, {
      agent,
      initialSession,
      // MCP 连接状态透传进 App：/mcp list 直接读，/mcp reload 重连后刷新
      mcpResult,
      onExit: () => {
        sessionStore?.close();
        instance.unmount();
      },
    }),
    { exitOnCtrlC: false },
  );

  // 保持进程运行（Ink render 已经接管了终端）
  // Ink 会在退出时清理
}

// 直接运行入口
if (import.meta.main) {
  const argv = process.argv.slice(2);
  main(argv).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Fatal: ${message}\n`);
    process.exit(1);
  });
}
