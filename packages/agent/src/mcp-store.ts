/**
 * @fengagent/agent — 智能体级 MCP Server 配置仓（P3-2）
 *
 * 一个 agent 一个目录，MCP server 定义落在 `agents/<id>/mcp.json`：
 *
 * ```json
 * {
 *   "version": 1,
 *   "servers": {
 *     "github": {
 *       "type": "stdio",
 *       "command": "npx",
 *       "args": ["-y", "@modelcontextprotocol/server-github"],
 *       "env": { "GITHUB_TOKEN": "***" },
 *       "enabled": true
 *     },
 *     "docs": { "type": "sse", "url": "https://example.com/sse", "enabled": true }
 *   }
 * }
 * ```
 *
 * 为什么是文件而不是新表：与 `agent.md` / `config.json` 同一口径（目录即真相、
 * 可 git、可手改、删目录即下线），且派单进程与 WebUI 服务都能零迁移读到。
 * `config.json.mcp` 保留为「启用中的 server 名」兼容视图（与 `config.skills` 同构）。
 *
 * 凭据：`env` / `headers` 的值是敏感材料，落盘文件按 0600 写；对外接口只回掩码
 * （`****`），写回时掩码表示「沿用旧值」。
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

// ──────────────────────────────────────────────
// 类型
// ──────────────────────────────────────────────

/** server 名的合法形态（与工具名命名空间同一约束） */
export const MCP_SERVER_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** stdio 传输配置 */
export interface McpStdioServerConfig {
  type: "stdio";
  /** 可执行文件名/路径（如 `npx` / `node`） */
  command: string;
  args: string[];
  /** 子进程环境变量（敏感；对外只回掩码） */
  env?: Record<string, string>;
  /** 子进程工作目录 */
  cwd?: string;
  /** 连接超时（毫秒） */
  timeout?: number;
  enabled: boolean;
  /** 展示用备注 */
  description?: string;
}

/** SSE 传输配置 */
export interface McpSseServerConfig {
  type: "sse";
  url: string;
  /** 自定义请求头（敏感；对外只回掩码） */
  headers?: Record<string, string>;
  timeout?: number;
  enabled: boolean;
  description?: string;
}

export type AgentMcpServerConfig = McpStdioServerConfig | McpSseServerConfig;

/** 仓内一条记录 */
export interface AgentMcpServerEntry {
  name: string;
  config: AgentMcpServerConfig;
  createdAt: number;
  updatedAt: number;
}

/** 对外视图（敏感值掩码） */
export interface AgentMcpServerView {
  name: string;
  type: "stdio" | "sse";
  enabled: boolean;
  /** stdio：可执行文件；sse：URL */
  target: string;
  args: string[];
  /** 有值的 env key（不泄漏值） */
  envKeys: string[];
  /** 有值的 header key（不泄漏值） */
  headerKeys: string[];
  timeout?: number;
  description?: string;
  /** 是否在 `config.mcp`（启用挂载名单）里 */
  mounted: boolean;
  updatedAt: string;
}

/** 错误码（路由映射 HTTP 状态） */
export type AgentMcpErrorCode = "not_found" | "conflict" | "invalid_config" | "io_error";

/** 配置仓错误 */
export class AgentMcpError extends Error {
  readonly code: AgentMcpErrorCode;

  constructor(code: AgentMcpErrorCode, message: string) {
    super(message);
    this.name = "AgentMcpError";
    this.code = code;
  }

  get status(): 400 | 404 | 409 | 500 {
    switch (this.code) {
      case "not_found":
        return 404;
      case "conflict":
        return 409;
      case "invalid_config":
        return 400;
      default:
        return 500;
    }
  }

  toPayload(): { error: { code: AgentMcpErrorCode; message: string } } {
    return { error: { code: this.code, message: this.message } };
  }
}

/** 落盘文件形态 */
interface McpFile {
  version: 1;
  servers: Record<string, AgentMcpServerConfig>;
}

/** 建仓选项 */
export interface AgentMcpStoreOptions {
  /** `<dataRoot>/agents`（与 AgentRegistry.directory 同源） */
  agentsDir: string;
  now?: () => number;
}

// ──────────────────────────────────────────────
// 归一 / 校验
// ──────────────────────────────────────────────

/** 未知输入 → 合法配置（缺字段按传输类型补齐）；非法则抛 invalid_config */
export function normalizeMcpServerConfig(raw: unknown): AgentMcpServerConfig {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AgentMcpError("invalid_config", "MCP server 配置必须是对象");
  }
  const value = raw as Record<string, unknown>;
  const type = value.type === "sse" ? "sse" : "stdio";
  const enabled = value.enabled === undefined ? true : value.enabled === true;
  const timeout =
    typeof value.timeout === "number" && Number.isFinite(value.timeout) && value.timeout > 0
      ? Math.floor(value.timeout)
      : undefined;
  const description =
    typeof value.description === "string" && value.description.trim() !== ""
      ? value.description.trim()
      : undefined;

  if (type === "sse") {
    const url = typeof value.url === "string" ? value.url.trim() : "";
    if (url === "") {
      throw new AgentMcpError("invalid_config", "sse 传输必须提供 url");
    }
    if (!/^https?:\/\//i.test(url)) {
      throw new AgentMcpError("invalid_config", `sse url 必须是 http(s): ${url}`);
    }
    const headers = stringMap(value.headers, "headers");
    return {
      type: "sse",
      url,
      ...(headers === undefined ? {} : { headers }),
      ...(timeout === undefined ? {} : { timeout }),
      enabled,
      ...(description === undefined ? {} : { description }),
    };
  }

  const command = typeof value.command === "string" ? value.command.trim() : "";
  if (command === "") {
    throw new AgentMcpError("invalid_config", "stdio 传输必须提供 command");
  }
  const args = Array.isArray(value.args)
    ? value.args.filter((item): item is string => typeof item === "string")
    : [];
  const env = stringMap(value.env, "env");
  const cwd =
    typeof value.cwd === "string" && value.cwd.trim() !== "" ? value.cwd.trim() : undefined;
  return {
    type: "stdio",
    command,
    args,
    ...(env === undefined ? {} : { env }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(timeout === undefined ? {} : { timeout }),
    enabled,
    ...(description === undefined ? {} : { description }),
  };
}

/** `{K: string}` 校验（非字符串值直接拒，避免半截配置进运行时） */
function stringMap(raw: unknown, field: string): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new AgentMcpError("invalid_config", `${field} 必须是 {KEY: string} 对象`);
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "string") {
      throw new AgentMcpError("invalid_config", `${field}.${key} 必须是字符串`);
    }
    out[key] = value;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/** 敏感值掩码 */
export const MCP_SECRET_MASK = "****";

/**
 * 合并补丁：`****` 表示沿用旧值（与 `/api/agents/:id/env` 的掩码约定一致）。
 *
 * 只覆盖出现的字段；`type` 不允许跨传输改（stdio ↔ sse 的字段没有交集，
 * 直接改会留下半截配置）。
 */
export function mergeMcpServerConfig(
  current: AgentMcpServerConfig,
  patch: unknown,
): AgentMcpServerConfig {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
    throw new AgentMcpError("invalid_config", "MCP server 补丁必须是对象");
  }
  const value = patch as Record<string, unknown>;
  if (value.type !== undefined && value.type !== current.type) {
    throw new AgentMcpError(
      "invalid_config",
      `不支持改传输类型（${current.type} → ${String(value.type)}）；请删除后重建`,
    );
  }
  const merged: Record<string, unknown> = { ...current };
  for (const [key, next] of Object.entries(value)) {
    if (key === "type") continue;
    if (next === MCP_SECRET_MASK) continue;
    merged[key] = next;
  }
  if (current.type === "stdio") {
    merged.env = mergeSecretMap(current.env, value.env);
  } else {
    merged.headers = mergeSecretMap(current.headers, value.headers);
  }
  return normalizeMcpServerConfig(merged);
}

/** 掩码字段的逐 key 合并：`****` 保留旧值，其余以新值为准 */
function mergeSecretMap(
  current: Record<string, string> | undefined,
  patch: unknown,
): Record<string, string> | undefined {
  if (patch === undefined) return current;
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
    throw new AgentMcpError("invalid_config", "env/headers 必须是 {KEY: string} 对象");
  }
  const patched = patch as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(patched)) {
    if (typeof value !== "string") {
      throw new AgentMcpError("invalid_config", `env/headers.${key} 必须是字符串`);
    }
    if (value === MCP_SECRET_MASK) {
      const old = current?.[key];
      if (old !== undefined) out[key] = old;
      continue;
    }
    out[key] = value;
  }
  // patch 未列出的旧 key 保留（补丁语义，不是全量替换）
  for (const [key, value] of Object.entries(current ?? {})) {
    if (!(key in patched) && out[key] === undefined) out[key] = value;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/** 对外视图（敏感值只回 key 与掩码） */
export function toMcpServerView(
  entry: AgentMcpServerEntry,
  mountedNames: readonly string[],
): AgentMcpServerView {
  const { config } = entry;
  return {
    name: entry.name,
    type: config.type,
    enabled: config.enabled,
    target: config.type === "stdio" ? config.command : config.url,
    args: config.type === "stdio" ? config.args : [],
    envKeys: config.type === "stdio" ? Object.keys(config.env ?? {}) : [],
    headerKeys: config.type === "sse" ? Object.keys(config.headers ?? {}) : [],
    ...(config.timeout === undefined ? {} : { timeout: config.timeout }),
    ...(config.description === undefined ? {} : { description: config.description }),
    mounted: mountedNames.includes(entry.name),
    updatedAt: new Date(entry.updatedAt).toISOString(),
  };
}

// ──────────────────────────────────────────────
// 仓
// ──────────────────────────────────────────────

/**
 * 智能体 MCP 配置仓（文件即真相）。
 */
export class AgentMcpStore {
  private readonly agentsDir: string;

  constructor(options: AgentMcpStoreOptions) {
    this.agentsDir = options.agentsDir;
  }

  /** `<agents>/<id>/mcp.json` */
  fileOf(agentId: string): string {
    return join(this.agentsDir, agentId, "mcp.json");
  }

  /** 某 agent 的全部 server（按名字排序，UI 稳定；手改坏的条目跳过不拖垮列表） */
  list(agentId: string): AgentMcpServerEntry[] {
    const mtime = this.fileMtime(agentId);
    const entries: AgentMcpServerEntry[] = [];
    for (const [name, config] of Object.entries(this.readFile(agentId).servers)) {
      try {
        entries.push({
          name,
          config: normalizeMcpServerConfig(config),
          // mcp.json 不存时间戳；以文件 mtime 作为「最后更新」的近似值
          createdAt: mtime,
          updatedAt: mtime,
        });
      } catch {
        // 手工编辑出的半截配置：列表跳过；派单也不会注入它
      }
    }
    return entries.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 单条 */
  get(agentId: string, name: string): AgentMcpServerEntry | undefined {
    return this.list(agentId).find((entry) => entry.name === name);
  }

  /** 启用中的配置（派单注入用；`enabled:false` 不注入） */
  enabledConfigs(agentId: string): Record<string, AgentMcpServerConfig> {
    const out: Record<string, AgentMcpServerConfig> = {};
    for (const entry of this.list(agentId)) {
      if (entry.config.enabled) out[entry.name] = entry.config;
    }
    return out;
  }

  /** 新增（重名 409，不悄悄覆盖） */
  add(agentId: string, name: string, config: unknown): AgentMcpServerEntry {
    assertName(name);
    const file = this.readFile(agentId);
    if (file.servers[name] !== undefined) {
      throw new AgentMcpError("conflict", `MCP server 已存在: ${name}`);
    }
    file.servers[name] = normalizeMcpServerConfig(config);
    this.writeFile(agentId, file);
    return this.get(agentId, name)!;
  }

  /** 补丁更新（`****` 保留旧值）；不存在返回 undefined */
  patch(agentId: string, name: string, patch: unknown): AgentMcpServerEntry | undefined {
    const file = this.readFile(agentId);
    const current = file.servers[name];
    if (current === undefined) return undefined;
    file.servers[name] = mergeMcpServerConfig(normalizeMcpServerConfig(current), patch);
    this.writeFile(agentId, file);
    return this.get(agentId, name);
  }

  /** 全量替换（对齐 `PUT /:id/mcp`；导入/粘贴配置用） */
  replace(agentId: string, servers: Record<string, unknown>): AgentMcpServerEntry[] {
    const next: Record<string, AgentMcpServerConfig> = {};
    for (const [name, config] of Object.entries(servers)) {
      assertName(name);
      next[name] = normalizeMcpServerConfig(config);
    }
    this.writeFile(agentId, { version: 1, servers: next });
    return this.list(agentId);
  }

  /** 删除；返回是否真的删了 */
  remove(agentId: string, name: string): boolean {
    const file = this.readFile(agentId);
    if (file.servers[name] === undefined) return false;
    delete file.servers[name];
    this.writeFile(agentId, file);
    return true;
  }

  /** 读文件（不存在/坏文件都按空仓读；坏文件不阻断 UI） */
  private readFile(agentId: string): McpFile {
    const path = this.fileOf(agentId);
    if (!existsSync(path)) return { version: 1, servers: {} };
    try {
      const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<McpFile>;
      const servers =
        parsed.servers !== null && typeof parsed.servers === "object"
          ? (parsed.servers as Record<string, AgentMcpServerConfig>)
          : {};
      return { version: 1, servers };
    } catch {
      return { version: 1, servers: {} };
    }
  }

  /** 写文件（0600：env/headers 含凭据） */
  private writeFile(agentId: string, file: McpFile): void {
    const path = this.fileOf(agentId);
    try {
      mkdirSync(join(this.agentsDir, agentId), { recursive: true });
      writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      chmodSync(path, 0o600);
    } catch (err) {
      throw new AgentMcpError(
        "io_error",
        `写入 MCP 配置失败（${path}）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** 文件 mtime（毫秒）；文件不存在回 0 */
  private fileMtime(agentId: string): number {
    try {
      const path = this.fileOf(agentId);
      if (!existsSync(path)) return 0;
      return Math.floor(statSync(path).mtimeMs);
    } catch {
      return 0;
    }
  }
}

/** server 名校验 */
function assertName(name: string): void {
  if (!MCP_SERVER_NAME_PATTERN.test(name)) {
    throw new AgentMcpError(
      "invalid_config",
      `MCP server 名只能是小写字母/数字/._-（1-64 位），收到: ${name}`,
    );
  }
}
