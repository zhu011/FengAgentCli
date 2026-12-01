/**
 * @fengagent/cli — Multica 运行时注册 / 项目凭据补齐测试
 *
 * 覆盖「Multica 每次对话都在全新空工作目录里拉起运行时」这一场景的修复：
 * 注册时应把项目级凭据补齐到全局配置，使凭据在任何工作目录可见。
 *
 * 注意：测试通过临时 HOME/USERPROFILE 隔离，绝不触碰真实用户目录。
 */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readConfigFileSync } from "@fengagent/core";
import {
  buildRegistration,
  installRuntimeRegistration,
  readProjectCredentials,
  resolveDevLaunchCommand,
  resolveLaunchCommand,
  runtimeRegistrationPath,
} from "../runtime-install.ts";

let tempDirs: string[] = [];
let originalHome: string | undefined;
let originalUserProfile: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJson(filePath: string, data: Record<string, unknown>): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2), "utf-8");
}

beforeEach(() => {
  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  const home = makeTempDir("feng-home-");
  process.env.HOME = home;
  process.env.USERPROFILE = home;
});

afterEach(() => {
  if (originalHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = originalHome;
  }
  if (originalUserProfile === undefined) {
    delete process.env.USERPROFILE;
  } else {
    process.env.USERPROFILE = originalUserProfile;
  }
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  tempDirs = [];
});

// ──────────────────────────────────────────────
// readProjectCredentials
// ──────────────────────────────────────────────

describe("readProjectCredentials", () => {
  test("合并项目级与分支级配置，分支级优先", () => {
    const projectDir = makeTempDir("feng-proj-");
    writeJson(join(projectDir, ".fengagent", "config.json"), {
      provider: "openai-compatible",
      openaiCompatibleApiKey: "sk-project",
      dataDir: ".fengagent-cordis",
    });
    writeJson(join(projectDir, ".fengagent-cordis", "config.json"), {
      model: "deepseek-v4-pro",
    });

    const merged = readProjectCredentials(projectDir);

    expect(merged.provider).toBe("openai-compatible");
    expect(merged.openaiCompatibleApiKey).toBe("sk-project");
    expect(merged.model).toBe("deepseek-v4-pro");
  });

  test("分支级同名键覆盖项目级", () => {
    const projectDir = makeTempDir("feng-proj-");
    writeJson(join(projectDir, ".fengagent", "config.json"), { model: "from-project" });
    writeJson(join(projectDir, ".fengagent-cordis", "config.json"), {
      model: "from-cordis",
    });

    expect(readProjectCredentials(projectDir).model).toBe("from-cordis");
  });

  test("配置文件缺失时返回空对象", () => {
    const projectDir = makeTempDir("feng-proj-");
    expect(readProjectCredentials(projectDir)).toEqual({});
  });
});

// ──────────────────────────────────────────────
// installRuntimeRegistration — 凭据补齐
// ──────────────────────────────────────────────

describe("installRuntimeRegistration 凭据补齐", () => {
  test("把项目凭据写入全局配置，使空工作目录的运行时也能解析", () => {
    const projectDir = makeTempDir("feng-proj-");
    const globalPath = join(makeTempDir("feng-global-"), "config.json");
    writeJson(join(projectDir, ".fengagent", "config.json"), {
      provider: "openai-compatible",
      openaiCompatibleApiKey: "sk-project",
      openaiCompatibleBaseUrl: "https://example.com/v1",
      model: "deepseek-v4-pro",
      dataDir: ".fengagent-cordis",
    });

    const result = installRuntimeRegistration({
      projectDir,
      globalConfigPath: globalPath,
    });

    expect(result.file).toBe(runtimeRegistrationPath());
    expect(result.registration.launchHeader).toBe("fengagent acp");
    expect(result.credentials).not.toBeNull();
    expect(result.credentials!.path).toBe(globalPath);
    expect(result.credentials!.keys).toContain("openaiCompatibleApiKey");

    const global = readConfigFileSync(globalPath);
    expect(global.provider).toBe("openai-compatible");
    expect(global.openaiCompatibleApiKey).toBe("sk-project");
    expect(global.openaiCompatibleBaseUrl).toBe("https://example.com/v1");
    // 工作目录相关键不进入全局配置
    expect("dataDir" in global).toBe(false);
  });

  test("seedGlobalConfig=false 时不写全局配置（opt-out）", () => {
    const projectDir = makeTempDir("feng-proj-");
    const globalPath = join(makeTempDir("feng-global-"), "config.json");
    writeJson(join(projectDir, ".fengagent", "config.json"), {
      openaiCompatibleApiKey: "sk-project",
    });

    const result = installRuntimeRegistration({
      projectDir,
      globalConfigPath: globalPath,
      seedGlobalConfig: false,
    });

    expect(result.credentials).toBeNull();
    expect(readConfigFileSync(globalPath)).toEqual({});
  });

  test("全局配置已有凭据时不覆盖（只补缺失键）", () => {
    const projectDir = makeTempDir("feng-proj-");
    const globalPath = join(makeTempDir("feng-global-"), "config.json");
    writeJson(globalPath, { anthropicApiKey: "sk-existing", provider: "anthropic" });
    writeJson(join(projectDir, ".fengagent", "config.json"), {
      provider: "openai-compatible",
      anthropicApiKey: "sk-from-project",
      openaiCompatibleApiKey: "sk-new",
    });

    installRuntimeRegistration({ projectDir, globalConfigPath: globalPath });

    const global = readConfigFileSync(globalPath);
    expect(global.anthropicApiKey).toBe("sk-existing");
    expect(global.provider).toBe("anthropic");
    expect(global.openaiCompatibleApiKey).toBe("sk-new");
  });

  test("项目无凭据时 credentials 为 null", () => {
    const projectDir = makeTempDir("feng-proj-");
    const globalPath = join(makeTempDir("feng-global-"), "config.json");
    writeJson(join(projectDir, ".fengagent", "config.json"), { dataDir: "data" });

    const result = installRuntimeRegistration({ projectDir, globalConfigPath: globalPath });

    expect(result.credentials).toBeNull();
    expect(readConfigFileSync(globalPath)).toEqual({});
  });
});

// ──────────────────────────────────────────────
// --dev：免全局安装注册（注册当前源码入口）
// ──────────────────────────────────────────────

describe("resolveDevLaunchCommand", () => {
  function makeEntry(): string {
    const dir = makeTempDir("feng-src-");
    const entry = join(dir, "entry.ts");
    writeFileSync(entry, "// fake cli entry\n", "utf-8");
    return entry;
  }

  test("bun 解释器：bun run <入口> acp", () => {
    const entry = makeEntry();
    const execPath = "C:\\Users\\me\\.bun\\bin\\bun.exe";

    expect(resolveDevLaunchCommand({ entryPath: entry, execPath })).toEqual({
      command: execPath,
      args: ["run", entry, "acp"],
    });
  });

  test("node 解释器：node <入口> acp", () => {
    const entry = makeEntry();
    const execPath = "C:\\Program Files\\nodejs\\node.exe";

    expect(resolveDevLaunchCommand({ entryPath: entry, execPath })).toEqual({
      command: execPath,
      args: [entry, "acp"],
    });
  });

  test("源码入口不存在时报错（提示怎么跑）", () => {
    expect(() =>
      resolveDevLaunchCommand({ entryPath: "D:\\nope\\entry.ts", execPath: "bun.exe" }),
    ).toThrow(/--dev/);
  });

  test("已编译二进制：--dev 等价于自身入口，不要求源码路径", () => {
    const execPath = "D:\\AgentCode\\FengAgentCli\\dist\\fengagent-win-x64.exe";

    expect(resolveDevLaunchCommand({ entryPath: "", execPath })).toEqual({
      command: execPath,
      args: ["acp"],
    });
  });
});

describe("buildRegistration --dev", () => {
  test("dev 模式不查 PATH：即使 PATH 上有 fengagent 也注册绝对入口", () => {
    const dir = makeTempDir("feng-src-");
    const entry = join(dir, "entry.ts");
    writeFileSync(entry, "// fake cli entry\n", "utf-8");
    const execPath = "C:\\Users\\me\\.bun\\bin\\bun.exe";

    const reg = buildRegistration({
      dev: true,
      entryPath: entry,
      execPath,
      // 故意让 PATH 探测命中：dev 模式必须忽略它
      onPath: () => true,
    });

    expect(reg.command).toBe(execPath);
    expect(reg.args).toEqual(["run", entry, "acp"]);
    expect(reg.protocol).toBe("acp");
    expect(reg.launchHeader).toBe("fengagent acp");
  });

  test("非 dev 模式：全局命令解析成绝对路径（不注册裸名）", () => {
    const dir = makeTempDir("feng-bin-");
    const globalPath = join(dir, "fengagent");
    writeFileSync(globalPath, "#!/bin/sh\n", "utf-8");

    const reg = buildRegistration({
      resolveOnPath: () => globalPath,
      isExecutableFile: () => true,
      isExecutableOnCleanPath: () => true,
    });

    expect(reg.command).toBe(globalPath);
    expect(reg.command).not.toBe("fengagent");
    expect(reg.args).toEqual(["acp"]);
  });

  test("非 dev 且没有全局命令时回退到当前解释器（绝对路径，不因缺少全局安装而失败）", () => {
    const reg = buildRegistration({
      onPath: () => false,
      resolveOnPath: () => null,
      isExecutableFile: () => true,
      isExecutableOnCleanPath: () => true,
    });

    expect(reg.command).toBe(process.execPath);
    expect(reg.args[reg.args.length - 1]).toBe("acp");
  });

  test("installRuntimeRegistration(dev) 把 dev 启动命令写进注册文件", () => {
    const entry = join(makeTempDir("feng-src-"), "entry.ts");
    writeFileSync(entry, "// fake cli entry\n", "utf-8");
    const execPath = "C:\\Users\\me\\.bun\\bin\\bun.exe";

    const result = installRuntimeRegistration({
      dev: true,
      entryPath: entry,
      execPath,
      seedGlobalConfig: false,
    });

    const written = JSON.parse(readFileSync(result.file, "utf-8")) as {
      command: string;
      args: string[];
    };
    expect(written.command).toBe(execPath);
    expect(written.args).toEqual(["run", entry, "acp"]);
    expect(result.registration.command).toBe(execPath);
    expect(result.launch.source).toBe("bun-source");
  });

  test("resolveLaunchCommand 可注入 PATH 探测（避免测试依赖本机环境）", () => {
    const resolution = resolveLaunchCommand({
      onPath: () => false,
      resolveOnPath: () => null,
      isExecutableFile: () => true,
      isExecutableOnCleanPath: () => true,
    });
    expect(resolution.command).toBe(process.execPath);
    expect(resolution.source).toBe("bun-source");
  });
});

// ──────────────────────────────────────────────
// #5：绝对路径优先 + 干净 PATH 校验（Multica 检测不到本地运行时）
// ──────────────────────────────────────────────

describe("resolveLaunchCommand：绝对路径优先，裸名只兜底（#5）", () => {
  const BUN = "C:\\Users\\me\\.bun\\bin\\bun.exe";
  const ENTRY = "C:\\repo\\packages\\cli\\src\\entry.ts";

  test("已编译二进制自身：直接用 execPath", () => {
    const resolution = resolveLaunchCommand({
      execPath: "D:\\repo\\dist\\fengagent-win-x64.exe",
      argv1: ENTRY,
      resolveOnPath: () => "C:\\Users\\me\\.bun\\bin\\fengagent.exe",
      isExecutableFile: () => true,
      isExecutableOnCleanPath: () => true,
    });

    expect(resolution).toMatchObject({
      command: "D:\\repo\\dist\\fengagent-win-x64.exe",
      args: ["acp"],
      source: "binary",
    });
  });

  test("全局命令解析出的绝对路径优先于裸名", () => {
    const shim = "C:\\Users\\me\\.bun\\bin\\fengagent.exe";
    const resolution = resolveLaunchCommand({
      execPath: BUN,
      argv1: ENTRY,
      resolveOnPath: () => shim,
      isExecutableFile: () => true,
      isExecutableOnCleanPath: () => true,
    });

    expect(resolution.command).toBe(shim);
    expect(resolution.source).toBe("global-shim");
    expect(resolution.warning).toBeUndefined();
  });

  test("干净 PATH 下不可执行 → 降级到解释器绝对路径并给警告", () => {
    const shim = "C:\\Users\\me\\.bun\\bin\\fengagent.exe";
    const resolution = resolveLaunchCommand({
      execPath: BUN,
      argv1: ENTRY,
      resolveOnPath: () => shim,
      isExecutableFile: () => true,
      // 模拟守护进程 PATH 找不到它（连解释器也不在干净 PATH 上）
      isExecutableOnCleanPath: () => false,
    });

    expect(resolution.command).toBe(BUN);
    expect(resolution.source).toBe("bun-source");
    expect(resolution.warning).toContain("干净 PATH");
  });

  test("没有任何绝对路径可用时才回退裸名，并明确警告依赖守护进程 PATH", () => {
    const resolution = resolveLaunchCommand({
      execPath: "",
      argv1: "",
      onPath: () => true,
      resolveOnPath: () => null,
      isExecutableFile: () => false,
      isExecutableOnCleanPath: () => false,
    });

    expect(resolution.command).toBe("fengagent");
    expect(resolution.source).toBe("bare");
    expect(resolution.warning).toContain("PATH");
    expect(resolution.warning).toContain("Executable not found");
  });

  test("Windows 的 .cmd 全局 shim 不直接注册（守护进程 exec 不了）", () => {
    if (process.platform !== "win32") return;
    const cmdShim = "C:\\Users\\me\\AppData\\Roaming\\npm\\fengagent.cmd";
    const resolution = resolveLaunchCommand({
      execPath: BUN,
      argv1: ENTRY,
      resolveOnPath: () => cmdShim,
      isExecutableFile: () => true,
      isExecutableOnCleanPath: () => true,
    });

    expect(resolution.command).not.toBe(cmdShim);
    expect(resolution.source).toBe("bun-source");
  });

  test("installRuntimeRegistration 把来源与警告带回给调用方（用于输出提示）", () => {
    const projectDir = makeTempDir("feng-proj-");
    const result = installRuntimeRegistration({
      projectDir,
      seedGlobalConfig: false,
      resolveOnPath: () => null,
      isExecutableFile: () => true,
      isExecutableOnCleanPath: () => true,
      execPath: BUN,
      entryPath: ENTRY,
    });

    expect(result.launch.source).toBe("bun-source");
    expect(result.registration.command).toBe(BUN);
    // 源码入口来源即使在干净 PATH 校验通过时也要提醒它绑定检出目录
    const written = JSON.parse(readFileSync(result.file, "utf-8")) as { command: string };
    expect(written.command).toBe(BUN);
  });
});
