/**
 * @fengagent/server — HTTP Server + SSE 流式推送
 *
 * 为 WebUI 提供后端 HTTP API 和 SSE 流式推送。
 *
 * 模块：
 * - createApp / startServer — Hono 应用创建与启动
 * - SessionManager — 会话管理 + 权限交互
 * - SSE helpers — AgentEvent → SSE 帧转换
 *
 * 参考 ARCHITECTURE.md 第 6.2 节。
 */

// 服务入口
export { createApp, startServer, serve } from "./server.ts";
export type { ServerOptions } from "./server.ts";

// 会话管理器
export { SessionManager, SessionNotFoundError } from "./session-manager.ts";
export type {
  PermissionRequest,
  SessionManagerOptions,
} from "./session-manager.ts";

// SSE 工具
export {
  agentEventToSSE,
  encodeSSEFrame,
  encodeAgentEventStream,
  SSE_HEARTBEAT,
} from "./sse.ts";
export type { SSEFrame } from "./sse.ts";

// 群聊（G1）：群聚合根 + 消息通道 + 群 SSE
export { AgentGroupService, toMessageDto, GroupError } from "@fengagent/groups";
export type {
  GroupInfoDto,
  GroupMessageDto,
  GroupStreamEvent,
  CreateGroupRequest,
  UpdateGroupRequest,
  PostHumanMessageRequest,
  PostAgentMessageRequest,
  GroupErrorCode,
  AgentGroupServiceOptions,
} from "@fengagent/groups";
export { createGroupRoutes, mountGroupRoutes } from "./routes/groups.ts";
// 群编排器（G3：轮次上限 / 静默超时 / 人类拍板 / 关停）
export { GroupOrchestrator } from "@fengagent/groups";
export type {
  ConcludeBy,
  ConcludeResult,
  GroupOrchestratorOptions,
} from "@fengagent/groups";

// 路由
export { createSessionRoutes } from "./routes/sessions.ts";
export type { PermissionRuleSource } from "./routes/sessions.ts";
export { createModelRoutes, getDefaultModels } from "./routes/models.ts";
export { createHealthRoutes } from "./routes/health.ts";

// ACP 适配层（HTTP + SSE，供 WebUI / 人工调试）
export {
  createAcpApp,
  startAcpServer,
  resolvePreferredAcpPort,
} from "./acp-server.ts";
export type { AcpServerOptions } from "./acp-server.ts";

// ACP stdio JSON-RPC（Multica 守护进程面向的传输层）
export {
  startAcpStdioServer,
  redirectConsoleToStderr,
  acpPromptToText,
  promptHasUnsupportedContent,
  turnEndToStopReason,
  ACP_PROTOCOL_VERSION,
} from "./acp-stdio.ts";
export type {
  AcpStdioOptions,
  AcpStdioConnection,
  AcpStopReason,
  AcpSessionUpdate,
  AcpFrameWriter,
  AcpLogFn,
} from "./acp-stdio.ts";

// Agents 外派能力（P1 运行时注册表 / P2 任务面）
export {
  AgentRuntimeRegistry,
  DEFAULT_RUNTIME_ENTRIES,
  KNOWN_AGENT_PROTOCOLS,
  RuntimeRegistryError,
  SUPPORTED_PROTOCOLS,
  classifyProbeError,
} from "./agent-runtimes.ts";
export type {
  RuntimeEntry,
  RuntimeEntryInput,
  RuntimeInfo,
  RuntimeProbeResult,
  RuntimeRegistryErrorCode,
  RuntimeCandidateProbe,
  RuntimeCandidateProbeFailure,
  AgentRuntimeRegistryOptions,
} from "./agent-runtimes.ts";
export { AgentTaskService, toTaskDto, toEventDto } from "./agent-task-service.ts";
export type {
  AgentTaskDto,
  AgentTaskEventDto,
  AgentTaskStreamEvent,
  AgentTaskServiceOptions,
  CreateAgentTaskRequest,
} from "./agent-task-service.ts";
export { createRuntimeRoutes, createAgentTaskRoutes, mountAgentTaskRoutes } from "./routes/agent-tasks.ts";

// 运行时 Agent 装配（CLI serve 与 server 入口共用同一装配）
export {
  createRuntimeAgent,
  RuntimeAgent,
  reloadProvider,
  buildEnvForLLM,
  applyToolPermissionEnvFromConfig,
} from "./create-runtime-agent.ts";
export type {
  CreateRuntimeAgentOptions,
  CreateRuntimeAgentResult,
} from "./create-runtime-agent.ts";

// 外部平台入站触发（P1：GitHub 轮询 + 飞书 WS）
export {
  IntegrationService,
  IntegrationStore,
  IntegrationEventLog,
  createIntegrationRoutes,
  createConnectorFactory,
  buildAgentPrompt,
  buildIdempotencyKey,
} from "./integrations/index.ts";
export type {
  IntegrationRecord,
  IntegrationRule,
  IntegrationEvent,
  IntegrationDto,
  IntegrationDetailDto,
  IntegrationEventDto,
  IntegrationServiceOptions,
  NormalizedEvent,
} from "./integrations/index.ts";
