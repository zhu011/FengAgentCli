/**
 * @fengagent/server — 独立运行入口
 *
 * 用法：
 *   bun run packages/server/src/entry.ts
 *   bun run serve
 *
 * 从 config.json + 环境变量分层加载配置，经 createRuntimeAgent 插件化装配
 * （模型/工具/策略/存储/上下文/loop/图 全部走 Cordis 插件，与 CLI `serve`
 * 共用同一装配），启动 HTTP 服务。
 *
 * 经 RuntimeAgent 装配后，graph API（GET /api/sessions/:id/graph、
 * POST /api/sessions/:id/rollback）与 CLI serve 路径能力一致。
 */

import { loadConfig } from "@fengagent/core";
import { startServer } from "./server.ts";
import { createRuntimeAgent } from "./create-runtime-agent.ts";
import { resolve } from "node:path";
import { createLogger } from "@fengagent/shared";

const log = createLogger("server-entry");

async function main() {
  // 分层加载配置：默认值 → 全局配置 → 项目配置 → 环境变量
  const config = await loadConfig();

  log.info("main", `config loaded provider=${config.provider}, model=${config.model}, autoApproveTools=${config.autoApproveTools}`);

  // 权限配置注入（config.autoApproveTools / allowedTools / deniedTools → FENG_*）已下沉到
  // createRuntimeAgent（applyToolPermissionEnvFromConfig）：TUI / serve / acp / 本入口共用同一桥接，
  // 不再在此重复注入（重复会让「哪几个入口生效」再次分叉）。

  // 与 CLI `serve` 共用同一装配：createRuntimeAgent
  // 模型/工具/上下文/存储/图/loop 全部经 createRuntime 插件化装配；
  // 每个会话一个 RuntimeAgent 实例，共享同一 runtime（ctx.storage / ctx.graph）
  const runtimeResult = await createRuntimeAgent({ enableIntegrations: true });
  const runtimeConfig = runtimeResult.config;

  log.info("main", `runtime agent ready provider=${runtimeConfig.provider}, model=${runtimeConfig.model}`);

  // 静态文件目录（web-ui 构建产物）
  // 从项目根目录（cwd）出发查找 web-ui/dist
  const workdir = process.cwd();
  const staticDir = resolve(workdir, "packages/web-ui/dist");

  log.info("main", `staticDir=${staticDir}`);
  log.info("main", `server starting host=${runtimeConfig.serverHost}, port=${runtimeConfig.serverPort}`);
  startServer({
    config: runtimeConfig,
    createAgent: () => runtimeResult.makeAgent(),
    staticDir,
    // Phase 3：跨重启恢复历史会话（与 ctx.storage 同一份 SessionStore）
    sessionStore: runtimeResult.sessionStore ?? undefined,
    // per-message LLM-judge（评测模块 judgeMessage）
    llmClient: runtimeResult.llmClient,
    // Agents 面板 + dispatch_task（P1/P2）；初始化失败时为 undefined → 路由不挂载
    ...(runtimeResult.agentTaskService
      ? { agentTaskService: runtimeResult.agentTaskService }
      : {}),
    // P2 小队与负责人确认（/api/squads + /api/approvals）；初始化失败时为 undefined
    ...(runtimeResult.squadService
      ? { squads: { service: runtimeResult.squadService } }
      : {}),
    // P1 外部平台入站触发：GitHub 轮询 + 飞书 WS 长连接（/api/integrations）
    ...(runtimeResult.integrationService
      ? { integrations: { service: runtimeResult.integrationService } }
      : {}),
    // 群聊页 + 群工具（G1）；初始化失败时为 undefined → `/api/groups` 不挂载
    ...(runtimeResult.agentGroupService
      ? { agentGroupService: runtimeResult.agentGroupService }
      : {}),
    // 群编排器（G3）：conclude/stop 走收口策略
    ...(runtimeResult.agentGroupOrchestrator
      ? { agentGroupOrchestrator: runtimeResult.agentGroupOrchestrator }
      : {}),
    // S1：WebUI 插件注册表（ctx.webui）→ /api/webui/manifest + /api/webui/assets/*
    ...(runtimeResult.runtime.ctx.webui
      ? { webui: runtimeResult.runtime.ctx.webui }
      : {}),
    // S2：插件管理面（ctx.plugins）→ /api/plugins（列表/安装/启停/卸载）
    ...(runtimeResult.runtime.ctx.plugins
      ? { plugins: runtimeResult.runtime.ctx.plugins }
      : {}),
    // A/B：插件市场目录 → /api/plugins/market（列表/详情），
    // 并给 /api/plugins/install 的 marketName 安装做策展校验
    market: runtimeResult.marketCatalog,
    // S3：模型设置面 → /api/settings/model + /api/settings/providers
    settings: runtimeResult.modelSettings,
    // Permissions 面板「收回」：permissions.json 规则列表 / 撤销 + 撤销后重载
    permissionRules: {
      workdir,
      reload: () => {
        runtimeResult.permissionChecker.reload();
      },
    },
    // P0/P1：智能体管理面（/api/agents + /api/runs）；绑定状态复用 agentTaskService，
    // 技能挂载层与 /api/skills 共用同一个 SkillMountStore（agent_skill 为事实源）
    skills: {
      ...(runtimeResult.skillMounts ? { mounts: runtimeResult.skillMounts } : {}),
    },
    agents: {
      registry: runtimeResult.agentRegistry,
      ...(runtimeResult.skillMounts ? { skillMounts: runtimeResult.skillMounts } : {}),
      mcpStore: runtimeResult.agentMcpStore,
      // P3-3：运行历史保留策略 + 手动清理入口（`/api/agents/:id/runs/cleanup`）
      runRetention: runtimeResult.runRetention,
      runHistoryPolicy: runtimeResult.runHistoryPolicy,
    },
  });
}

main();
