/**
 * @fengagent/server — 本机 agent CLI 发现（PATH 枚举）
 *
 * 「这台电脑上装了哪些 agent cli」的事实来源，对标 multica daemon 的
 * `probeAgentCLIs()`：**发现发生在本地**，服务端只是把结果合并进「可选 runtime」列表。
 * 注册表（`runtimes.json`）记的是「用户注册了谁」，本模块补的是「本机还装了谁」。
 *
 * 三条边界**刻意不合并成一个布尔**：
 * 1. `installed` —— PATH 里能不能解析到可执行文件（本模块，零 spawn）；
 * 2. `supported` —— dispatch 是否实现了它的启动协议（{@link SUPPORTED_PROTOCOLS}）；
 * 3. `probeStatus` —— 真握手过没有（懒探测：进页只扫 PATH，点「探测」才 spawn）。
 *
 * 所以「装了但还不能派发」（codex / opencode / gemini）会带着 `status: "unsupported"`
 * 出现在列表里 —— owner 要的是「看到电脑上装了哪些 cli」，只列能派发的会让他觉得
 * 没识别到；同时 `supported: false` 保证不冒充可绑定。
 *
 * 性能：一次扫描 = 每个已知 CLI × PATH 目录 × PATHEXT 次 `statSync`，毫秒级；
 * 结果缓存 {@link DISCOVERY_TTL_MS}（按 PATH/PATHEXT 变化失效），`refresh` 可绕过。
 * **不 spawn**：`--version` / 握手只在显式探测时跑（dsh 冷启 ~13s 的教训）。
 */

import { resolveExecutable } from "./executable-path.ts";
import { SUPPORTED_PROTOCOLS } from "./agent-runtimes.ts";
import type { RuntimeInfo } from "./agent-runtimes.ts";

/** 发现缓存有效期（毫秒）：PATH 不变时重复进页不再逐条 stat */
export const DISCOVERY_TTL_MS = 30_000;

/** 一张已知 agent CLI 的描述（怎么找、怎么拉起、能不能派发） */
export interface KnownAgentCli {
  /** 注册名（也是 `dispatch_task` 的 agent 参数；与注册表条目同键） */
  name: string;
  /** 展示名 */
  label: string;
  /** PATH 上的默认命令名（Windows 由 PATHEXT 补后缀） */
  command: string;
  /** 建议的启动参数 */
  args: readonly string[];
  /** 启动协议（`acp` / `claude-stream-json` / 自有协议） */
  protocol: string;
  /** dispatch 是否实现了这个协议（false = 只展示，不冒充可绑定） */
  supported: boolean;
  /** `supported: false` 时给人看的原因 */
  unsupportedReason?: string;
}

/**
 * 已知 agent CLI 清单（发现范围）。
 *
 * 前四条是**已经能派发**的协议：`fengagent acp` / `dsh-acp acp` / `kimi acp`
 * （NDJSON JSON-RPC 长驻）与 `claude -p --output-format stream-json`（一次性事件流）；
 * `traecli acp serve` 是 ACP 服务端（`traecli acp --help` 只有 serve 一个子命令）。
 *
 * 后五条我们认识但 dispatch 还没实现对应客户端，因此只列 `unsupported`：
 * - `codex app-server`：自有 JSON-RPC；
 * - `opencode run --json`：一次性事件流；
 * - `gemini`：multica 自己也没有这个 provider，FengAgentCli 没有驱动。
 */
export const KNOWN_AGENT_CLIS: readonly KnownAgentCli[] = [
  {
    name: "fengagent",
    label: "FengAgent",
    command: "fengagent",
    args: ["acp"],
    protocol: "acp",
    supported: true,
  },
  {
    name: "dsh",
    label: "DSH",
    command: "dsh-acp",
    args: ["acp"],
    protocol: "acp",
    supported: true,
  },
  {
    name: "kimi",
    label: "Kimi CLI",
    command: "kimi",
    args: ["acp"],
    protocol: "acp",
    supported: true,
  },
  {
    name: "claude",
    label: "Claude Code",
    command: "claude",
    // claude 不是 ACP：参数由驱动自己拼（`-p --output-format stream-json`）
    args: [],
    protocol: "claude-stream-json",
    supported: true,
  },
  {
    name: "traecli",
    label: "Trae CLI",
    command: "traecli",
    args: ["acp", "serve"],
    protocol: "acp",
    supported: true,
  },
  {
    name: "codex",
    label: "Codex CLI",
    command: "codex",
    args: ["app-server"],
    protocol: "codex-app-server",
    supported: false,
    unsupportedReason:
      "codex 走 app-server（自有 JSON-RPC），dispatch 还没实现这个协议，装上也不能派发。",
  },
  {
    name: "opencode",
    label: "opencode",
    command: "opencode",
    args: ["run", "--json"],
    protocol: "opencode-run-json",
    supported: false,
    unsupportedReason:
      "opencode 走 `run --json`（一次性事件流），不在 dispatch 已实现的协议里（acp / claude-stream-json），装上也不能派发。",
  },
  {
    name: "gemini",
    label: "Gemini CLI",
    command: "gemini",
    args: [],
    protocol: "gemini-cli",
    supported: false,
    unsupportedReason:
      "gemini CLI 没有对应的运行时驱动，装上也不能派发（multica 自身也没有 gemini provider）。",
  },
  {
    name: "hermes",
    label: "Hermes Agent",
    command: "hermes",
    args: [],
    protocol: "hermes-agent",
    supported: false,
    unsupportedReason:
      "hermes 是 Multica 侧的 agent 运行时（自有协议），FengAgentCli 的 dispatch 没有对应驱动，装上也不能派发。",
  },
  {
    name: "openclaw",
    label: "OpenClaw",
    command: "openclaw",
    args: [],
    protocol: "openclaw-cli",
    supported: false,
    unsupportedReason:
      "openclaw CLI 没有对应的运行时驱动，装上也不能派发（与 multica 的 provider 清单对齐时补录）。",
  },
];

/** 发现到的本机 CLI（`installed` 恒为 true —— 没装的不会出现在这里） */
export interface DiscoveredAgentCli {
  name: string;
  label: string;
  /** PATH 上解析到的**真实路径**（Windows 带 `.cmd` / `.exe` 后缀） */
  command: string;
  args: string[];
  protocol: string;
  supported: boolean;
  installed: true;
  /** 来源/原因说明（前端直接展示） */
  detail: string;
}

/** 列表项的可用状态（`unsupported` 优先于探测态：协议都不支持，探不探都派发不出去） */
export type AvailableRuntimeStatus = "ok" | "unreachable" | "unprobed" | "unsupported";

/** `GET /api/runtimes/available` 的条目（与 KG 的前端契约对齐） */
export interface AvailableRuntime {
  name: string;
  /** 来源：注册表 / PATH 自动发现 */
  source: "registered" | "discovered";
  /** 展示名（发现项才有；注册项前端用 name） */
  label?: string;
  /** 可执行文件（注册项是注册的 command，发现项是解析到的绝对路径） */
  command: string;
  args: string[];
  protocol: string;
  /** 是否已进注册表（可直接绑定） */
  registered: boolean;
  /** PATH 里是否存在（注册项可能被卸载/改名） */
  installed: boolean;
  /** dispatch 是否实现了它的协议 */
  supported: boolean;
  status: AvailableRuntimeStatus;
  /** 最近一次探测拿到的版本（没探过就没有） */
  version?: string;
  agentName?: string;
  probeStatus?: "ok" | "unreachable" | "unprobed";
  probeError?: string;
  probeErrorCode?: string;
  probedAt?: string;
  enabled?: boolean;
  /** 来源/原因说明（PATH 扫描 / 协议未实现 / 预置可选…） */
  detail?: string;
}

/** 发现选项（测试可覆盖 PATH / PATHEXT / 平台与缓存） */
export interface DiscoverOptions {
  path?: string;
  pathext?: string;
  platform?: NodeJS.Platform;
  /** 绕过缓存重新扫一遍 */
  refresh?: boolean;
  now?: () => number;
}

interface DiscoveryCache {
  key: string;
  at: number;
  items: readonly DiscoveredAgentCli[];
}

let cache: DiscoveryCache | undefined;

/** 清空发现缓存（测试用；也便于运维在装完 CLI 后立刻生效） */
export function resetDiscoveryCache(): void {
  cache = undefined;
}

/**
 * 扫描 PATH，列出本机装了哪些已知 agent CLI。
 *
 * **只做 statSync，不 spawn**：版本/握手属于懒探测（`POST /api/runtimes/:name/probe`）。
 *
 * @param options - PATH / PATHEXT / 平台 / 缓存覆盖
 * @returns 发现项（按 {@link KNOWN_AGENT_CLIS} 的顺序；没装的直接缺席）
 */
export function discoverAgentClis(options: DiscoverOptions = {}): DiscoveredAgentCli[] {
  const platform = options.platform ?? process.platform;
  const pathValue = options.path ?? process.env.PATH ?? "";
  const pathext = options.pathext ?? process.env.PATHEXT ?? "";
  const now = options.now ?? Date.now;
  const key = `${platform}\u0000${pathValue}\u0000${pathext}`;

  if (
    options.refresh !== true &&
    cache !== undefined &&
    cache.key === key &&
    now() - cache.at < DISCOVERY_TTL_MS
  ) {
    return cache.items.map(cloneDiscovered);
  }

  const items: DiscoveredAgentCli[] = [];
  for (const cli of KNOWN_AGENT_CLIS) {
    const resolved = resolveExecutable(cli.command, { path: pathValue, pathext, platform });
    if (resolved === null) continue;
    items.push({
      name: cli.name,
      label: cli.label,
      command: resolved,
      args: [...cli.args],
      protocol: cli.protocol,
      supported: cli.supported,
      installed: true,
      detail: cli.supported
        ? "PATH 扫描发现（未注册）：选中即可一键注册并绑定。"
        : (cli.unsupportedReason ?? "dispatch 还没有实现这个协议，装上也不能派发。"),
    });
  }

  cache = { key, at: now(), items };
  return items.map(cloneDiscovered);
}

/**
 * 合并「已注册」与「PATH 发现」→ 前端下拉要的一份列表。
 *
 * 规则：
 * - 注册表顺序在前（用户显式注册的优先展示）；
 * - 同名 / 同可执行文件的发现项**不重复列**（注册项赢）；
 * - `status` 三态由 `supported` × `probeStatus` 决定，不合成布尔。
 *
 * @param registered - `AgentRuntimeRegistry#list()` 的结果（含探测缓存）
 * @param discovered - 发现结果（默认现扫一次 PATH）
 * @param signals - 与 discovery 同源的解析信号（PATH/PATHEXT/平台；测试注入用，
 *   缺省用真实进程环境）——注册项的 installed 判定不得用另一套信号源（缺陷 3）
 */
export function mergeAvailableRuntimes(
  registered: readonly RuntimeInfo[],
  discovered: readonly DiscoveredAgentCli[] = discoverAgentClis(),
  signals: Pick<DiscoverOptions, "path" | "pathext" | "platform"> = {},
): AvailableRuntime[] {
  const merged: AvailableRuntime[] = [];
  const takenNames = new Set<string>();
  const takenPaths = new Set<string>();
  const platform = signals.platform ?? process.platform;
  const resolveSignals = {
    ...(signals.path === undefined ? {} : { path: signals.path }),
    ...(signals.pathext === undefined ? {} : { pathext: signals.pathext }),
    platform,
  };

  for (const info of registered) {
    // 注册项优先用 executable（不含 args）；老数据没有 executable 时回退 command
    const command = info.executable ?? info.command;
    const resolved = resolveExecutable(command, resolveSignals);
    const installed = resolved !== null;
    const protocol = info.protocol ?? "acp";
    const supported = isSupportedProtocol(protocol);
    const probeStatus = info.probeStatus ?? "unprobed";
    takenNames.add(info.name);
    takenPaths.add(pathKey(resolved ?? command, platform));

    merged.push({
      name: info.name,
      source: "registered",
      command: resolved ?? command,
      args: [...(info.args ?? [])],
      protocol,
      registered: true,
      installed,
      supported,
      status: supported ? registeredStatus(probeStatus) : "unsupported",
      ...(info.agentVersion === "" ? {} : { version: info.agentVersion }),
      ...(info.agentName === "" ? {} : { agentName: info.agentName }),
      probeStatus,
      ...(info.probeError === undefined ? {} : { probeError: info.probeError }),
      ...(info.probeErrorCode === undefined ? {} : { probeErrorCode: info.probeErrorCode }),
      ...(info.probedAt === undefined ? {} : { probedAt: info.probedAt }),
      enabled: info.enabled,
      detail: registeredDetail(info, supported, installed),
    });
  }

  const rest = [...discovered].sort((a, b) => a.name.localeCompare(b.name));
  for (const cli of rest) {
    if (takenNames.has(cli.name)) continue;
    const key = pathKey(cli.command, platform);
    if (takenPaths.has(key)) continue;
    takenNames.add(cli.name);
    takenPaths.add(key);
    merged.push({
      name: cli.name,
      source: "discovered",
      label: cli.label,
      command: cli.command,
      args: [...cli.args],
      protocol: cli.protocol,
      registered: false,
      installed: cli.installed,
      supported: cli.supported,
      status: cli.supported ? "unprobed" : "unsupported",
      // 发现阶段不 spawn：统一 unprobed，点「探测」才真握手
      probeStatus: "unprobed",
      detail: cli.detail,
    });
  }

  return merged;
}

/** 协议是否在 dispatch 已实现范围内 */
export function isSupportedProtocol(protocol: string): boolean {
  return (SUPPORTED_PROTOCOLS as readonly string[]).includes(protocol);
}

function cloneDiscovered(item: DiscoveredAgentCli): DiscoveredAgentCli {
  return { ...item, args: [...item.args] };
}

function registeredStatus(probeStatus: RuntimeInfo["probeStatus"]): AvailableRuntimeStatus {
  if (probeStatus === "ok") return "ok";
  if (probeStatus === "unreachable") return "unreachable";
  return "unprobed";
}

function registeredDetail(info: RuntimeInfo, supported: boolean, installed: boolean): string {
  if (!supported) {
    return "已注册，但启动协议不在 dispatch 已实现范围内（acp / claude-stream-json），不能派发。";
  }
  if (!installed) {
    return info.optional === true
      ? "已注册（预置可选）：PATH 里没有这个命令，没装属于正常状态。"
      : "已注册，但 PATH 里已找不到这个命令（可能被卸载或改名）。";
  }
  if (info.optional === true) return "已注册（预置可选）。";
  return "已注册。";
}

/** 去重键：Windows 路径大小写不敏感（平台与 discovery 同源，可注入） */
function pathKey(path: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? path.toLowerCase() : path;
}
