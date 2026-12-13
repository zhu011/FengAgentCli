/**
 * @fengagent/server — createRuntime 装配的 Agent 工厂（Phase 2）
 *
 * 与 create-agent.ts 的旧式直接组装不同，本文件把 CLI `serve` 与 server 入口
 * 共用的 模型/工具/策略/存储/上下文/loop/图 全部经 createRuntime 插件化装配：
 * - ctx.model    — 模型服务（/model、/provider 经 ctx.model.switchProvider 切换）
 * - ctx.tools    — 工具服务
 * - ctx.storage  — 会话存储（SessionStore + GraphStore）
 * - ctx.context  — 上下文管理
 * - ctx.graph    — 对话可溯源 / 可回退
 * - ctx.loop     — agent loop 本身作为插件
 *
 * 行为与旧链路完全一致（薄适配既有实现），仅装配方式改为 Cordis 插件。
 */

import type { Agent } from "@fengagent/agent";
import {
  Agent as AgentClass,
  AgentMcpStore,
  AgentRegistry,
  ApprovalStore,
  ReflectionStore,
  RunRetention,
  SessionStore,
  SkillMountStore,
  SquadStore,
  TaskStore,
  buildAgentContext,
  createAgentDefinitionLoader,
  createSubagentRunner,
  renderDispatchPrompt,
} from "@fengagent/agent";
import type { AgentContext, ApprovalRequest as ApprovalRequestType } from "@fengagent/agent";
type ApprovalRequestStatus = ApprovalRequestType["status"];
import type {
  Config,
  PartialConfig,
  Session,
  AgentEvent,
  ToolContext,
  ToolInputOverride,
  SubagentRunner,
} from "@fengagent/core";
import { createSession, createUserMessage, loadConfig, resolveSettingsPath, ConfigSchema } from "@fengagent/core";
import type { LLMClient } from "@fengagent/llm";
import { createClientFromEnv, ReloadableLLMClient } from "@fengagent/llm";
import {
  createToolRegistry,
  registerBuiltinTools,
  createToolExecutor,
  createPermissionChecker,
  createHookRegistry,
  createListApprovalsTool,
  createResolveApprovalTool,
  createEscalateApprovalTool,
  registerMcpTools,
  createDispatchTaskTool,
  createDispatchTasksTool,
} from "@fengagent/tools";
import type {
  HookRegistry,
  McpRegistrationResult,
  PermissionChecker,
  ToolRegistry,
} from "@fengagent/tools";
import { createContextManager } from "@fengagent/context";
import type { ContextManager } from "@fengagent/context";
import { AgentTaskService } from "./agent-task-service.ts";
import { IntegrationService } from "./integrations/index.ts";
import { SquadService } from "./squad-service.ts";
import { SquadAutoCoordinator } from "./squad-auto.ts";
import { SkillService } from "./skill-service.ts";
import { createModelSettingsService, type ModelSettingsService } from "./model-settings.ts";
import type { AgentGroupService, GroupOrchestrator } from "@fengagent/groups";
import { AgentGroupStore } from "@fengagent/agent";
import {
  deepMerge,
  importMainData,
  resolveDataRoot,
  resolveReflectStoreOptions,
  resolveRunHistoryPolicy,
  runHistoryCutoff,
  RUN_HISTORY_SWEEP_INTERVAL_MS,
  writeSessionLog,
} from "@fengagent/shared";
import type { RunHistoryPolicy } from "@fengagent/shared";
// 注意：cordis/graph/events 携带 file:./vendor 依赖，bun 从其他 workspace 包按包名解析会失败，
// 因此此处用相对路径直接引用（tsconfig paths 对 tsc 同样生效）。
import { createRuntime } from "../../cordis/src/runtime.ts";
import { BUILTIN_PLUGINS } from "../../cordis/src/types.ts";
import type { FengRuntime, SessionStoreLike } from "../../cordis/src/types.ts";
// 插件市场目录（A）：`/api/plugins/market` 的数据面
import { MarketCatalog } from "../../cordis/src/market.ts";
// D：启动期宿主插件装载（扫 <dataRoot>/plugins → 协议路由 → loadDshPlugin）
import {
  loadBootPlugins,
  PluginBootState,
  readInstalledPluginManifests,
  type PluginBootContext,
} from "../../cordis/src/plugin-runtime.ts";
import { loadDshPlugin, type DshLoadContext } from "../../dsh-compat/src/loader.ts";
// 内部插件静态导入（#5 方案 A）：编译单文件二进制后仍能打包，见下方 DSH_PLUGIN_ENTRIES
import { dshCompatPlugin } from "../../dsh-compat/src/plugin.ts";
import { dshServicesPlugin } from "../../dsh-compat/src/services-plugin.ts";
import { groupPlugin, type GroupPluginOptions } from "@fengagent/group-plugin";
import type {
  ConversationNode,
  RollbackGranularity,
} from "../../graph/src/types.ts";
import {
  DualWriteSessionStore,
  EventGraphStore,
  EventStore,
} from "../../events/src/index.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

/* ------------------------------ 配置 → LLM 环境变量 ------------------------------ */

/** 将 Config 中的 Provider / API Key / BaseURL / Model 注入为 LLM 环境变量 */
export function buildEnvForLLM(
  config: Config,
  env?: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const envForLLM: Record<string, string | undefined> = {
    ...env,
    ...process.env,
  };

  function injectConfigEnv(key: string, configVal: string | undefined) {
    if (configVal !== undefined && configVal !== "" && !envForLLM[key]) {
      envForLLM[key] = configVal;
    }
  }

  injectConfigEnv("FENG_PROVIDER", config.provider);
  injectConfigEnv("FENG_MODEL", config.model);
  injectConfigEnv("ANTHROPIC_API_KEY", config.anthropicApiKey);
  injectConfigEnv("ANTHROPIC_BASE_URL", config.anthropicBaseUrl);
  injectConfigEnv("OPENAI_API_KEY", config.openaiApiKey);
  injectConfigEnv("OPENAI_BASE_URL", config.openaiBaseUrl);
  injectConfigEnv("OPENAI_COMPATIBLE_API_KEY", config.openaiCompatibleApiKey);
  injectConfigEnv("OPENAI_COMPATIBLE_BASE_URL", config.openaiCompatibleBaseUrl);
  injectConfigEnv("OPENAI_COMPATIBLE_MODEL", config.openaiCompatibleModel);
  injectConfigEnv("GOOGLE_API_KEY", config.googleApiKey);
  injectConfigEnv("GOOGLE_BASE_URL", config.googleBaseUrl);

  return envForLLM;
}

/* ------------------------------ 工具授权：config → env 桥接 ------------------------------ */

/**
 * 把 config 里的工具授权字段注入成 `FENG_*` 环境变量。
 *
 * 为什么必须桥接：权限检查器（`@fengagent/tools/permission.ts`）只读 `process.env`，
 * 不认 config 对象；而 `createRuntimeAgent` 是 TUI / `fengagent serve` /
 * `fengagent acp` / dev server 四个入口的共用装配点。
 *
 * 历史上这步只写在 `packages/server/src/entry.ts` 里，于是另外三个入口写进
 * `config.json` 的 `autoApproveTools` / `allowedTools` / `deniedTools` 被静默忽略
 * —— 用户配了「全授权」却不生效，只有 `FENG_AUTO_APPROVE_TOOLS=1` 一条路。
 *
 * 语义：env 显式设置优先（不覆盖），否则落 config 的已解析值
 * （`loadConfig` 本身就是「文件 < env」，所以 config 值 = 生效值）。
 *
 * @param config - 已解析配置（含 autoApproveTools / allowedTools / deniedTools）
 * @param env - 目标环境变量表，默认 `process.env`（权限检查器实际读取的那份）
 * @returns 本次实际注入的变量名（便于调用方记录/测试）
 */
export function applyToolPermissionEnvFromConfig(
  config: Pick<Config, "autoApproveTools" | "allowedTools" | "deniedTools">,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const injected: string[] = [];

  function inject(key: string, value: string | undefined): void {
    if (value === undefined || value === "") return;
    if (env[key]) return; // 显式 env 优先，不覆盖
    env[key] = value;
    injected.push(key);
  }

  if (config.autoApproveTools) {
    inject("FENG_AUTO_APPROVE_TOOLS", "true");
  }
  inject("FENG_ALLOWED_TOOLS", config.allowedTools);
  inject("FENG_DENIED_TOOLS", config.deniedTools);

  return injected;
}

/* ------------------------------ 热切换状态（/model、/provider 底座） ------------------------------ */

interface ReloadState {
  client: ReloadableLLMClient;
  config: Config;
  env?: Record<string, string | undefined>;
  runtime: FengRuntime | null;
}

let reloadState: ReloadState | null = null;

/**
 * 运行时替换 Provider / 模型（/provider set、/model 调用）。
 *
 * 有 runtime 时经 ctx.model.switchProvider 插件化切换（onSwitch 同步重建 client），
 * 无 runtime（单元测试直构 Agent）时回退到旧链路直接替换 ReloadableLLMClient。
 */
export function reloadProvider(patch: PartialConfig): Config | null {
  if (!reloadState) return null;
  const merged = deepMerge(
    { ...reloadState.config },
    patch as Record<string, unknown>,
  );
  const newConfig = ConfigSchema.parse(merged);
  // 先原地更新 config（onSwitch 读取最新值重建 client）
  Object.assign(reloadState.config, newConfig);

  const runtime = reloadState.runtime;
  if (runtime) {
    const model = runtime.ctx.model;
    if (model?.switchProvider) {
      // switchProvider 的 onSwitch 为同步实现，状态在返回前已落地
      void model.switchProvider(newConfig.provider, {
        model: newConfig.model,
      });
      return reloadState.config;
    }
  }

  // 旧链路：无 runtime（如直接构造 Agent 的测试）— 直接重建 client 并热替换
  const envForLLM = buildEnvForLLM(newConfig, reloadState.env);
  const { client } = createClientFromEnv(envForLLM);
  reloadState.client.setClient(client);
  return reloadState.config;
}

/* ------------------------------ Agent 创建选项 / 结果 ------------------------------ */

export interface CreateRuntimeAgentOptions {
  /** 命令行参数覆盖（最高优先级配置） */
  cliArgs?: PartialConfig;
  /** 自定义环境变量（默认 process.env） */
  env?: Record<string, string | undefined>;
  /** 工作目录（默认 process.cwd()） */
  workdir?: string;
  /** 是否启用会话持久化（默认 true） */
  enableSessionStore?: boolean;
  /**
   * 是否装配并启动外部平台入站触发器（默认 false）。
   *
   * 只有**长驻的 HTTP 服务**（`fengagent serve` / server entry）才该开：
   * ACP 模式每次 Multica 任务都会新建一个进程，若在那边启动飞书 WS，会撞上
   * 「一个应用同时只允许一条长连接」的限制，也会把同一条事件重复派发 N 次。
   */
  enableIntegrations?: boolean;
}

export interface CreateRuntimeAgentResult {
  /** 运行时 Agent（与旧链路同接口：prompt/resume/compactSession/...） */
  agent: Agent;
  /** 构造新 Agent 实例的工厂（共享同一 runtime 的服务；server 每会话一个实例） */
  makeAgent: () => Agent;
  config: Config;
  llmClient: ReloadableLLMClient;
  sessionStore: SessionStore | null;
  /**
   * 任务状态仓 + 副作用台账（任务可安全恢复）。
   * `enableSessionStore=false` 时为 null —— 届时 loop 不写 checkpoint、工具不入账。
   */
  taskStore: TaskStore | null;
  /**
   * 自省卡仓（RSI P0）。`enableSessionStore=false` 时为 null（无持久化 → 无跨轮继承）。
   */
  reflectionStore: ReflectionStore | null;
  /**
   * 外派任务服务（P1/P2：dispatch_task + `/api/agent-tasks`）。
   * `enableSessionStore=false` 或初始化失败时为 null。
   */
  agentTaskService: AgentTaskService | null;
  /**
   * 小队编排服务（P2：`/api/squads` + `/api/approvals`）。
   * `enableSessionStore=false` 或初始化失败时为 null（路由不挂载）。
   */
  squadService: SquadService | null;
  /** 审批仓（P2 负责人确认；与 squadService 同库） */
  approvalStore: ApprovalStore | null;
  /** 运行历史清理器（P3-3：TTL + 手动清理；`enableSessionStore=false` 时仍可用，只依赖数据根） */
  runRetention: RunRetention;
  /** 运行历史保留策略（P3-3：环境变量解析结果） */
  runHistoryPolicy: RunHistoryPolicy;
  /**
   * 智能体仓（P0：`/api/agents` + 派单 `{agent}` 绑定解析）。
   * 纯文件存储，初始化不依赖会话库。
   */
  agentRegistry: AgentRegistry;
  /**
   * 智能体级 MCP 配置仓（P3-2：`agents/<id>/mcp.json`）。
   */
  agentMcpStore: AgentMcpStore;
  /**
   * Skill 挂载层仓（P1：`agent_skill` + `skill_revision`）。
   * `enableSessionStore=false` 或初始化失败时为 null（上下文装配退化为只注入 instructions）。
   */
  skillMounts: SkillMountStore | null;
  /**
   * 团队技能库服务（P1：四路导入 + 挂载 + 版本）。
   * 与 `/api/skills` 路由共用同一实例的判定口径。
   */
  skillService: SkillService;
  /**
   * 群聊服务（G1：`/api/groups` + 群工具）。
   * `enableSessionStore=false` 或初始化失败时为 null。
   */
  agentGroupService: AgentGroupService | null;
  /**
   * 群编排器（G3：轮次上限 / 静默超时 / 人类拍板 / 关停）。
   * `enableSessionStore=false` 或初始化失败时为 null。
   */
  agentGroupOrchestrator: GroupOrchestrator | null;
  /**
   * 外部平台入站触发（P1：GitHub 轮询 + 飞书 WS）。
   * `enableSessionStore=false` 或初始化失败时为 null（`/api/integrations` 不挂载）。
   */
  integrationService: IntegrationService | null;
  agentDefinitionLoader: ReturnType<typeof createAgentDefinitionLoader>;
  subagentRunner: SubagentRunner;
  hookRegistry: HookRegistry;
  mcpResult: McpRegistrationResult | null;
  /** Cordis 运行时（Phase 3/4：server/WebUI 经 ctx.storage / ctx.graph 取数） */
  runtime: FengRuntime;
  /**
   * WebUI Settings 模型面（S3）：`/api/settings/model` + `/api/settings/providers`。
   *
   * 读生效配置 / 写 `settings.json` / 热切换 client，三件事收在同一服务里，
   * server 路由只做 HTTP 适配。
   */
  modelSettings: ModelSettingsService;
  /** 插件市场目录（A/B：`/api/plugins/market` + 市场安装策展校验） */
  marketCatalog: MarketCatalog;
  /**
   * 运行时权限检查器（`permissions.json` 规则的内存快照）。
   *
   * 撤销/新增永久规则后调用 `reload()` 让运行中的会话立刻按新规则判定
   * （见 `/api/sessions/:id/permissions/rules`）。
   */
  permissionChecker: PermissionChecker;
}

/** 简易内存会话存储（enableSessionStore=false 时兜底，避免插件落到磁盘） */
function createMemorySessionStore(): SessionStoreLike {
  const sessions = new Map<string, Session>();
  return {
    saveSession(s: Session) {
      sessions.set(s.id, s);
    },
    loadSession(id: string) {
      return sessions.get(id);
    },
    listSessions() {
      return [...sessions.values()];
    },
    deleteSession(id: string) {
      sessions.delete(id);
    },
  };
}

/**
 * dsh 兼容层（P2）装配面。
 *
 * **方案 A（#5）**：内部插件不再把模块路径写进 `id` 让 runtime 动态 import。
 * `bun build --compile` 打单文件时，`import(String(entry.id))` 的模块解析发生在
 * 运行时，`../../dsh-compat/src/plugin.ts` 这类相对路径和 `@fengagent/group-plugin`
 * 这类 workspace 包名都不会被打进产物 —— 源码直跑正常，二进制一启动就
 * `Cannot find module`。因此这里静态 import 插件对象，条目用 `plugin` 字段携带，
 * `id` 只作为可读标识（见 cordis/runtime.ts 的约束注释）。
 *
 * 用户插件（`.fengagent/plugins/*`）仍按字符串 id 动态加载，那是运行时磁盘模块。
 *
 * - tools 面（`dshCompatPlugin`）：给 ctx.tools 长出 dsh 接口面，并把 feng 原生
 *   工具的执行翻译成 dsh 的 `tools/pre-execute` / `tools/post-execute`；
 * - 服务面（`dshServicesPlugin`）：`ctx.sessions` / `ctx.agents` / `ctx.agentDefaultModel`
 *   的契约映射（分级与偏差见 docs/DSH-CONTRACT-MAP.md）。
 */
export const DSH_PLUGIN_ENTRIES = {
  /** tools 面：装 dsh 接口面 + 事件桥（config.hooks 由调用方注入） */
  compat: { id: "@fengagent/dsh-compat", plugin: dshCompatPlugin },
  /** 服务面：sessions/agents/agentDefaultModel（必须排在 STORAGE 之后） */
  services: { id: "@fengagent/dsh-services", plugin: dshServicesPlugin },
} as const;

/**
 * 群能力插件条目（P4 合流）：工具进注册表；实例经 `onReady` 供 REST 路由。
 *
 * @param options - 群插件选项（store / runtimes / onReady 等）
 * @returns 带预解析 `plugin` 对象的运行时插件条目
 */
export function createGroupPluginEntry(options: GroupPluginOptions) {
  return { id: "@fengagent/group-plugin", plugin: groupPlugin(options) };
}

/**
 * 经 createRuntime 装配完整 Agent（模型/工具/上下文/存储/图/loop 全部走插件）。
 */
export async function createRuntimeAgent(
  options: CreateRuntimeAgentOptions = {},
): Promise<CreateRuntimeAgentResult> {
  const workdir = options.workdir ?? process.cwd();

  // 1. 加载配置
  const config = await loadConfig(options.cliArgs, { env: options.env });

  // 2. LLM Client（可热替换 — /model、/provider 底座）
  const envForLLM = buildEnvForLLM(config, options.env);
  const { client: baseClient } = createClientFromEnv(envForLLM);
  const llmClient = new ReloadableLLMClient(baseClient);

  // 3. 工具注册表 + 内置工具 + Hook + 权限 + 执行器
  const toolRegistry = createToolRegistry();
  registerBuiltinTools(toolRegistry);
  const hookRegistry = createHookRegistry();
  // 3.1 config → env 桥接：createPermissionChecker 只读 process.env，
  //     不桥接的话 TUI / `fengagent serve` / `acp` 三个入口的 config 授权字段全部失效
  //     （历史上只有 packages/server/src/entry.ts 做过这步）。
  applyToolPermissionEnvFromConfig(config);
  const permissionChecker = createPermissionChecker(workdir);
  const toolExecutor = createToolExecutor(permissionChecker, hookRegistry);

  // 4. MCP 集成（MCP 工具注册进同一 registry，走 ctx.tools）
  let mcpResult: McpRegistrationResult | null = null;
  try {
    mcpResult = await registerMcpTools(toolRegistry, workdir);
    if (mcpResult.connectedServers.length > 0) {
      process.stderr.write(
        `MCP: connected ${mcpResult.connectedServers.length} server(s), ` +
        `registered ${mcpResult.toolCount} tool(s)\n`,
      );
    }
    if (mcpResult.failedServers.length > 0) {
      for (const fail of mcpResult.failedServers) {
        process.stderr.write(`MCP: failed to connect "${fail.name}": ${fail.error}\n`);
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`MCP: initialization error: ${message}\n`);
  }

  // 5. 上下文管理器（走 ctx.context 插件）
  //    数据根必须先定：自省注入（自省卡 + 验证闸写回的 prompt-overlay.md）按它定位。
  //    存储未启用时不建自省库 —— 没有跨轮持久化也就没有「继承」可言。
  const dataDir = resolveDataRoot({
    workdir,
    env: options.env,
    configDataDir: config.dataDir,
  });
  // 智能体仓（P0）：<dataDir>/agents/<id>/{agent.md,config.json}。
  // 首次启动把旧平铺 .fengagent/agents/*.md 幂等迁移成目录形态（原文件保留）。
  const agentRegistry = new AgentRegistry({ dataRoot: dataDir, workdir });
  try {
    const migrated = agentRegistry.migrateLegacy();
    if (migrated.length > 0) {
      process.stderr.write(
        `AgentRegistry: 已迁移 ${migrated.length} 个旧 agent 到目录形态（${migrated.join(", ")}）\n`,
      );
    }
  } catch (err) {
    process.stderr.write(
      `Warn: 旧 agent 迁移失败（不影响启动）：${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
  // P3-2：agent 级 MCP 配置仓（<dataDir>/agents/<id>/mcp.json，目录即真相）
  const agentMcpStore = new AgentMcpStore({ agentsDir: agentRegistry.directory });
  // A：插件市场目录（服务端抓取 + 缓存 + 分页 + 兼容分类）。抓取失败不阻断
  // 宿主启动：市场页拿到 stale/空列表比拿不到页面好。
  // D：已装插件的档位以本地 package.json 为准（离线也准），registry 只给未装
  // 条目做 hint —— 市场列表不再为了 24 个徽标逐个回源探测。
  const marketCatalog = new MarketCatalog({
    dataRoot: dataDir,
    installedManifests: () => readInstalledPluginManifests(dataDir),
  });
  // D：启动装载失败集合 —— 与 /api/plugins 共享同一份状态（列表条目展示 error）
  const pluginBootState = new PluginBootState();
  // A8 降级：库打不开（磁盘/权限/被占用）不应阻止 Agent 创建 ——
  // 注入通道退化为「无卡继续」，与读路径的降级同口径。
  let reflectionStore: ReflectionStore | null = null;
  if (options.enableSessionStore ?? true) {
    try {
      reflectionStore = new ReflectionStore(
        `${dataDir}/reflect/reflections.db`,
        // `FENG_REFLECT_TTL_MS` 真正接线：存活期由环境变量决定，改它即生效
        resolveReflectStoreOptions(options.env),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `Warn: 自省卡仓不可用（${dataDir}/reflect/reflections.db）：${message}\n`,
      );
      reflectionStore = null;
    }
  }
  const contextManager = createContextManager({
    config: {
      contextWindow: config.contextWindow,
      compactThreshold: config.compactThreshold,
      compactKeepTokens: config.compactKeepTokens,
      disableCompact: config.disableCompact,
      smallModel: config.smallModel,
    },
    summaryGenerator: llmClient,
    systemContextOptions: {
      workdir,
      loadMemory: true,
      loadAgentsMd: false,
      reflectDataRoot: dataDir,
      // 每轮重载都重新取（评测写入卡片 → 下一轮注入）；store 异常时降级为无卡
      reflections: () => {
        if (!reflectionStore) return [];
        try {
          reflectionStore.expireDue();
          return reflectionStore.selectForInjection({ at: Date.now() });
        } catch {
          return [];
        }
      },
    },
    // 注入记账（RSI P0 运行态接线）：系统提示装配完成后按**实际注入的卡 id** 记账 ——
    // 卡片进 injected、事件流出 reflect/injected、injectedCount 不再恒为 0。
    onReflectionInjected: ({ sessionId, cardIds }) => {
      if (!reflectionStore || cardIds.length === 0) return;
      try {
        reflectionStore.recordInjection(cardIds, sessionId);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`Warn: 注入记账失败（${sessionId}）：${message}\n`);
      }
    },
  });

  // 6. 会话存储 + 图存储（走 ctx.storage / ctx.graph 插件）
  //    数据根隔离：resolveDataRoot（FENG_DATA_DIR > 配置 dataDir > workdir/.fengagent-cordis）
  let sessionStore: SessionStore | null = null;
  let taskStore: TaskStore | null = null;
  const enableStore = options.enableSessionStore ?? true;
  if (enableStore) {
    // 首次运行单向幂等导入 main 遗留数据（只读 main、import.marker 去重、自环防护）
    importMainData({ workdir, env: options.env, configDataDir: config.dataDir });
    try {
      mkdirSync(dataDir, { recursive: true });
    } catch {
      // 目录可能已存在或无法创建 — 忽略
    }
    sessionStore = new SessionStore(`${dataDir}/sessions.db`);
    // 任务状态仓 + 副作用台账（同一数据根；表名不重叠，老库开箱可用）
    taskStore = new TaskStore(`${dataDir}/tasks.db`);
  }

  // 6.4 技能挂载层 + 内容层服务（P1）：`agent_skill` / `skill_revision` 与 SessionStore
  //     同库（sessions.db，独立连接 + WAL，不跨库事务）。挂载仓打不开不阻断启动：
  //     降级为「只注入 instructions，不注入技能」，并留一行 stderr 方便排查。
  let skillMounts: SkillMountStore | null = null;
  if (enableStore) {
    try {
      skillMounts = new SkillMountStore(`${dataDir}/sessions.db`);
    } catch (err) {
      process.stderr.write(
        `Warn: 技能挂载仓不可用（${dataDir}/sessions.db）：${err instanceof Error ? err.message : String(err)}\n`,
      );
      skillMounts = null;
    }
  }
  const skillService = new SkillService({
    workdir,
    ...(options.env ? { env: options.env } : {}),
    ...(skillMounts ? { mounts: skillMounts } : {}),
  });

  /**
   * 智能体上下文装配（P1，spec §5.3.4）：instructions + 已挂载且 enabled 的技能。
   *
   * P2 起拆成两段：`buildAgentContextFor` 供小队 briefing 取「基础 prompt」，
   * `composeAgentPrompt` 仍是「基础 prompt + 本次任务」的派单入口。
   * 任何一环失败都回落到任务正文 —— 技能是增强，不能成为派单失败的新原因。
   */
  const buildAgentContextFor = (agentId: string): AgentContext | null => {
    try {
      const agent = agentRegistry.get(agentId);
      if (!agent) return null;
      const mounts = skillMounts?.listForAgent(agentId) ?? [];
      return buildAgentContext({
        agent,
        mounts,
        resolveSkill: (name) => {
          try {
            const detail = skillService.detail(name);
            return {
              name: detail.name,
              description: detail.description,
              trigger: detail.trigger,
              prompt: detail.prompt,
              source: detail.source,
            };
          } catch {
            return null;
          }
        },
      });
    } catch (err) {
      process.stderr.write(
        `Warn: 智能体 ${agentId} 上下文装配失败：${err instanceof Error ? err.message : String(err)}\n`,
      );
      return null;
    }
  };

  /** 基础 prompt（instructions + 技能，不含「本次任务」）：小队 briefing 用 */
  const composeAgentBase = (agentId: string): string => buildAgentContextFor(agentId)?.prompt ?? "";

  const composeAgentPrompt = (agentId: string, content: string): string => {
    const context = buildAgentContextFor(agentId);
    return context === null ? content : renderDispatchPrompt(context, content);
  };

  // 6.5 外派任务服务（P1/P2）：注册表 + ACP 客户端 + 7 态任务仓，幂等台账复用 AGE-29 的
  //     operation_ledger（同一 attempt 只执行一次；未决的派发不静默重放）。
  //     群服务在下一步才创建，这里用惰性下沉口（G2 结果回群）先接上。
  let agentGroupService: AgentGroupService | null = null;
  let agentGroupOrchestrator: GroupOrchestrator | null = null;
  let agentTaskService: AgentTaskService | null = null;
  // P2：小队服务在派单服务之后装配（它依赖 agentTaskService），但权限策略闭包要先声明
  let squadService: SquadService | null = null;
  // P3-1：任务池过滤要用小队成员表（在派单服务之后才建库），先留个引用给闭包
  let squadStoreForPool: SquadStore | null = null;
  let approvalStore: ApprovalStore | null = null;
  const humanOwner = options.env?.FENG_OWNER ?? "owner";
  if (enableStore) {
    try {
      agentTaskService = new AgentTaskService({
        dataRoot: dataDir,
        // P0：`{agent}` 派单按绑定关系解析 runtime，并在 spawn 前二次校验改绑
        agentRegistry,
        composePrompt: composeAgentPrompt,
        // P3-2：`{agent}` 派单时按该 agent 的 MCP 配置做协议注入（acp / claude）。
        // 读配置失败由服务降级为警告，不影响派单。
        mcpServersFor: (agentId) => agentMcpStore.enabledConfigs(agentId),
        // P2 负责人确认：成员的工具审批先查授权（once / session / permanent），
        // 查不到就落一条待裁决请求（目标 = 队长）并返回 deny —— 绝不静默挂起，
        // 也不因为「没人审批」把整轮任务判死（拒绝只作用于那一次工具调用）。
        permissionPolicy: ({ taskId, request }) => {
          const squad = squadService;
          if (!squad) return "deny";
          const agentId = agentTaskService?.store.get(taskId)?.agentId;
          if (agentId === undefined) return "deny";
          try {
            const decision = squad.checkToolPermission({
              agentId,
              toolName: request.title ?? "tool",
              ...(request.rawInput === undefined
                ? {}
                : { toolInput: JSON.stringify(request.rawInput).slice(0, 400) }),
              agentTaskId: taskId,
            });
            return decision.allowed ? "allow" : "deny";
          } catch (err) {
            process.stderr.write(
              `Warn: 审批闸门判定失败（按拒绝处理）：${err instanceof Error ? err.message : String(err)}\n`,
            );
            return "deny";
          }
        },
        ...(taskStore ? { ledger: taskStore.ledger } : {}),
        // P3-1 任务池：只做「小队成员 + roster skill 标签」两道过滤，不做能力评分。
        // 小队仓在本服务之后才建，所以用闭包惰性取（未装配时按「不限制」降级）。
        pool: {
          scope: {
            hasSquad: (squadId) => squadStoreForPool?.getSquad(squadId) !== undefined,
            hasAgentMember: (squadId, agentId) =>
              squadStoreForPool?.hasAgentMember(squadId, agentId) ?? false,
            skillsFor: (agentId) =>
              (skillMounts?.listForAgent(agentId) ?? [])
                .filter((mount) => mount.enabled)
                .map((mount) => mount.skillName),
            // P3-3：认领成功 → 写 squad_task/squad_run 进小队运行树；租约退回 → 节点收口
            onClaimed: (task) => squadService?.recordPoolClaim(task),
            onRequeued: (taskId, reason) => squadService?.closePoolTask(taskId, reason),
          },
        },
        // 群服务稍后才建：用惰性下沉口，任务终态时把结果以 task_card 写回群（G2）
        groupSink: {
          postRuntimeMessage: (groupId, input) =>
            agentGroupService?.postRuntimeMessage(groupId, input),
        },
        // 不传 defaultCwd：服务默认用「仓库外中立目录」（~/.fengagent/dispatch-workspace/…），
        // 否则目标 agent 会在 cwd 里读到本仓库的 AGENTS.md/CLAUDE.md 并自报成别的身份。
      });
      // dispatch_task 工具：LLM 在会话里就能把任务派给别的 runtime，结果回流到本会话
      // （G2：带 groupId 时结果还会以 task_card 自动写回群）
      toolRegistry.register(
        createDispatchTaskTool(
          async (input, ctx) => {
            // P2 小队队长派活：briefing 里给了 squad + leader_task → 建子任务即返回（非阻塞），
            // 成员终态会回头唤醒队长；这是「派完就停」语义的关键，不能 await 成员跑完。
            if (input.squadId !== undefined && input.leaderTaskId !== undefined) {
              const squad = squadService;
              if (!squad) throw new Error("小队能力未装配（squadService 为空）");
              const sent = await squad.dispatchToMember({
                squadId: input.squadId,
                leaderTaskId: input.leaderTaskId,
                memberId: input.runtime,
                content: input.content,
              });
              return { id: sent.taskId, runtime: input.runtime, status: "assigned" };
            }
            // P0：工具入参名仍是 agent，但语义升级为「智能体 id 优先，运行时名兼容」——
            // 命中智能体仓就按绑定关系解析 runtime，否则按旧的 runtime 直派（零回归）。
            const target =
              agentRegistry.get(input.runtime) === null
                ? { runtime: input.runtime }
                : { agent: input.runtime };
            const task = await agentTaskService!.dispatchAndWait({
              ...target,
              content: input.content,
              fromSession: ctx.sessionId,
              ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
              ...(input.groupId === undefined ? {} : { groupId: input.groupId }),
            });
            return {
              id: task.id,
              runtime: task.runtime,
              status: task.status,
              ...(task.result === undefined ? {} : { result: task.result }),
              ...(task.error === undefined ? {} : { error: task.error }),
            };
          },
          {
            runtimes: () => [
              ...agentRegistry.list().map((item) => item.id),
              ...(agentTaskService?.registry
                .entries()
                .filter((entry) => entry.enabled)
                .map((entry) => entry.name) ?? []),
            ],
          },
        ),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Warn: 外派任务服务不可用（${dataDir}）：${message}\n`);
      agentTaskService = null;
    }
  }

  // 6.5b 小队与负责人确认（P2）：小队/成员/任务/运行树 + 审批仓，与 sessions.db 同库。
  //      打不开只降级（`/api/squads` 不挂载），不影响既有派单与会话。
  if (enableStore && agentTaskService !== null) {
    const tasks = agentTaskService;
    try {
      const squadStore = new SquadStore(`${dataDir}/sessions.db`);
      squadStoreForPool = squadStore;
      approvalStore = new ApprovalStore(`${dataDir}/sessions.db`);
      // P2 第二阶段：auto 模式 = SquadCoordinator（优先级/失败冷却）+ 落盘 + 真派发。
      // 它自己按 squad_task / squad_member_state 重建，不需要额外初始化。
      const autoCoordinator = new SquadAutoCoordinator({
        store: squadStore,
        tasks,
        composeMemberPrompt: composeAgentPrompt,
      });
      const svc = new SquadService({
        store: squadStore,
        approvals: approvalStore,
        agentRegistry,
        tasks,
        auto: autoCoordinator,
        // briefing roster：成员启用中的技能名（P1 agent_skill）
        skillsFor: (agentId) =>
          (skillMounts?.listForAgent(agentId) ?? [])
            .filter((mount) => mount.enabled)
            .map((mount) => mount.skillName),
        basePromptFor: composeAgentBase,
        humanOwner,
      });
      squadService = svc;
      // 重启对账：上一进程留下的非终态 auto 任务，执行侧已终态的在这里结算
      for (const squad of squadStore.listSquads()) {
        if (squad.mode !== "auto") continue;
        void autoCoordinator.reconcile(squad.id).catch((err: unknown) => {
          process.stderr.write(
            `Warn: 小队 ${squad.id} auto 对账失败：${err instanceof Error ? err.message : String(err)}\n`,
          );
        });
      }

      // 队长的「日常确认」三件套：列出待裁决 / 裁决 / 上抛人类发起人。
      // 审计由 SquadService → ApprovalStore 落库（谁、批哪次、once/session/permanent）。
      const actorOf = (approvalId: string): { type: "agent"; id: string } => {
        const detail = svc.approvalDetail(approvalId);
        return { type: "agent", id: detail.request.targetId ?? "leader" };
      };
      toolRegistry.register(
        createListApprovalsTool({
          list: (status) =>
            svc
              .listApprovals(status === undefined ? {} : { status: status as ApprovalRequestStatus })
              .map((approval) => ({
                id: approval.id,
                agentId: approval.agentId,
                toolName: approval.toolName,
                reason: approval.reason,
                status: approval.status,
              })),
        }),
      );
      toolRegistry.register(
        createResolveApprovalTool({
          resolve: (input) => {
            const resolved = svc.resolveApproval(input.approvalId, {
              decision: input.decision,
              ...(input.scope === undefined ? {} : { scope: input.scope }),
              actor: actorOf(input.approvalId),
              ...(input.note === undefined ? {} : { note: input.note }),
            });
            return { id: resolved.id, status: resolved.status };
          },
        }),
      );
      toolRegistry.register(
        createEscalateApprovalTool({
          escalate: (input) => {
            const escalated = svc.escalateApproval(input.approvalId, {
              actor: actorOf(input.approvalId),
              ...(input.reason === undefined ? {} : { note: input.reason }),
            });
            return { id: escalated.id, status: escalated.status };
          },
        }),
      );
    } catch (err) {
      process.stderr.write(
        `Warn: 小队服务不可用（${dataDir}/sessions.db）：${err instanceof Error ? err.message : String(err)}\n`,
      );
      squadService = null;
      approvalStore = null;
    }
  }

  // 6.5c 外部平台入站触发（P1）：GitHub 出站轮询 + 飞书 WS 长连接。
  //     装配与 agentTaskService / squadService 同模式；连接器失败只降级该集成的
  //     status=error，不阻断宿主启动（`/api/integrations` 仍可配置/排查）。
  //     非白名单发送者走 approvalStore（与小队审批同一张表、同一套裁决入口）。
  let integrationService: IntegrationService | null = null;
  if (enableStore && (options.enableIntegrations ?? false)) {
    const ttlRaw = options.env?.FENG_INTEGRATIONS_EVENT_TTL_DAYS;
    const eventTtlDays =
      ttlRaw !== undefined && ttlRaw.trim() !== "" && Number.isFinite(Number(ttlRaw))
        ? Number(ttlRaw)
        : undefined;
    try {
      integrationService = new IntegrationService({
        dataRoot: dataDir,
        ...(agentTaskService === null ? {} : { tasks: agentTaskService }),
        ...(approvalStore === null ? {} : { approvals: approvalStore }),
        agents: agentRegistry,
        ...(eventTtlDays === undefined ? {} : { eventTtlDays }),
        humanOwner,
      });
      // FENG_INTEGRATIONS_AUTOSTART=0：只装服务不建连（测试/离线排障）
      if ((options.env?.FENG_INTEGRATIONS_AUTOSTART ?? "1") !== "0") {
        await integrationService.start();
      }
    } catch (err) {
      process.stderr.write(
        `Warn: 入站触发服务不可用（${dataDir}）：${err instanceof Error ? err.message : String(err)}\n`,
      );
      integrationService = null;
    }
  }

  // dispatch_tasks 工具（P3-3a）：小队队长把可拆分任务一次并行派给多个成员
  //   （建批次 + join=all 汇合；成员终态后队长被唤醒收汇总）。 squadService 未装配时不注册。
  if (squadService) {
    const squadSvc = squadService;
    toolRegistry.register(
      createDispatchTasksTool(async (input) => {
        return squadSvc.dispatchBatch(input);
      }),
    );
  }

  // 6.6 群聊（G1-G3）：群域已抽为 @fengagent/group-plugin 插件（P4 合流）——
  //     service/orchestrator/群工具的装配在插件内完成，此处只准备配置并在
  //     section 8 的插件列表装载；实例经 onReady 回填（REST 路由用）。

  const storageBackend: SessionStoreLike = sessionStore ?? createMemorySessionStore();
  // Phase 2 生产双写：事件日志为事实源，旧存储（SQLite/内存）降级为读模型 —
  // 同一会话事实双写（saveSession/saveMessage/saveMessages 走 DualWriteSessionStore），
  // 事件日志 append-only、hash 链校验，对账门槛（reconcile）随时可验。
  const eventStore = new EventStore({ dir: join(dataDir, "events") });
  const dualWrite = new DualWriteSessionStore({
    legacy: storageBackend,
    events: eventStore,
    model: config.model,
  });
  // Phase 2 graph 事件溯源：图由事件投影派生（#4 head / #6 active·rolledBack 重算），
  // graph.jsonl 为派生视图（flush 由投影整写），不再作为事实源被增量修改。
  const graphStore = new EventGraphStore({
    events: eventStore,
    persistPath: join(dataDir, "graph.jsonl"),
  });

  // 7. Agent 定义加载器 + 子 Agent 派遣器
  const agentDefinitionLoader = createAgentDefinitionLoader({
    workdir,
    config: {
      model: config.model,
      smallModel: config.smallModel,
      maxTurns: config.maxTurns,
    },
  });
  await agentDefinitionLoader.load();

  const subagentRunner = createSubagentRunner({
    llmClient,
    toolRegistry,
    toolExecutor,
    contextManager,
    config,
    workdir,
    agentDefinitionLoader,
    // 子任务的 task_id 要真正可恢复，子会话必须落盘（会话仓 + 任务仓）
    ...(sessionStore ? { sessionStore } : {}),
    ...(taskStore ? { taskStore } : {}),
  });

  // 8. createRuntime 插件化装配（依赖注入顺序无关，fiber 自动等待）
  const runtime = createRuntime({
    workdir,
    plugins: [
      {
        id: BUILTIN_PLUGINS.MODEL,
        config: {
          provider: config.provider,
          model: config.model,
          client: llmClient,
          onSwitch: () => {
            // /model、/provider 经 ctx.model.switchProvider → 此回调重建 client
            const st = reloadState;
            if (!st) {
              throw new Error("reloadState not ready");
            }
            const env = buildEnvForLLM(st.config, st.env);
            const { client } = createClientFromEnv(env);
            return client;
          },
        },
      },
      { id: BUILTIN_PLUGINS.TOOLS, config: { registry: toolRegistry } },
      // P2 dsh 兼容层（tools 面）：装 dsh 接口面 + 事件桥。hooks 传的是真实
      // HookRegistry，因此 feng 原生工具的每次执行都会发出 dsh 的
      // tools/pre-execute · tools/post-execute —— 审计类 dsh 插件（writing-guard
      // 等）才看得见执行，而不是「装上但钩子静默不触发」。
      { ...DSH_PLUGIN_ENTRIES.compat, config: { hooks: hookRegistry } },
      // 群能力插件（P4 合流）：工具进注册表；实例经 onReady 供 REST 路由
      ...(enableStore
        ? [
            createGroupPluginEntry({
              store: new AgentGroupStore(join(dataDir, "groups.db")),
              // 列表接口的成员选择器复用 runtime 卡片（与 Agents 页同一份数据）
              runtimes: () => agentTaskService?.listRuntimes() ?? [],
              selfName: process.env.FENG_GROUP_SELF_NAME?.trim() || "fengagent",
              cancelGroupTasks: (groupId: string) => {
                if (!agentTaskService) return [];
                const running = agentTaskService.listTasks({
                  groupId,
                  status: ["created", "dispatched", "running"],
                  limit: 200,
                }).tasks;
                const cancelled: string[] = [];
                for (const task of running) {
                  try {
                    agentTaskService.cancel(task.id);
                    cancelled.push(task.id);
                  } catch {
                    // 已终态/竞态：跳过
                  }
                }
                return cancelled;
              },
              onReady: ({ service, orchestrator }: { service: AgentGroupService; orchestrator: GroupOrchestrator }) => {
                agentGroupService = service;
                agentGroupOrchestrator = orchestrator;
              },
            }),
          ]
        : []),
      {
        id: BUILTIN_PLUGINS.STRATEGY,
        config: {
          contextWindow: config.contextWindow,
          compactThreshold: config.compactThreshold,
        },
      },
      { id: BUILTIN_PLUGINS.CONTEXT, config: { manager: contextManager } },
      {
        id: BUILTIN_PLUGINS.STORAGE,
        config: { sessionStore: dualWrite, graph: graphStore },
      },
      // P2 dsh 服务面：ctx.sessions / ctx.agents / ctx.agentDefaultModel，
      // 事实源是 feng.storage，故必须排在 STORAGE 之后（缺 storage 会显式报错）。
      { id: DSH_PLUGIN_ENTRIES.services.id, plugin: DSH_PLUGIN_ENTRIES.services.plugin },
      { id: BUILTIN_PLUGINS.GRAPH, config: { store: graphStore } },
      // Phase 2：事件服务（写路径/重放/自愈 + 运行时注册表），与双写/图共享同一 EventStore
      { id: BUILTIN_PLUGINS.EVENTS, config: { store: eventStore } },
      // Phase 3：重建服务（「以事件为准重建」）— sessionStore 传裸读模型（SQLite），
      // 不传双写包装：重建路径脱双写依赖，SQLite 完全降级为读模型
      {
        id: BUILTIN_PLUGINS.REBUILD,
        config: { store: eventStore, sessionStore: storageBackend },
      },
      // S1：WebUI 插件注册表（`/api/webui/manifest` + assets）——
      // 扫描 `<dataRoot>/plugins/*` 的 `fengagent.webui` 声明；
      // 状态文件 `plugins.json` 决定停用插件是否参与 manifest
      {
        id: BUILTIN_PLUGINS.WEBUI,
        config: { dataRoot: dataDir },
      },
      // S2：插件管理面（`/api/plugins`）—— 与 webui 共用同一份插件目录与状态文件
      {
        id: BUILTIN_PLUGINS.PLUGINS,
        config: {
          dataRoot: dataDir,
          // D：启动装载失败并进 /api/plugins 的条目 error
          bootErrors: () => pluginBootState.errors(),
        },
      },
      {
        id: BUILTIN_PLUGINS.LOOP,
        config: {
          config: {
            maxTurns: config.maxTurns,
            maxTokens: config.maxTokens,
            temperature: config.temperature,
          },
          workdir,
          spawnSubagent: subagentRunner,
          agentDepth: 0,
          // 工具执行走真实 executor（入参校验 / 权限审批 / hooks 生效），
          // 与 main 分支 plain-Agent 路径一致；human-in-the-loop 改参依赖此路径
          toolExecutor,
          // 任务可安全恢复：步级 checkpoint + 副作用台账（未开存储时为 undefined）
          taskStore: taskStore ?? undefined,
        },
      },
    ],
  });

  await runtime.start();

  // D：启动期装载 `<dataRoot>/plugins` 的 host 侧插件。
  // 必须在 runtime.start() 之后：ctx.tools / ctx.storage 等内置服务已在线，
  // 插件的 inject 预检与工具增量门才有意义。单个插件失败只进 /api/plugins，
  // 不阻断宿主启动（`FENG_PLUGIN_BOOT=0` 一键关闸）。
  const pluginBoot = await loadBootPlugins({
    dataRoot: dataDir,
    ctx: runtime.ctx as unknown as PluginBootContext,
    state: pluginBootState,
    loadPlugin: (ctx, entry, bootOptions) =>
      loadDshPlugin(ctx as unknown as DshLoadContext, entry, {}, { timeoutMs: bootOptions.timeoutMs }),
    ...(options.env ? { env: options.env } : {}),
    onFailure: (failure) => {
      process.stderr.write(
        `Warn: 插件 ${failure.id} 启动装载失败（${failure.protocol}）：${failure.error}\n`,
      );
    },
  });
  if (!pluginBoot.enabled) {
    process.stderr.write("Warn: 插件启动装载已关闭（FENG_PLUGIN_BOOT=0）\n");
  } else if (pluginBoot.loaded.length > 0) {
    process.stderr.write(`插件启动装载：${pluginBoot.loaded.join(", ")}\n`);
  }

  // 记录 reload 状态（供 reloadProvider / onSwitch 使用）
  reloadState = { client: llmClient, config, env: options.env, runtime };

  // S3：WebUI 设置面（模型 / Provider）—— 写 settings.json 后按「与重启一致」的
  // 生效值热切换 client（provider / model / 凭据改动即时生效，无需重启宿主）
  const settingsPath = resolveSettingsPath(options.env);
  const modelSettings = createModelSettingsService({
    getConfig: () => reloadState?.config ?? config,
    settingsPath,
    ...(options.env ? { env: options.env } : {}),
    reload: () =>
      loadConfig(options.cliArgs, {
        settingsPath,
        ...(options.env ? { env: options.env } : {}),
      }),
    apply: (patch) => {
      reloadProvider(patch);
    },
  });

  function makeAgent(): Agent {
    return new RuntimeAgent(runtime, config, {
      llmClient,
      toolRegistry,
      toolExecutor,
      contextManager,
      workdir,
      sessionStore: sessionStore ?? undefined,
      subagentRunner,
    });
  }

  const agent = makeAgent();

  // 6.9 P3-3 运行历史保留：默认保留 N 天（FENG_RUN_HISTORY_TTL_DAYS，默认 30），
  //     启动时清一次 + 每 6 小时巡检一次（unref，不拖住进程退出）。
  //     `FENG_RUN_HISTORY_AUTO_CLEAN=off` 只关自动巡检，手动 API 仍可用。
  const runHistoryPolicy = resolveRunHistoryPolicy(options.env);
  const runRetention = new RunRetention({ dataRoot: dataDir });
  createRunHistorySweeper(runRetention, runHistoryPolicy);

  return {
    agent,
    makeAgent,
    config,
    llmClient,
    sessionStore,
    taskStore,
    reflectionStore,
    agentTaskService,
    squadService,
    approvalStore,
    integrationService,
    runRetention,
    runHistoryPolicy,
    agentRegistry,
    agentMcpStore,
    skillMounts,
    skillService,
    agentGroupService,
    agentGroupOrchestrator,
    agentDefinitionLoader,
    subagentRunner,
    hookRegistry,
    mcpResult,
    runtime,
    modelSettings,
    marketCatalog,
    permissionChecker,
  };
}

/* ------------------------------ 运行时 Agent（CLI/Server 共用） ------------------------------ */

interface RuntimeAgentServices {
  llmClient: LLMClient;
  toolRegistry: ToolRegistry;
  toolExecutor: ReturnType<typeof createToolExecutor>;
  contextManager: ContextManager;
  workdir: string;
  sessionStore?: SessionStore;
  subagentRunner?: SubagentRunner;
}

/**
 * 运行时 Agent — 继承既有 Agent 的全部接口（结构性兼容），
 * 但 prompt 走 ctx.loop（对话即节点，可溯源），持久化走 ctx.storage。
 */
export class RuntimeAgent extends AgentClass {
  private readonly runtime: FengRuntime;
  private readonly cfg: Config;

  constructor(runtime: FengRuntime, config: Config, services: RuntimeAgentServices) {
    super({
      llmClient: services.llmClient,
      toolRegistry: services.toolRegistry,
      toolExecutor: services.toolExecutor,
      contextManager: services.contextManager,
      config,
      workdir: services.workdir,
      sessionStore: services.sessionStore,
      spawnSubagent: services.subagentRunner,
      agentDepth: 0,
    });
    this.runtime = runtime;
    this.cfg = config;
  }

  /** 访问 Cordis 根上下文（ctx.model / ctx.tools / ctx.storage / ctx.graph / ctx.loop） */
  getRuntime(): FengRuntime {
    return this.runtime;
  }

  /** 加载会话 — 经 ctx.storage（存储插件） */
  override loadSession(sessionId: string): Session | null {
    const loaded = this.runtime.ctx.storage.loadSession(sessionId);
    return loaded ?? null;
  }

  /** 列出会话 — 经 ctx.storage（存储插件） */
  override listSessions() {
    return this.runtime.ctx.storage.listSessions();
  }

  /** 重命名会话 — 经 ctx.storage 双写（事件日志追加 session/title，旧存储同步） */
  override renameSession(sessionId: string, title: string): boolean {
    const trimmed = title.trim();
    if (!trimmed) return false;
    const loaded = this.runtime.ctx.storage.loadSession(sessionId);
    if (!loaded) return false;
    loaded.title = trimmed;
    loaded.updatedAt = Date.now();
    this.runtime.ctx.storage.saveSession(loaded);
    return true;
  }

  /** 发送用户消息并运行 Agent Loop（经 ctx.loop，对话沉淀为图节点） */
  override async *prompt(
    text: string,
    session?: Session,
    options?: { requestPermission?: ToolContext["requestPermission"] },
  ): AsyncGenerator<AgentEvent> {
    const ctx = this.runtime.ctx;
    const sess = session ?? createSession(this.cfg.model);
    sess.status = "running";

    const userMsg = createUserMessage(text);
    sess.messages.push(userMsg);
    sess.updatedAt = Date.now();

    writeSessionLog({
      timestamp: new Date().toISOString(),
      sessionId: sess.id,
      messageId: userMsg.id,
      role: "user",
      content: userMsg.content,
      model: sess.model,
      hasToolCalls: false,
    });

    // 持久化走 ctx.storage（存储插件）
    ctx.storage.saveSession(sess);
    ctx.storage.saveMessage?.(sess.id, userMsg);

    yield { type: "session-start", session: sess };

    // Agent Loop 本身是插件：经 ctx.loop.run（内部薄适配既有 AgentLoop + 对话即节点）
    // 收尾（复位 idle + 持久化）放进 finally：无论正常跑完还是被中断（生成器被
    // .return()，如用户 interrupt 后消费方 break），都复位会话状态并持久化 ——
    // 避免中断后 status 停留在 "running"（侧栏运行点常驻、重进会话误触发订阅
    // 而服务端已无运行任务 → 永不结束）（AGE-29 R2）。
    try {
      for await (const event of ctx.loop.run(sess, options)) {
        if (event.type === "message-end") {
          const assistantMsg = sess.messages.find((m) => m.id === event.messageId);
          if (assistantMsg) {
            const toolCalls = assistantMsg.content
              .filter((b) => b.type === "tool-use")
              .map((b): { name: string; input: unknown } => {
                if (b.type === "tool-use") return { name: b.name, input: b.input };
                return { name: "", input: null };
              });
            writeSessionLog({
              timestamp: new Date().toISOString(),
              sessionId: sess.id,
              messageId: assistantMsg.id,
              role: "assistant",
              content: assistantMsg.content.map((b) => {
                if (b.type === "text") return { type: "text", text: b.text.slice(0, 500) };
                if (b.type === "tool-use") return { type: "tool-use", name: b.name };
                if (b.type === "tool-result") return { type: "tool-result", toolUseId: b.toolUseId };
                return { type: b.type };
              }),
              model: sess.model,
              hasToolCalls: toolCalls.length > 0,
              toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
              tokenCount: sess.tokenCount,
            });
          }
        }
        // 每个 loop 轮次结束即增量持久化消息（而非只等在 prompt() 收尾）
        // —— 会话被中断（SSE 断开 / 服务被杀 / 死循环被终止）时，SQLite/事件日志
        // 仍保留已完成的轮次，观测/评测回放不会只剩一条用户消息（AGE-29 回放失败根因）
        if (event.type === "turn-end") {
          ctx.storage.saveMessages?.(sess.id, sess.messages);
        }
        yield event as unknown as AgentEvent;
      }
    } finally {
      // 会话收尾：置 idle + 持久化（经 ctx.storage）——正常完成与中断共用
      sess.status = "idle";
      sess.updatedAt = Date.now();
      ctx.storage.saveSession(sess);
      ctx.storage.saveMessages?.(sess.id, sess.messages);
    }

    yield { type: "session-end" };
  }

  /* ------------------------------ 图 / 回退（Phase 4 底座） ------------------------------ */

  /** 会话图数据（节点 + 活跃路径 + 溯源链），供 /graph 与 WebUI 可视化 */
  getGraphData(sessionId: string): {
    nodes: ConversationNode[];
    activePath: ConversationNode[];
    activeHead: ConversationNode | undefined;
    chain: ConversationNode[];
  } {
    const ctx = this.runtime.ctx;
    const nodes = ctx.graph.listNodes(sessionId);
    const activePath = ctx.graph.getActivePath(sessionId);
    const activeHead = ctx.graph.getActiveHead(sessionId);
    const chain = activeHead ? ctx.graph.getChain(activeHead.id) : [];
    return { nodes, activePath, activeHead, chain };
  }

  /** /graph 文本摘要（CLI 展示用） */
  formatGraph(sessionId: string): string {
    const { nodes, activePath, activeHead } = this.getGraphData(sessionId);
    if (nodes.length === 0) {
      return "当前会话还没有图节点（发一条消息后生成）。";
    }
    const typeIcon: Record<string, string> = {
      user: "🧑",
      assistant: "🤖",
      tool: "🔧",
      "branch-point": "🔀",
    };
    const lines: string[] = [
      `对话图节点 (${nodes.length}) — 活跃路径 ${activePath.length} 个节点:`,
    ];
    const activeIds = new Set(activePath.map((n) => n.id));
    for (const node of nodes) {
      const icon = typeIcon[node.type] ?? "•";
      const activeMark = activeIds.has(node.id)
        ? node.id === activeHead?.id
          ? " ← head"
          : " (active)"
        : " (rolled-back)";
      const quality =
        node.meta.quality && node.meta.quality !== "unrated"
          ? ` quality=${node.meta.quality}`
          : "";
      lines.push(
        `  ${icon} ${node.id.slice(0, 12)}  type=${node.type}  msg=${node.messageId.slice(0, 8)}${quality}${activeMark}`,
      );
    }
    if (activeHead) {
      const chain = this.getGraphData(sessionId).chain;
      lines.push("");
      lines.push(
        `溯源链 (${chain.length}): ${chain.map((n) => n.id.slice(0, 8)).join(" → ")}`,
      );
    }
    lines.push("");
    lines.push(
      "提示: /rollback <节点id> 回退到该节点所属轮次的提问处并重答（旧分支保留可溯源）。",
    );
    return lines.join("\n");
  }

  /**
   * 回退到目标节点（/rollback 底座，同步完成）。
   *
   * 语义（AGE-29 修复：按「轮」回退，而非按消息/步骤）：
   * 事件溯源图里一轮对话会沉淀多个节点——提问 user 节点、工具步骤的 assistant
   * 节点、工具结果的 user 节点、最终回答的 assistant 节点等。点任一节点回退时，
   * 一律解析到「该节点所属那一轮的真实提问处」：
   * - 点真实提问（user 且消息含文本）→ 回退到它本身，其后整段作废重答；
   * - 点回答/工具步骤/工具结果/分支点 → 沿父链上溯到最近的真实提问节点
   *   （跳过工具结果 user 节点与中间 assistant 节点），回退到该提问。
   * 旧分支作废但保留（不可变历史）；会话消息截断到回退点。
   *
   * @returns 回退结果；失败时 ok=false
   */
  rollback(
    session: Session,
    nodeId?: string,
    reason = "用户回退",
    options: RollbackRequestOptions = {},
  ): {
    ok: boolean;
    message: string;
    target?: ConversationNode;
    rollbackToNode?: ConversationNode;
    truncatedToMessageId?: string;
    /** 实际生效的粒度（增量：step 时才与请求一致，否则回落 turn） */
    granularity: RollbackGranularity;
    /** 续跑语义：replay=重放该步（工具会重跑）；resume=从该步之后续跑（工具不重跑） */
    mode: "replay" | "resume";
  } {
    const ctx = this.runtime.ctx;
    const granularity: RollbackGranularity = options.granularity ?? "turn";
    let target: ConversationNode | undefined;
    if (nodeId) {
      target = ctx.graph.getNode(nodeId);
      if (!target || target.conversationId !== session.id) {
        return {
          ok: false,
          message: `节点 ${nodeId} 不存在或不属于当前会话。`,
          granularity,
          mode: "replay",
        };
      }
    } else {
      // 未指定 → 取活跃路径上最后一个 assistant 节点
      const active = ctx.graph.getActivePath(session.id);
      target = [...active].reverse().find((n) => n.type === "assistant");
      if (!target) {
        return {
          ok: false,
          message: "没有可回退的助手回答节点（先对话一轮）。",
          granularity,
          mode: "replay",
        };
      }
    }

    // 节点性质判定（策略层与轮级解析共用）：
    // 事件溯源图中工具结果以 role=user 的 tool-result 消息落 user/message 事件，
    // 会派生「工具结果 user 节点」——它不是真实提问，回退点必须跳过它继续上溯，
    // 否则会截断到工具结果消息（导致重答不再重跑工具、粒度错乱）。
    const isRealQuestion = (n: ConversationNode): boolean => {
      if (n.type !== "user") return false;
      const msg = session.messages.find((m) => m.id === n.messageId);
      // 找不到消息（遗留/重建边界）时仅当它就是被点击节点本身才视为可回退的提问；
      // 否则保守地沿链继续上溯（避免把工具结果当提问）。
      if (!msg) return n.id === target?.id;
      // 真实提问带文本；工具结果 user 消息只含 tool-result 块
      return msg.content.some((b) => b.type === "text");
    };
    const isToolResult = (n: ConversationNode): boolean => {
      if (n.type !== "user") return false;
      const msg = session.messages.find((m) => m.id === n.messageId);
      if (!msg) return false;
      return (
        msg.content.some((b) => b.type === "tool-result") &&
        !msg.content.some((b) => b.type === "text")
      );
    };

    let rollbackTargetId: string | undefined;
    /** 会话消息截断点（保留到该消息为止）；缺省 = 图回退点自身的消息 */
    let truncateToMessageId: string | undefined;
    let mode: "replay" | "resume" = "replay";

    // ① 步级（增量）：交给策略层解析「一轮之内的一步」。解析不出（点到提问等）
    //    则静默回落轮级语义 —— 不改变既有回退边界。
    //    改参重放必须走 replay（截断到该步之前，工具才会以新入参重新执行）。
    if (granularity === "step") {
      const requestedMode =
        options.mode ?? (options.toolOverrides?.length ? "replay" : undefined);
      const choice = ctx.strategy?.rollback?.chooseRollbackTarget?.({
        node: target,
        granularity: "step",
        ...(requestedMode ? { mode: requestedMode } : {}),
        getNode: (id) => ctx.graph.getNode(id),
        isQuestion: isRealQuestion,
        isToolResult,
      });
      if (choice) {
        rollbackTargetId = choice.targetId;
        truncateToMessageId = choice.truncateToMessageId;
        mode = choice.mode;
      }
    }

    // ② 轮级（既有语义，逐字保留）：沿父链上溯到该节点所属轮次的真实提问处。
    if (!rollbackTargetId) {
      let cursor: ConversationNode | undefined = target;
      let questionFallback: string | undefined;
      while (cursor) {
        if (cursor.type === "user") {
          questionFallback ??= cursor.id;
          if (isRealQuestion(cursor)) {
            rollbackTargetId = cursor.id;
            break;
          }
        }
        cursor = cursor.parentId ? ctx.graph.getNode(cursor.parentId) : undefined;
      }
      rollbackTargetId ??= questionFallback ?? target.id;
    }
    if (!rollbackTargetId) {
      return {
        ok: false,
        message: "该节点没有父节点可回退。",
        granularity,
        mode,
      };
    }

    // 质量标记：轮级沿用既有行为（点谁谁「回答不佳」）；步级续跑是「从这里继续」
    // 而非「这个回答不好」，默认不落质量事实（可由调用方显式打开）。
    const markQuality = options.markQuality ?? granularity === "turn";
    if (markQuality) ctx.graph.store.markQuality(target.id, "poor", reason);

    const result = ctx.graph.store.rollbackTo(
      rollbackTargetId,
      reason,
      // 只有步级才携带上下文 → 轮级事件负载逐字不变（既有投影/对账不受影响）
      granularity === "step" ? { granularity, mode } : undefined,
    );
    if (!result) {
      return {
        ok: false,
        message: "回退失败：目标节点不在活跃路径上。",
        granularity,
        mode,
      };
    }

    // 会话消息截断到回退点（保留回退点消息，其后的消息移除）。
    // 步级续跑时截断点可以**晚于**图回退点（工具结果仍留在上下文里 → 工具不重跑），
    // 因此截断点优先取策略层给出的 truncateToMessageId。
    const keepUntil = truncateToMessageId ?? result.target.messageId;
    const idx = session.messages.findIndex((m) => m.id === keepUntil);
    let truncated = false;
    if (idx !== -1) {
      session.messages = session.messages.slice(0, idx + 1);
      session.tokenCount = ctx.context.estimateTokens(session.messages);
      // Phase 2：事件日志为准 — 以最后一条事件（rollback）时间戳对齐会话 updatedAt，
      // 保证「事件投影 === 旧 SQLite」对账 updatedAt 逐条等价
      const eventLog = this.runtime.ctx.eventLog;
      if (eventLog) {
        const evs = eventLog.replay(session.id);
        const lastTs = evs.length > 0 ? Date.parse(evs[evs.length - 1]!.timestamp) : NaN;
        session.updatedAt = Number.isNaN(lastTs) ? Date.now() : lastTs;
      } else {
        session.updatedAt = Date.now();
      }
      truncated = true;
      ctx.storage.saveSession(session);
      ctx.storage.saveMessages?.(session.id, session.messages);
    }

    return {
      ok: true,
      message:
        (granularity === "step"
          ? `已回退到步骤节点 ${result.target.id.slice(0, 12)}（${mode === "resume" ? "步级续跑" : "步骤重放"}）`
          : `已回退到节点 ${result.target.id.slice(0, 12)}（${result.target.type}）`) +
        `，作废旧分支 ${result.superseded.length} 个节点（保留可溯源），` +
        (truncated ? "会话已截断，正在重答。" : "会话未找到对应消息，请手动重发。"),
      target,
      rollbackToNode: result.target,
      truncatedToMessageId: truncated ? keepUntil : undefined,
      granularity: rollbackTargetId && granularity === "step" && truncateToMessageId !== undefined
        ? "step"
        : "turn",
      mode,
    };
  }

  /**
   * 回退到父节点并自动重答（CLI /rollback 完整链路，Phase 4）。
   *
   * 1) 回退（旧分支作废保留）→ 2) 会话截断 → 3) 经 ctx.loop 重新回答。
   * 新的回答以 branch-point 为父节点长出分支（可溯源）。
   *
   * 增量（AGE-29 图三件套）：
   * - `granularity: "step"` —— 步级续跑（回退点精确到一轮之内的一步）；
   * - `toolOverrides` —— 图上「改参并重放」：命中改写规则的工具以新入参执行，
   *   复用既有改参留痕链路（`userCorrectedInput`）与 rollback-retry 重放，
   *   改参事实经 `tool/corrected` 事件落到图上（可溯源）。
   */
  async *rollbackAndRetry(
    session: Session,
    nodeId?: string,
    reason = "用户回退",
    options?: {
      requestPermission?: ToolContext["requestPermission"];
      granularity?: RollbackGranularity;
      toolOverrides?: ToolInputOverride[];
    },
  ): AsyncGenerator<AgentEvent> {
    const ctx = this.runtime.ctx;
    const rb = this.rollback(session, nodeId, reason, {
      granularity: options?.granularity,
      toolOverrides: options?.toolOverrides,
    });
    if (!rb.ok) {
      yield { type: "error", error: { message: rb.message } };
      return;
    }

    yield { type: "session-start", session };

    // 收尾（复位 idle + 持久化）放 finally：中断（生成器 .return()）时同样复位，
    // 与 prompt() 语义一致（AGE-29 R2）
    try {
      for await (const event of ctx.loop.run(session, {
        requestPermission: options?.requestPermission,
        inputOverrides: options?.toolOverrides,
        correctionSource:
          options?.toolOverrides && options.toolOverrides.length > 0
            ? "graph"
            : "hitl",
      })) {
        yield event as unknown as AgentEvent;
      }
    } finally {
      session.status = "idle";
      session.updatedAt = Date.now();
      ctx.storage.saveSession(session);
      ctx.storage.saveMessages?.(session.id, session.messages);
    }

    yield { type: "session-end" };
  }
}

/** {@link RuntimeAgent.rollback} 的增量选项 */
export interface RollbackRequestOptions {
  /** 回退粒度：turn（缺省 = 既有轮级语义）/ step（步级续跑） */
  granularity?: RollbackGranularity;
  /** 续跑语义（缺省由策略按节点形态判断；改参重放固定 replay） */
  mode?: "replay" | "resume";
  /** 是否给被点节点落「回答不佳」质量事实（缺省：轮级 true、步级 false） */
  markQuality?: boolean;
  /** 图上改参重放的入参改写规则（存在即隐含 step + replay） */
  toolOverrides?: ToolInputOverride[];
}

/**
 * 运行历史自动清理巡检（P3-3）。
 *
 * - 启动时**先清一次**（旧数据不用等第一个 6 小时窗口）；
 * - 之后每 {@link RUN_HISTORY_SWEEP_INTERVAL_MS} 清一次，定时器 `unref`；
 * - `FENG_RUN_HISTORY_AUTO_CLEAN=off` 或 TTL=永久保留时不装巡检（手动 API 不受影响）。
 *
 * 巡检只清 `dispatch` + `session`（群消息是群自己的历史，见 `RunRetention` 文件头）。
 *
 * @param retention - 清理器
 * @param policy - 保留策略
 */
function createRunHistorySweeper(retention: RunRetention, policy: RunHistoryPolicy): void {
  if (!policy.autoClean || policy.keepForever) return;
  const sweep = (): void => {
    const cutoff = runHistoryCutoff(policy);
    if (cutoff === null) return;
    try {
      const result = retention.cleanup({ before: cutoff });
      const total =
        result.counts.dispatch +
        result.counts.events +
        result.counts.session +
        result.counts.messages;
      if (total > 0) {
        process.stderr.write(
          `RunHistory: 保留 ${policy.ttlDays} 天，已清理派单 ${result.counts.dispatch} / 事件 ${result.counts.events} / 会话 ${result.counts.session} / 消息 ${result.counts.messages}\n`,
        );
      }
    } catch (err) {
      process.stderr.write(
        `Warn: 运行历史自动清理失败（不影响服务）：${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  };
  sweep();
  const timer = setInterval(sweep, RUN_HISTORY_SWEEP_INTERVAL_MS);
  (timer as { unref?: () => void }).unref?.();
}
