/**
 * @fengagent/cli — `bun run setup` 交互式引导
 *
 * 目标：把「新用户第一次配 LLM 凭据」从「查文档 + 手写四个环境变量」变成几次回车。
 * 只做一件事：选 Provider → 填 Key（可改 Base URL / 模型）→ 写 `.env`。
 *
 * 纯逻辑（模板渲染、答案归一化、备份与写入）与终端 IO 分离，便于单测；
 * 终端入口是 `runSetupFromTerminal`，由 `scripts/setup.ts`（即 `bun run setup`）调用。
 *
 * 为什么不写成 `fengagent setup` 子命令：这一步发生在「还没配好 Key、甚至还没装
 * 全局命令」之前，必须能从仓库根目录用 bun 直接跑，不能依赖全局安装。
 */

import { copyFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";

/** 一个可选 Provider 的引导参数（与 `packages/llm/src/env.ts` 的读取口径一致） */
export interface ProviderPreset {
  /** 写入 `FENG_PROVIDER` 的值 */
  id: string;
  /** 菜单里展示的名字 */
  label: string;
  /** 该 Provider 的 API Key 环境变量名 */
  keyVar: string;
  /** Key 的格式提示 */
  keyHint: string;
  /** Base URL 环境变量名 */
  baseUrlVar: string;
  /** Base URL 默认值 */
  baseUrlDefault: string;
  /** 模型 ID 默认值 */
  modelDefault: string;
}

/** 引导里提供的 Provider 列表（顺序即菜单顺序） */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "openai-compatible",
    label: "OpenAI 兼容（DeepSeek / Kimi / 任意兼容网关）",
    keyVar: "OPENAI_COMPATIBLE_API_KEY",
    keyHint: "sk-…",
    baseUrlVar: "OPENAI_COMPATIBLE_BASE_URL",
    baseUrlDefault: "https://api.deepseek.com",
    modelDefault: "deepseek-chat",
  },
  {
    id: "anthropic",
    label: "Anthropic 官方",
    keyVar: "ANTHROPIC_API_KEY",
    keyHint: "sk-ant-…",
    baseUrlVar: "ANTHROPIC_BASE_URL",
    baseUrlDefault: "https://api.anthropic.com",
    modelDefault: "claude-sonnet-4-20250514",
  },
  {
    id: "openai",
    label: "OpenAI 官方",
    keyVar: "OPENAI_API_KEY",
    keyHint: "sk-…",
    baseUrlVar: "OPENAI_BASE_URL",
    baseUrlDefault: "https://api.openai.com/v1",
    modelDefault: "gpt-4o",
  },
  {
    id: "google",
    label: "Google Gemini",
    keyVar: "GOOGLE_API_KEY",
    keyHint: "AIza…",
    baseUrlVar: "GOOGLE_BASE_URL",
    baseUrlDefault: "https://generativelanguage.googleapis.com",
    modelDefault: "gemini-2.0-flash",
  },
];

/** 用户填完后的一组凭据 */
export interface SetupAnswers {
  /** `FENG_PROVIDER` 取值（同时用于选中 preset） */
  provider: string;
  apiKey: string;
  baseUrl: string;
  model: string;
}

/** 按 id 取 preset（未知 id 返回 undefined） */
export function presetById(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((preset) => preset.id === id);
}

/**
 * 渲染 `.env` 内容。
 *
 * 只写「四件套」— Provider / Key / Base URL / Model：这是让对话跑起来的最小集合，
 * 其余可选项留在 `.env.example` 里给需要的人手改。
 *
 * @param preset - 选中的 Provider
 * @param answers - 用户答案（`provider` 以 preset.id 为准）
 * @returns 可直接落盘的 `.env` 文本（含结尾换行）
 */
export function renderEnvFile(preset: ProviderPreset, answers: SetupAnswers): string {
  return [
    "# 由 `bun run setup` 生成 — 全部可选项与模板见 .env.example",
    "# 本文件含明文凭据，已在 .gitignore 中；重新生成会先备份为 .env.bak",
    "",
    `FENG_PROVIDER=${preset.id}`,
    `${preset.keyVar}=${answers.apiKey}`,
    `${preset.baseUrlVar}=${answers.baseUrl}`,
    `FENG_MODEL=${answers.model}`,
    "",
  ].join("\n");
}

/** 打码后的 Key（只用于终端回显，不写文件） */
export function maskKey(key: string): string {
  if (key.length <= 8) return "****";
  return `${key.slice(0, 4)}…${key.slice(-2)}`;
}

/** 终端 IO 抽象（单测注入假实现） */
export interface SetupIO {
  /** 提问并读取答案；`fallback` 同时是「空输入时的默认值」提示 */
  ask(question: string, fallback?: string): Promise<string>;
  /** 输出一行文本 */
  write(text: string): void;
}

/** `runSetup` 的入参 */
export interface RunSetupOptions {
  /** `.env` 落在哪个目录（通常是仓库根） */
  cwd: string;
  io: SetupIO;
  /** 已存在 `.env` 时直接覆盖，不询问 */
  force?: boolean;
}

/** `runSetup` 的结果 */
export type SetupOutcome =
  | { status: "written"; envPath: string; answers: SetupAnswers; backupPath?: string }
  | { status: "skipped"; envPath: string; reason: "existing-env" | "no-key" };

/** 空 Key 最多追问几次 */
const MAX_KEY_ATTEMPTS = 3;

/**
 * 跑完整个引导并写 `.env`。
 *
 * 行为约定：
 * - 已存在 `.env` 且未 `--force`：先问是否覆盖，答否就原样保留（不写、不备份）；
 * - 覆盖时先把旧文件备份成 `.env.bak`，再写新文件（0600，仅本人可读）；
 * - Key 为空会追问，连续 {@link MAX_KEY_ATTEMPTS} 次为空则放弃，不写文件。
 */
export async function runSetup(options: RunSetupOptions): Promise<SetupOutcome> {
  const envPath = join(options.cwd, ".env");
  const { io } = options;

  if (existsSync(envPath) && !options.force) {
    const answer = (await io.ask(".env 已存在，覆盖？（y/N）", "N")).toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      io.write(`未改动，保留现有 ${envPath}\n`);
      return { status: "skipped", envPath, reason: "existing-env" };
    }
  }

  io.write("选择 LLM Provider（没配过就选 1，DeepSeek 最省事）：\n");
  PROVIDER_PRESETS.forEach((preset, index) => {
    io.write(`  ${index + 1}) ${preset.label}\n`);
  });
  const choiceRaw = await io.ask(`Provider [1-${PROVIDER_PRESETS.length}]`, "1");
  const choice = Number(choiceRaw === "" ? "1" : choiceRaw);
  const preset =
    Number.isInteger(choice) && choice >= 1 && choice <= PROVIDER_PRESETS.length
      ? PROVIDER_PRESETS[choice - 1]!
      : PROVIDER_PRESETS[0]!;
  if (preset !== PROVIDER_PRESETS[choice - 1]) {
    io.write(`无法识别「${choiceRaw}」，按 1 处理。\n`);
  }

  let apiKey = "";
  for (let attempt = 0; attempt < MAX_KEY_ATTEMPTS && apiKey === ""; attempt += 1) {
    apiKey = await io.ask(`${preset.keyVar}（${preset.keyHint}，必填）`);
    if (apiKey === "") io.write("Key 不能为空，请重新输入。\n");
  }
  if (apiKey === "") {
    io.write("已取消：没有可用的 API Key，未写任何文件。\n");
    return { status: "skipped", envPath, reason: "no-key" };
  }

  const baseUrl = (await io.ask(preset.baseUrlVar, preset.baseUrlDefault)) || preset.baseUrlDefault;
  const model = (await io.ask("FENG_MODEL（模型 ID）", preset.modelDefault)) || preset.modelDefault;

  let backupPath: string | undefined;
  if (existsSync(envPath)) {
    backupPath = `${envPath}.bak`;
    copyFileSync(envPath, backupPath);
  }

  const answers: SetupAnswers = { provider: preset.id, apiKey, baseUrl, model };
  writeFileSync(envPath, renderEnvFile(preset, answers), { encoding: "utf-8", mode: 0o600 });

  io.write(`\n已写入 ${envPath}\n`);
  io.write(`  FENG_PROVIDER=${preset.id}\n`);
  io.write(`  ${preset.keyVar}=${maskKey(apiKey)}\n`);
  io.write(`  ${preset.baseUrlVar}=${baseUrl}\n`);
  io.write(`  FENG_MODEL=${model}\n`);
  if (backupPath) io.write(`旧文件已备份：${backupPath}\n`);
  io.write(
    "\n下一步：\n" +
      "  bun run serve                        # WebUI http://127.0.0.1:3000\n" +
      "  bun run packages/cli/src/entry.ts    # 终端 TUI\n" +
      "  bun run runtime:install:dev          # 注册为 Multica 运行时（免全局安装）\n",
  );

  return { status: "written", envPath, answers, ...(backupPath ? { backupPath } : {}) };
}

/** 行读取器（TTY 与管道/文件重定向都可用） */
export interface LineReader {
  /** 读一行；EOF 后返回空串（不会永远挂住） */
  readLine(): Promise<string>;
  /** 释放监听 */
  close(): void;
}

/**
 * 基于 stdin `data` 事件的行读取器。
 *
 * 为什么不用 `node:readline/promises`：在 Windows + Bun 下，stdin 被重定向
 * （`bun run setup < answers.txt`、CI、或把答案 echo 进管道）时 `rl.question`
 * 不会返回，脚本会永远挂住。自己按行切分对 TTY 与非 TTY 都成立。
 *
 * @param input - 可读流（默认 stdin）
 * @returns 行读取器
 */
export function createLineReader(input: Readable = process.stdin): LineReader {
  let buffer = "";
  let ended = false;
  const queued: string[] = [];
  const waiting: Array<(line: string) => void> = [];

  /** 交付一行：有等待者直接给，否则入队 */
  const deliver = (line: string): void => {
    const resolve = waiting.shift();
    if (resolve) resolve(line);
    else queued.push(line);
  };

  /** 切出缓冲区里所有完整行（`\r` 结尾可能是 `\r\n` 的前半，等下一块） */
  const drain = (): void => {
    for (;;) {
      const match = /\r\n|\n|\r/.exec(buffer);
      if (!match) break;
      if (match[0] === "\r" && match.index === buffer.length - 1) break;
      const line = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      deliver(line);
    }
  };

  const onData = (chunk: string | Buffer): void => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf-8");
    drain();
  };

  const onEnd = (): void => {
    ended = true;
    if (buffer !== "") {
      deliver(buffer.replace(/\r$/, ""));
      buffer = "";
    }
    // EOF 后不再有新行：把还在等的问句以空串放行，避免挂死
    while (waiting.length > 0) {
      waiting.shift()!("");
    }
  };

  input.setEncoding?.("utf-8");
  input.on("data", onData);
  input.on("end", onEnd);
  input.resume?.();

  return {
    readLine: () => {
      const next = queued.shift();
      if (next !== undefined) return Promise.resolve(next);
      if (ended) return Promise.resolve("");
      return new Promise<string>((resolve) => {
        waiting.push(resolve);
      });
    },
    close: () => {
      input.off("data", onData);
      input.off("end", onEnd);
      input.pause?.();
    },
  };
}

/**
 * 终端入口：接真实 stdin/stdout 跑一遍引导。
 *
 * @param argv - 命令行参数（支持 `--force` / `-f` 跳过覆盖确认）
 * @returns 进程退出码：写入成功或用户主动放弃为 0，缺 Key 为 1
 */
export async function runSetupFromTerminal(argv: readonly string[] = []): Promise<number> {
  const force = argv.includes("--force") || argv.includes("-f");
  if (!process.stdin.isTTY) {
    process.stderr.write(
      "提示：当前 stdin 不是交互终端。也可以手动复制模板：cp .env.example .env\n",
    );
  }

  const reader = createLineReader();
  try {
    const outcome = await runSetup({
      cwd: process.cwd(),
      force,
      io: {
        ask: async (question, fallback) => {
          const suffix = fallback === undefined ? "" : ` [${fallback}]`;
          process.stdout.write(`${question}${suffix}: `);
          const raw = (await reader.readLine()).trim();
          if (raw !== "") return raw;
          return fallback ?? "";
        },
        write: (text) => process.stdout.write(text),
      },
    });
    if (outcome.status === "written") return 0;
    return outcome.reason === "no-key" ? 1 : 0;
  } finally {
    reader.close();
  }
}
