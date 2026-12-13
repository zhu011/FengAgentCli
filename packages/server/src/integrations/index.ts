/**
 * @fengagent/server — 外部平台入站触发（P1）公共入口
 *
 * ```ts
 * import { IntegrationService, createIntegrationRoutes } from "./integrations/index.ts";
 *
 * const integrations = new IntegrationService({ dataRoot, tasks: agentTaskService, approvals });
 * await integrations.start();
 * app.route("/api/integrations", createIntegrationRoutes(integrations));
 * ```
 *
 * P1 范围：GitHub 出站轮询 + 飞书 WS 长连接；事件总线 / 规则 / 幂等 / 审批复用 /
 * 提示注入防护。钉钉、企微、HTTP 回调网关留给 P2。
 */

export type {
  IntegrationPlatform,
  IntegrationMode,
  IntegrationStatus,
  IntegrationEventStatus,
  IntegrationRuleMatch,
  IntegrationRuleAction,
  IntegrationRuleLimit,
  IntegrationRule,
  GithubConnectorConfig,
  FeishuConnectorConfig,
  GithubRepoCursor,
  IntegrationCursor,
  IntegrationRecord,
  NormalizedEvent,
  IntegrationEvent,
  IntegrationTaskSink,
  IntegrationApprovalSink,
  IntegrationAgentLookup,
  SecretResolver,
  IntegrationConnector,
  ConnectorContext,
  ConnectorFactory,
  IntegrationDto,
  IntegrationDetailDto,
  IntegrationEventDto,
  IntegrationUpsertRequest,
} from "./types.ts";

export {
  buildAgentPrompt,
  buildIdempotencyKey,
  matchesRule,
  isSenderWhitelisted,
  renderTemplate,
  ruleIdempotencyKey,
  redactSecrets,
  summarize,
  wildcardMatch,
} from "./rules.ts";
export { IntegrationEventLog, DEFAULT_EVENT_TTL_DAYS } from "./event-log.ts";
export { IntegrationStore } from "./store.ts";
export {
  IntegrationService,
  toIntegrationDto,
  toIntegrationDetailDto,
  toIntegrationEventDto,
} from "./service.ts";
export type { IntegrationServiceOptions, IntegrationIngestResult } from "./service.ts";
export { createIntegrationRoutes } from "./routes/integrations.ts";
export { createConnectorFactory } from "./connectors/index.ts";
export type { ConnectorDeps } from "./connectors/index.ts";
export { GithubPollConnector, resolveRepos } from "./connectors/github.ts";
export {
  FeishuWsConnector,
  decryptFeishuPayload,
  computeLarkSignature,
  verifyLarkSignature,
  extractFeishuText,
} from "./connectors/feishu.ts";
export type { FeishuSdkLike, FeishuEventDispatcherLike } from "./connectors/feishu.ts";
