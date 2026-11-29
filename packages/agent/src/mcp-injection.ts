/**
 * @fengagent/agent — 派单时的 MCP 注入计划（P3-2）
 *
 * 一个 agent 挂了 N 个 MCP server，派单时要按**目标 runtime 的协议**把配置送进去：
 *
 * | 协议 | 注入通道 | 支持度 |
 * |---|---|---|
 * | `acp` | `session/new` / `session/resume` 的 `mcpServers` | 协议原生字段；目标忽略时不影响会话 |
 * | `claude-stream-json` | `--mcp-config <json>` | Claude Code 原生 |
 *
 * 两条硬约束：
 *
 * 1. **命名空间防冲突**：server 名会进工具名（`mcp__<server>__<tool>`），
 *    两个名字清洗后相同（`a.b` / `a_b`）会撞在一起 —— 这里统一分配互不冲突的
 *    别名，载荷与事件里都用别名，目标侧看到的名字就是唯一的。
 * 2. **降级不是失败**：未配置 MCP / 目标协议不支持 / 配置读失败，都只产出一条
 *    warning 交给服务层记事件，派单照常跑完（MCP 是增强，不是派单的前置条件）。
 */

/** 注入用的 server 配置（结构兼容 `AgentMcpServerConfig`，不反向依赖 agent 包类型） */
export interface McpInjectionServer {
  type: "stdio" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  timeout?: number;
  enabled?: boolean;
}

/** 一次派单的注入计划 */
export interface McpInjectionPlan {
  /** 本次真正注入的 server 名（别名，已去冲突） */
  names: string[];
  /** ACP `session/new` 的 `mcpServers` 载荷 */
  acpServers: unknown[];
  /** Claude `--mcp-config` 的 JSON 载荷；无则 null */
  claudeConfig: { mcpServers: Record<string, unknown> } | null;
  /** 降级说明（服务层记 `task/mcp` 事件；不阻断派单） */
  warnings: string[];
}

/** 空计划（未配置时用） */
const EMPTY_PLAN: McpInjectionPlan = {
  names: [],
  acpServers: [],
  claudeConfig: null,
  warnings: [],
};

/** 工具名/协议名里安全的片段（与 tools 包 `sanitize` 同口径） */
export function sanitizeMcpName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * 分配互不冲突的 server 别名。
 *
 * `a.b` 与 `a_b` 清洗后同为 `a_b`：先到先得，后来者加 `-2`、`-3` 后缀。
 * 返回 `原名 → 别名`，保持原对象键顺序（稳定输出便于断言）。
 */
export function assignMcpAliases(names: readonly string[]): Map<string, string> {
  const used = new Set<string>();
  const aliases = new Map<string, string>();
  for (const name of names) {
    const base = sanitizeMcpName(name) || "server";
    let alias = base;
    for (let index = 2; used.has(alias); index += 1) {
      alias = `${base}-${index}`;
    }
    used.add(alias);
    aliases.set(name, alias);
  }
  return aliases;
}

/** 单个 server → ACP `mcpServers` 元素 */
function toAcpServer(name: string, server: McpInjectionServer): Record<string, unknown> {
  if (server.type === "sse") {
    return {
      name,
      type: "sse",
      url: server.url ?? "",
      ...(server.headers === undefined ? {} : { headers: server.headers }),
    };
  }
  return {
    name,
    command: server.command ?? "",
    args: server.args ?? [],
    ...(server.env === undefined ? {} : { env: server.env }),
    ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
  };
}

/** 单个 server → Claude `--mcp-config` 的 `mcpServers[name]` */
function toClaudeServer(server: McpInjectionServer): Record<string, unknown> {
  if (server.type === "sse") {
    return {
      type: "sse",
      url: server.url ?? "",
      ...(server.headers === undefined ? {} : { headers: server.headers }),
    };
  }
  return {
    command: server.command ?? "",
    args: server.args ?? [],
    ...(server.env === undefined ? {} : { env: server.env }),
    ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
  };
}

/**
 * 计算注入计划。
 *
 * @param protocol - 目标 runtime 的协议（`acp` / `claude-stream-json`；缺省按 acp）
 * @param servers - agent 的 MCP server 配置（只应传启用中的）
 * @param options.unsupportedHint - 不支持时的提示前缀（默认 `unsupported_mcp`）
 */
export function planMcpInjection(
  protocol: string | undefined,
  servers: Record<string, McpInjectionServer>,
  options: { unsupportedHint?: string } = {},
): McpInjectionPlan {
  const enabled = Object.entries(servers).filter(([, server]) => server.enabled !== false);
  if (enabled.length === 0) return EMPTY_PLAN;

  const normalized = protocol ?? "acp";
  if (normalized !== "acp" && normalized !== "claude-stream-json") {
    return {
      names: [],
      acpServers: [],
      claudeConfig: null,
      warnings: [
        `${options.unsupportedHint ?? "unsupported_mcp"}: 目标协议 ${normalized} 不支持 MCP 注入，已跳过 ${enabled.length} 个 server`,
      ],
    };
  }

  const aliases = assignMcpAliases(enabled.map(([name]) => name));
  const names = [...aliases.values()];
  if (normalized === "claude-stream-json") {
    const mcpServers: Record<string, unknown> = {};
    for (const [name, server] of enabled) {
      mcpServers[aliases.get(name)!] = toClaudeServer(server);
    }
    return { names, acpServers: [], claudeConfig: { mcpServers }, warnings: [] };
  }

  return {
    names,
    acpServers: enabled.map(([name, server]) => toAcpServer(aliases.get(name)!, server)),
    claudeConfig: null,
    warnings: [],
  };
}
