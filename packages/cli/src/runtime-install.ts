/**
 * @fengagent/cli — Multica 运行时注册（`fengagent runtime install` / `uninstall`）
 *
 * 在 `~/.multica/runtimes/fengagent.json` 写入/删除本地运行时注册文件，
 * 使 Multica 桌面/守护进程在本机发现 FengAgentCli 并作为可用运行时
 * （协议：ACP，launchHeader：`fengagent acp`）。
 *
 * 解析顺序（#5 修正）：**绝对路径优先，裸名只做最后兜底**。
 * 1. 已编译二进制自身（`process.execPath`）
 * 2. 全局安装 shim 的真实绝对路径（`where/which` 解析，不用裸名）
 * 3. node 启动器（`<node> <repo>/bin/fengagent.js acp`）
 * 4. bun 源码直跑（`<bun> run <repo>/packages/cli/src/entry.ts acp`）
 * 5. 裸名 `fengagent`（仅在以上都不可用时，安装输出会给警告）
 *
 * 为什么要绝对路径：Multica 守护进程用它自己的 PATH spawn 运行时，而
 * `~/.bun/bin` / `~/.npm-global/bin` 通常不在守护进程的 PATH 上 —— 注册成
 * `command: "fengagent"` 时 `multica runtime list` 能看到，真正派任务却
 * `Executable not found in $PATH`。注册前还会在「干净 PATH」（只有系统目录）
 * 下校验一次，模拟守护进程环境。
 *
 * `--dev`：跳过「先全局安装」这一步，直接把当前源码入口的绝对路径写进注册文件
 * （`bun run <repo>/packages/cli/src/entry.ts acp`）。适合从仓库直接试 Multica
 * 接入、或不想 `npm pack` / `npm install -g` 的开发者；代价是注册与这个检出目录绑定。
 *
 * 凭据可见性：Multica 每次对话都会在**全新的空工作目录**里拉起运行时
 * （`task-<id>/workdir`），cwd 下没有 `.fengagent/config.json`，因此注册时
 * 会顺带把项目级凭据「补齐」到全局配置 `~/.fengagent/config.json`，
 * 让运行时在任意工作目录都能解析到 Provider 凭据。
 */

import { accessSync, constants, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  promoteCredentialsToGlobal,
  readConfigFileSync,
  type PartialConfig,
  type PortableCredentialKey,
} from "@fengagent/core";
import { CORDIS_CONFIG_PATH, PROJECT_CONFIG_PATH } from "@fengagent/shared";

/** 本地运行时注册文件内容 */
export interface RuntimeRegistration {
  provider: string;
  displayName: string;
  launchHeader: string;
  protocol: string;
  command: string;
  args: string[];
  /** 可选：启动工作目录（存在项目配置 .fengagent/config.json 时写入，便于读取 API Key） */
  workdir?: string;
  version: string;
  capabilities: string[];
  description: string;
}

const VERSION = process.env.FENG_VERSION ?? "0.2.0";

/** Multica 本地运行时注册目录（Windows/macOS/Linux 一致） */
export function runtimeRegistrationsDir(): string {
  return join(homedir(), ".multica", "runtimes");
}

/** 注册文件路径 */
export function runtimeRegistrationPath(): string {
  return join(runtimeRegistrationsDir(), "fengagent.json");
}

/** 可能的项目配置根目录（cwd 优先，其次仓库根） */
function configRootCandidates(): string[] {
  const candidates = [process.cwd()];
  const argv1 = process.argv[1] ? resolve(process.argv[1]) : "";
  const repoRoot = argv1 ? dirname(dirname(argv1)) : "";
  if (repoRoot && repoRoot !== process.cwd()) {
    candidates.push(repoRoot);
  }
  return candidates;
}

/**
 * 探测可用的配置根目录：若当前工作目录（或仓库根）存在
 * `.fengagent/config.json`，则返回该目录 — 注册时会带上该 workdir，
 * 并从这里读取项目级凭据补齐全局配置。
 *
 * @returns 含项目配置的目录；未找到时 undefined
 */
export function resolveWorkdir(): string | undefined {
  for (const dir of configRootCandidates()) {
    if (existsSync(join(dir, ".fengagent", "config.json"))) {
      return dir;
    }
  }
  return undefined;
}

/**
 * 读取项目配置根目录下的凭据来源（项目级 + 分支级，分支级优先）。
 *
 * @param dir - 项目配置根目录
 * @returns 合并后的凭据补丁（分支级覆盖项目级）
 */
export function readProjectCredentials(dir: string): PartialConfig {
  const project = readConfigFileSync(join(dir, PROJECT_CONFIG_PATH));
  const cordis = readConfigFileSync(join(dir, CORDIS_CONFIG_PATH));
  return { ...project, ...cordis } as PartialConfig;
}

/** 启动命令的解析来源（用于安装输出与警告文案） */
export type LaunchCommandSource =
  | "binary"
  | "global-shim"
  | "node-launcher"
  | "bun-source"
  | "bare";

/** 解析出的启动命令 */
export interface LaunchCommand {
  /** 可执行文件（绝对路径优先；`bare` 来源时是裸名） */
  command: string;
  /** 启动参数 */
  args: string[];
  /** 解析来源 */
  source: LaunchCommandSource;
  /** 需要提醒用户的点（裸名依赖守护进程 PATH / 降级原因） */
  warning?: string;
}

/** `resolveLaunchCommand` 的可注入依赖（测试用） */
export interface ResolveLaunchOptions {
  /** PATH 上是否存在命令（默认 `where`/`which`） */
  onPath?: (cmd: string) => boolean;
  /** 把 PATH 上的命令解析成绝对路径（默认 `where`/`which` 第一行） */
  resolveOnPath?: (cmd: string) => string | null;
  /** 「干净 PATH」下是否可执行（模拟守护进程；默认实现见 `isExecutableOnCleanPath`） */
  isExecutableOnCleanPath?: (command: string) => boolean;
  /** 文件是否可执行（默认 `existsSync` + 常规文件 + unix X_OK） */
  isExecutableFile?: (file: string) => boolean;
  /** 解释器路径覆盖（默认 `process.execPath`） */
  execPath?: string;
  /** 源码入口覆盖（默认 `process.argv[1]`） */
  argv1?: string;
}

/**
 * 干净 PATH — 模拟 Multica 守护进程的 spawn 环境：只有系统目录，
 * 没有 `~/.bun/bin` / npm 全局 bin。用于注册前的可执行性校验。
 */
export function cleanDaemonPath(): string {
  if (process.platform === "win32") {
    const root = process.env.SystemRoot ?? "C:\\Windows";
    return [join(root, "System32"), root].join(";");
  }
  return "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
}

/** 判断命令是否在 PATH 上 */
function isOnPath(cmd: string): boolean {
  return resolveExecutableOnPath(cmd) !== null;
}

/**
 * 在 PATH 上解析命令的绝对路径（`where` / `which` 第一行）。
 *
 * @param cmd - 命令名
 * @param env - 覆盖环境（干净 PATH 校验时传入）
 * @returns 绝对路径；解析失败返回 null
 */
export function resolveExecutableOnPath(
  cmd: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const probe = spawnSync(
    process.platform === "win32" ? "where" : "which",
    [cmd],
    { encoding: "utf8", env, windowsHide: true },
  );
  if (probe.status !== 0 || !probe.stdout) return null;
  const first = probe.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return first ?? null;
}

/** 文件是否存在且可执行 */
export function isExecutableFile(file: string): boolean {
  try {
    const st = statSync(file);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 在「干净 PATH」下校验可执行（模拟 Multica 守护进程）：
 * - 绝对路径：文件本身可执行即可（PATH 无关）；
 * - 裸名：必须在干净 PATH 上能解析到，否则守护进程必然找不到。
 *
 * @param command - 命令（绝对路径或裸名）
 * @returns 守护进程环境下是否能起来
 */
export function isExecutableOnCleanPath(command: string): boolean {
  if (isAbsolute(command)) return isExecutableFile(command);
  const cleanEnv = { ...process.env, PATH: cleanDaemonPath() };
  const resolved = resolveExecutableOnPath(command, cleanEnv);
  return resolved !== null && isExecutableFile(resolved);
}

/** Windows 的 `.cmd` / `.bat` 不能被子进程直接 exec（需要 cmd.exe / shell） */
function isWindowsShellShim(command: string): boolean {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
}

/**
 * 解析当前运行方式，得到可被 Multica 守护进程直接启动的 command/args。
 *
 * 绝对路径优先（见文件头注释），裸名只做最后兜底；每个候选都会在
 * 「干净 PATH」下校验，不可执行就继续往下走 —— 避免注册一个
 * `multica runtime list` 能看到、真正 spawn 却 `Executable not found` 的运行时。
 *
 * @param options - 依赖注入（测试用）；不传则读真实 PATH / 进程信息
 * @returns 启动命令 + 来源 + 需要提醒的点
 */
export function resolveLaunchCommand(
  options: ResolveLaunchOptions = {},
): LaunchCommand {
  const execPath = options.execPath ?? process.execPath;
  const execName = basename(execPath).toLowerCase();
  const argv1 = options.argv1 ?? (process.argv[1] ? resolve(process.argv[1]!) : "");
  const executable = options.isExecutableFile ?? isExecutableFile;
  const checkClean = options.isExecutableOnCleanPath ?? isExecutableOnCleanPath;
  const resolveOnPath = options.resolveOnPath ?? resolveExecutableOnPath;
  const onPath = options.onPath ?? isOnPath;

  // 1. 已编译二进制（dist/fengagent-*）—— 最稳：不依赖解释器与仓库位置
  if (execName.includes("fengagent")) {
    return { command: execPath, args: ["acp"], source: "binary" };
  }

  // 2. 全局安装 shim 的真实路径（bun link / npm i -g 后终端里用的那个）
  const shim = resolveOnPath("fengagent");
  if (shim) {
    if (isWindowsShellShim(shim)) {
      // 守护进程直接 exec .cmd 会失败，继续用解释器绝对路径
    } else if (executable(shim) && checkClean(shim)) {
      return { command: shim, args: ["acp"], source: "global-shim" };
    }
  }

  // 3. node 启动器（bin/fengagent.js）
  if (argv1 && execName.includes("node")) {
    const candidate: LaunchCommand = {
      command: execPath,
      args: [argv1, "acp"],
      source: "node-launcher",
    };
    if (checkClean(execPath)) return candidate;
    if (executable(execPath)) {
      return {
        ...candidate,
        warning: `守护进程环境（干净 PATH）下无法执行 ${execPath}，注册后可能起不来；建议改用编译二进制或 --dev。`,
      };
    }
  }

  // 4. bun 源码直跑（bun run .../entry.ts）—— 与 --dev 等价，仓库移动后失效
  if (argv1) {
    const candidate: LaunchCommand = {
      command: execPath,
      args: ["run", argv1, "acp"],
      source: "bun-source",
    };
    if (checkClean(execPath)) return candidate;
    if (executable(execPath)) {
      return {
        ...candidate,
        warning: `守护进程环境（干净 PATH）下无法执行 ${execPath}，注册后可能起不来；建议编译二进制后注册。`,
      };
    }
  }

  // 5. 最后兜底：裸名（依赖守护进程 PATH —— 正是 #5 的问题来源）
  if (onPath("fengagent")) {
    return {
      command: "fengagent",
      args: ["acp"],
      source: "bare",
      warning:
        "已回退到裸名 command: \"fengagent\"。裸名依赖 Multica 守护进程的 PATH——" +
        "若守护进程 PATH 不含 fengagent 所在目录（常见：~/.bun/bin、npm 全局 bin），" +
        "派任务时会报 Executable not found in $PATH。建议改用编译二进制（dist/fengagent-*.exe）或 `runtime install --dev`。",
    };
  }
  return {
    command: "fengagent",
    args: ["acp"],
    source: "bare",
    warning:
      "没有找到可用的绝对路径启动命令（既没有编译二进制，也没有可执行当前的 bun/node 解释器）。" +
      "请先 `bun run build:binary:current` 后用二进制注册，或执行 `runtime install --dev`。",
  };
}

/**
 * `--dev` 的启动命令：**不查 PATH、不要求全局安装**，直接用「当前解释器 + 当前源码入口」。
 *
 * 为什么能免全局安装：Multica 守护进程拿注册文件里的 command/args 直接 spawn，
 * 只要这对参数在本机可执行即可。dev 模式把 `bun/node` 的绝对路径与检出里的
 * `packages/cli/src/entry.ts` 绝对路径写进去，从而绕开 PATH 上的 `fengagent`。
 *
 * @param options - 测试用覆盖（入口路径 / 解释器路径）
 * @returns command/args；找不到源码入口时抛错（调用方负责转成可读提示）
 */
export function resolveDevLaunchCommand(
  options: { entryPath?: string; execPath?: string } = {},
): {
  command: string;
  args: string[];
} {
  const execPath = options.execPath ?? process.execPath;
  const execName = basename(execPath).toLowerCase();
  // 已编译二进制本身就是运行时入口：dev 与常规注册等价（此时 argv[1] 可能为空，不能报「找不到源码」）
  if (execName.includes("fengagent")) {
    return { command: execPath, args: ["acp"] };
  }

  const entryRaw = options.entryPath ?? (process.argv[1] ? resolve(process.argv[1]) : "");
  if (!entryRaw) {
    throw new Error(
      "--dev 找不到源码入口（process.argv[1] 为空）。请在仓库里执行：bun run packages/cli/src/entry.ts runtime install --dev",
    );
  }
  const entry = resolve(entryRaw);
  if (!existsSync(entry)) {
    throw new Error(
      `--dev 需要当前源码入口存在，但 ${entry} 不存在。请在仓库里执行：bun run packages/cli/src/entry.ts runtime install --dev`,
    );
  }

  // node 启动器 / 编译后的 JS：直接把入口当脚本
  if (execName.includes("node")) {
    return { command: execPath, args: [entry, "acp"] };
  }
  // bun：`bun run <entry.ts> acp`
  return { command: execPath, args: ["run", entry, "acp"] };
}

/** buildRegistration 的选项 */
export interface BuildRegistrationOptions {
  /** dev 模式：注册当前源码入口，跳过全局安装 */
  dev?: boolean;
  /** 测试用：PATH 探测覆盖（仅非 dev 模式使用） */
  onPath?: (cmd: string) => boolean;
  /** 测试用：PATH 绝对路径解析覆盖（仅非 dev 模式使用） */
  resolveOnPath?: (cmd: string) => string | null;
  /** 测试用：干净 PATH 可执行性校验覆盖（仅非 dev 模式使用） */
  isExecutableOnCleanPath?: (command: string) => boolean;
  /** 测试用：文件可执行性覆盖（仅非 dev 模式使用） */
  isExecutableFile?: (file: string) => boolean;
  /** 测试用：源码入口覆盖 */
  entryPath?: string;
  /** 测试用：解释器路径覆盖 */
  execPath?: string;
  /** 内部：已解析的启动命令（install 复用，避免重复解析 / 重复 spawn） */
  launch?: LaunchCommand;
}

/**
 * 解析注册用的启动命令（dev 模式走源码入口，否则走绝对路径优先的解析链）。
 *
 * @param options - dev 开关与测试覆盖
 * @returns 启动命令 + 来源 + 警告
 */
export function resolveRegistrationCommand(
  options: BuildRegistrationOptions = {},
): LaunchCommand {
  if (options.launch) return options.launch;
  if (options.dev) {
    const dev = resolveDevLaunchCommand({
      ...(options.entryPath !== undefined ? { entryPath: options.entryPath } : {}),
      ...(options.execPath !== undefined ? { execPath: options.execPath } : {}),
    });
    const execName = basename(dev.command).toLowerCase();
    const source: LaunchCommandSource = execName.includes("fengagent")
      ? "binary"
      : execName.includes("node")
        ? "node-launcher"
        : "bun-source";
    return { ...dev, source };
  }
  return resolveLaunchCommand({
    ...(options.onPath !== undefined ? { onPath: options.onPath } : {}),
    ...(options.resolveOnPath !== undefined ? { resolveOnPath: options.resolveOnPath } : {}),
    ...(options.isExecutableOnCleanPath !== undefined
      ? { isExecutableOnCleanPath: options.isExecutableOnCleanPath }
      : {}),
    ...(options.isExecutableFile !== undefined
      ? { isExecutableFile: options.isExecutableFile }
      : {}),
    ...(options.execPath !== undefined ? { execPath: options.execPath } : {}),
    ...(options.entryPath !== undefined ? { argv1: options.entryPath } : {}),
  });
}

/**
 * 构建注册内容。
 *
 * @param options - dev 模式开关与测试覆盖
 * @returns 待写入 `~/.multica/runtimes/fengagent.json` 的对象
 */
export function buildRegistration(
  options: BuildRegistrationOptions = {},
): RuntimeRegistration {
  const { command, args } = resolveRegistrationCommand(options);
  const workdir = resolveWorkdir();
  const reg: RuntimeRegistration = {
    provider: "fengagent",
    displayName: "FengAgentCli",
    launchHeader: "fengagent acp",
    protocol: "acp",
    command,
    args,
    version: VERSION,
    capabilities: ["text", "tools", "streaming", "multi-agent", "mcp"],
    description: "开源本地 AI Agent CLI 工具 — 对话、工具调用、多Agent、WebUI",
  };
  if (workdir) {
    reg.workdir = workdir;
  }
  return reg;
}

/** installRuntimeRegistration 的选项 */
export interface InstallRuntimeOptions {
  /** 是否把项目级凭据补齐到全局配置（默认 true） */
  seedGlobalConfig?: boolean;
  /** 全局配置文件路径覆盖（测试用，默认 ~/.fengagent/config.json） */
  globalConfigPath?: string;
  /** 项目配置根目录覆盖（测试用，默认自动探测） */
  projectDir?: string;
  /** dev 模式：注册当前源码入口，不要求全局安装 */
  dev?: boolean;
  /** 测试用：PATH 探测覆盖（仅非 dev 模式使用） */
  onPath?: (cmd: string) => boolean;
  /** 测试用：PATH 绝对路径解析覆盖（仅非 dev 模式使用） */
  resolveOnPath?: (cmd: string) => string | null;
  /** 测试用：干净 PATH 可执行性校验覆盖（仅非 dev 模式使用） */
  isExecutableOnCleanPath?: (command: string) => boolean;
  /** 测试用：文件可执行性覆盖（仅非 dev 模式使用） */
  isExecutableFile?: (file: string) => boolean;
  /** 测试用：源码入口覆盖 */
  entryPath?: string;
  /** 测试用：解释器路径覆盖 */
  execPath?: string;
}

/** 凭据补齐结果 */
export interface CredentialSeedResult {
  /** 全局配置文件路径 */
  path: string;
  /** 本次写入的键 */
  keys: PortableCredentialKey[];
}

/** installRuntimeRegistration 的返回值 */
export interface InstallRuntimeResult {
  /** 运行时注册文件路径 */
  file: string;
  /** 写入的注册内容 */
  registration: RuntimeRegistration;
  /** 启动命令解析结果（来源 / 警告；安装输出据此提示） */
  launch: LaunchCommand;
  /** 凭据补齐结果（未补齐时为 null） */
  credentials: CredentialSeedResult | null;
}

/**
 * 写入本地运行时注册文件，并把项目级凭据补齐到全局配置。
 *
 * 为什么需要补齐：Multica 每次对话都在全新的空工作目录
 * （`task-<id>/workdir`）里拉起运行时，cwd 下没有 `.fengagent/config.json`，
 * 注册文件里的 workdir 对「自定义运行时 profile」并不生效；只有全局配置
 * `~/.fengagent/config.json` 能让凭据在任何工作目录可见。
 *
 * @param options - 可选：跳过凭据补齐 / 覆盖路径（测试）
 * @returns 注册文件路径 + 写入内容 + 凭据补齐结果
 */
export function installRuntimeRegistration(
  options: InstallRuntimeOptions = {},
): InstallRuntimeResult {
  const dir = runtimeRegistrationsDir();
  mkdirSync(dir, { recursive: true });
  const file = runtimeRegistrationPath();
  const launch = resolveRegistrationCommand({
    ...(options.dev !== undefined ? { dev: options.dev } : {}),
    ...(options.onPath !== undefined ? { onPath: options.onPath } : {}),
    ...(options.resolveOnPath !== undefined ? { resolveOnPath: options.resolveOnPath } : {}),
    ...(options.isExecutableOnCleanPath !== undefined
      ? { isExecutableOnCleanPath: options.isExecutableOnCleanPath }
      : {}),
    ...(options.isExecutableFile !== undefined
      ? { isExecutableFile: options.isExecutableFile }
      : {}),
    ...(options.entryPath !== undefined ? { entryPath: options.entryPath } : {}),
    ...(options.execPath !== undefined ? { execPath: options.execPath } : {}),
  });
  const reg = buildRegistration({
    ...(options.dev !== undefined ? { dev: options.dev } : {}),
    launch,
  });
  writeFileSync(file, JSON.stringify(reg, null, 2) + "\n", "utf-8");

  let credentials: CredentialSeedResult | null = null;
  if (options.seedGlobalConfig !== false) {
    const projectDir = options.projectDir ?? resolveWorkdir();
    if (projectDir) {
      const promoted = promoteCredentialsToGlobal(readProjectCredentials(projectDir), {
        globalPath: options.globalConfigPath,
      });
      if (promoted) {
        credentials = { path: promoted.path, keys: promoted.keys };
      }
    }
  }

  return { file, registration: reg, launch, credentials };
}


/**
 * 删除本地运行时注册文件。
 *
 * @returns 被删除的文件路径；文件不存在时返回 null
 */
export function uninstallRuntimeRegistration(): string | null {
  const file = runtimeRegistrationPath();
  if (existsSync(file)) {
    rmSync(file, { force: true });
    return file;
  }
  return null;
}
