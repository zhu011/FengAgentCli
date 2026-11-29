/**
 * @fengagent/cli — `bun run setup` 交互式引导测试
 *
 * 覆盖模板渲染、默认值、覆盖确认、备份与「没填 Key 不写文件」几条核心行为；
 * 全程只在临时目录里读写，不触碰真实 `.env`。
 */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import {
  PROVIDER_PRESETS,
  createLineReader,
  maskKey,
  presetById,
  renderEnvFile,
  runSetup,
  type SetupIO,
} from "../setup.ts";

let tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** 按顺序回答预设答案，并记录问过什么 / 打印过什么 */
function scriptedIO(answers: string[]): SetupIO & {
  logs: string[];
  questions: string[];
} {
  const queue = [...answers];
  const logs: string[] = [];
  const questions: string[] = [];
  return {
    logs,
    questions,
    ask: async (question: string) => {
      questions.push(question);
      const next = queue.shift();
      if (next === undefined) {
        throw new Error(`脚本答案用完了，多问了一句：${question}`);
      }
      return next;
    },
    write: (text: string) => {
      logs.push(text);
    },
  };
}

const deepseek = presetById("openai-compatible")!;

beforeEach(() => {
  tempDirs = [];
});

afterEach(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

// ──────────────────────────────────────────────
// 纯逻辑
// ──────────────────────────────────────────────

describe("renderEnvFile", () => {
  test("只写四件套，且与所选 Provider 的环境变量名一致", () => {
    const text = renderEnvFile(deepseek, {
      provider: deepseek.id,
      apiKey: "sk-test",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
    });

    expect(text).toContain("FENG_PROVIDER=openai-compatible");
    expect(text).toContain("OPENAI_COMPATIBLE_API_KEY=sk-test");
    expect(text).toContain("OPENAI_COMPATIBLE_BASE_URL=https://api.deepseek.com");
    expect(text).toContain("FENG_MODEL=deepseek-chat");
    // 不含无关 Provider 的键
    expect(text).not.toContain("ANTHROPIC_API_KEY");
    // 以换行结尾，便于追加
    expect(text.endsWith("\n")).toBe(true);
  });

  test("Anthropic preset 写 ANTHROPIC_* 三件", () => {
    const anthropic = presetById("anthropic")!;
    const text = renderEnvFile(anthropic, {
      provider: anthropic.id,
      apiKey: "sk-ant-1",
      baseUrl: "https://api.anthropic.com",
      model: "claude-sonnet-4-20250514",
    });

    expect(text).toContain("FENG_PROVIDER=anthropic");
    expect(text).toContain("ANTHROPIC_API_KEY=sk-ant-1");
    expect(text).toContain("ANTHROPIC_BASE_URL=https://api.anthropic.com");
  });

  test("presetById 未知 id 返回 undefined", () => {
    expect(presetById("nope")).toBeUndefined();
  });

  test("每个 preset 的 id 唯一且四件套齐全", () => {
    const ids = PROVIDER_PRESETS.map((preset) => preset.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const preset of PROVIDER_PRESETS) {
      expect(preset.keyVar.length).toBeGreaterThan(0);
      expect(preset.baseUrlVar.length).toBeGreaterThan(0);
      expect(preset.baseUrlDefault).toMatch(/^https?:\/\//);
      expect(preset.modelDefault.length).toBeGreaterThan(0);
    }
  });
});

describe("maskKey", () => {
  test("长 Key 只露头 4 位与尾 2 位", () => {
    expect(maskKey("sk-1234567890ab")).toBe("sk-1…ab");
  });

  test("短 Key 全打码", () => {
    expect(maskKey("short")).toBe("****");
  });
});

// ──────────────────────────────────────────────
// runSetup
// ──────────────────────────────────────────────

describe("runSetup", () => {
  test("无 .env 时按答案写入四件套", async () => {
    const cwd = makeTempDir("feng-setup-");
    const io = scriptedIO(["1", "sk-my-key", "https://api.deepseek.com", "deepseek-chat"]);

    const outcome = await runSetup({ cwd, io });

    expect(outcome.status).toBe("written");
    expect(existsSync(join(cwd, ".env"))).toBe(true);
    const text = readFileSync(join(cwd, ".env"), "utf-8");
    expect(text).toContain("FENG_PROVIDER=openai-compatible");
    expect(text).toContain("OPENAI_COMPATIBLE_API_KEY=sk-my-key");
    expect(text).toContain("FENG_MODEL=deepseek-chat");
    // 终端回显不含明文 Key
    expect(io.logs.join("")).not.toContain("sk-my-key");
    expect(io.logs.join("")).toContain("bun run runtime:install:dev");
  });

  test("空答案走默认值（Base URL / 模型）", async () => {
    const cwd = makeTempDir("feng-setup-");
    const io = scriptedIO(["1", "sk-x", "", ""]);

    const outcome = await runSetup({ cwd, io });

    expect(outcome.status).toBe("written");
    const text = readFileSync(join(cwd, ".env"), "utf-8");
    expect(text).toContain(`OPENAI_COMPATIBLE_BASE_URL=${deepseek.baseUrlDefault}`);
    expect(text).toContain(`FENG_MODEL=${deepseek.modelDefault}`);
  });

  test("已有 .env 且回答否：不写、不备份、内容不变", async () => {
    const cwd = makeTempDir("feng-setup-");
    writeFileSync(join(cwd, ".env"), "FENG_PROVIDER=anthropic\n", "utf-8");
    const io = scriptedIO(["n"]);

    const outcome = await runSetup({ cwd, io });

    expect(outcome.status).toBe("skipped");
    expect(readFileSync(join(cwd, ".env"), "utf-8")).toBe("FENG_PROVIDER=anthropic\n");
    expect(existsSync(join(cwd, ".env.bak"))).toBe(false);
  });

  test("已有 .env 且确认覆盖：旧文件备份成 .env.bak", async () => {
    const cwd = makeTempDir("feng-setup-");
    writeFileSync(join(cwd, ".env"), "FENG_PROVIDER=anthropic\n", "utf-8");
    const io = scriptedIO(["y", "2", "sk-ant-2", "", ""]);

    const outcome = await runSetup({ cwd, io });

    expect(outcome.status).toBe("written");
    expect(readFileSync(join(cwd, ".env.bak"), "utf-8")).toBe("FENG_PROVIDER=anthropic\n");
    const text = readFileSync(join(cwd, ".env"), "utf-8");
    expect(text).toContain("FENG_PROVIDER=anthropic");
    expect(text).toContain("ANTHROPIC_API_KEY=sk-ant-2");
    expect(outcome.status === "written" && outcome.backupPath?.endsWith(".env.bak")).toBe(true);
  });

  test("--force：不问覆盖，直接写并备份", async () => {
    const cwd = makeTempDir("feng-setup-");
    writeFileSync(join(cwd, ".env"), "OLD=1\n", "utf-8");
    const io = scriptedIO(["1", "sk-y", "", ""]);

    const outcome = await runSetup({ cwd, io, force: true });

    expect(outcome.status).toBe("written");
    expect(io.questions.some((q) => q.includes("覆盖"))).toBe(false);
    expect(readFileSync(join(cwd, ".env.bak"), "utf-8")).toBe("OLD=1\n");
  });

  test("Key 连续留空：放弃且不写任何文件", async () => {
    const cwd = makeTempDir("feng-setup-");
    const io = scriptedIO(["1", "", "", ""]);

    const outcome = await runSetup({ cwd, io });

    expect(outcome.status).toBe("skipped");
    expect(outcome.status === "skipped" && outcome.reason).toBe("no-key");
    expect(existsSync(join(cwd, ".env"))).toBe(false);
  });

  test("Key 留空一次后补上：照常写入", async () => {
    const cwd = makeTempDir("feng-setup-");
    const io = scriptedIO(["1", "", "sk-late", "", ""]);

    const outcome = await runSetup({ cwd, io });

    expect(outcome.status).toBe("written");
    expect(readFileSync(join(cwd, ".env"), "utf-8")).toContain(
      "OPENAI_COMPATIBLE_API_KEY=sk-late",
    );
  });

  test("Provider 选择越界时回落到 1（DeepSeek 兼容）", async () => {
    const cwd = makeTempDir("feng-setup-");
    const io = scriptedIO(["9", "sk-z", "", ""]);

    const outcome = await runSetup({ cwd, io });

    expect(outcome.status).toBe("written");
    expect(readFileSync(join(cwd, ".env"), "utf-8")).toContain("FENG_PROVIDER=openai-compatible");
    expect(io.logs.join("")).toContain("按 1 处理");
  });
});

// ──────────────────────────────────────────────
// 行读取器：非 TTY（管道 / 文件重定向）不能挂住
// ──────────────────────────────────────────────

describe("createLineReader", () => {
  test("管道输入按行交付（CRLF / LF 混用）", async () => {
    const stream = new PassThrough();
    const reader = createLineReader(stream);

    stream.write("1\r\nsk-x\n\n");

    expect(await reader.readLine()).toBe("1");
    expect(await reader.readLine()).toBe("sk-x");
    expect(await reader.readLine()).toBe("");
    reader.close();
  });

  test("一行被拆成多块也能拼回来", async () => {
    const stream = new PassThrough();
    const reader = createLineReader(stream);

    const pending = reader.readLine();
    stream.write("abc");
    stream.write("def\n");

    expect(await pending).toBe("abcdef");
    reader.close();
  });

  test("EOF 后未结束的读行立即返回空串（不挂死）", async () => {
    const stream = new PassThrough();
    const reader = createLineReader(stream);

    const pending = reader.readLine();
    stream.end("last");

    // 缓冲区里的残行先交付，再给空串
    expect(await pending).toBe("last");
    expect(await reader.readLine()).toBe("");
    reader.close();
  });
});

describe("scripts/setup.ts 端到端（管道 stdin）", () => {
  test("喂答案即可写出 .env，且进程正常退出", async () => {
    const cwd = makeTempDir("feng-setup-e2e-");
    const repoRoot = resolve(import.meta.dir, "../../../..");
    const script = join(repoRoot, "scripts/setup.ts");

    const proc = Bun.spawn([process.execPath, "run", script], {
      cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    proc.stdin.write("1\nsk-pipe-e2e\n\n\n");
    await proc.stdin.flush();
    proc.stdin.end();

    const timeout = new Promise<"timeout">((resolveTimeout) =>
      setTimeout(() => resolveTimeout("timeout"), 30_000),
    );
    const exited = await Promise.race([proc.exited, timeout]);
    if (exited === "timeout") {
      proc.kill();
      throw new Error("setup 脚本在管道 stdin 下没有退出（读 stdin 挂住）");
    }

    expect(exited).toBe(0);
    const text = readFileSync(join(cwd, ".env"), "utf-8");
    expect(text).toContain("OPENAI_COMPATIBLE_API_KEY=sk-pipe-e2e");
    expect(text).toContain("FENG_MODEL=deepseek-chat");
  }, 40_000);
});
