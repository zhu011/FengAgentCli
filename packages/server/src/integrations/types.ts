/**
 * @fengagent/server — 外部平台入站触发（P1）类型契约
 *
 * 入站链路的四段：连接器 → 标准化事件 → 规则路由 → 建任务 / 走审批。
 * 这里只放**纯类型**（无 Node 依赖），连接器、事件日志、服务、路由共用同一份契约，
 * 避免「连接器产出的字段名」和「规则匹配读的字段名」各写一套。
 *
 * 数据落点（沿用「目录/文件即真相」）：
 * - `<dataRoot>/integrations.json` — 集成定义 + 触发规则 + 轮询游标
 * - `<dataRoot>/integrations/events/*.jsonl` — 事件日志（默认 30 天 TTL）
 * - `<dataRoot>/secrets.env` — 凭据真值；config 里只存 `secret://<name>` 引用
 */

/** 平台（P1 只做 GitHub 与飞书；钉钉/企微留 P2） */
export type IntegrationPlatform = "github" | "feishu";

/** 连接器形态（与平台一一对应，显式落盘便于前端展示） */
export type IntegrationMode = "github-poll" | "feishu-ws";

/** 运行状态（由服务按最近一次连接/轮询结果维护） */
export type IntegrationStatus = "running" | "stopped" | "error";

/** 事件处理结果 */
export type IntegrationEventStatus =
  | "dispatched"
  | "approval_pending"
  | "approved"
  | "denied"
  | "skipped"
  | "error";

/** 规则匹配条件（未出现的字段 = 不限制） */
export interface IntegrationRuleMatch {
  /** GitHub 仓库 `owner/name`（大小写不敏感）；飞书事件忽略 */
  repo?: string;
  /**
   * 事件类型，支持 `*` 通配：`issues.opened`、`issues.*`、`issue_comment.*`；
   * 飞书为 `im.message.receive_v1`。
   */
  events?: string[];
  /** issue 的任一 label 命中即可（事件不带 labels 时不匹配） */
  labelsAny?: string[];
  /** 发送者白名单：命中 = 直接建任务跑；未命中 = 走审批 */
  senderIn?: string[];
  /** 飞书会话白名单（chat_id）；GitHub 事件忽略 */
  chatIds?: string[];
}

/** 规则动作 */
export interface IntegrationRuleAction {
  /** 目标智能体 id（AgentRegistry）；写 runtime 名也兼容，`agent` 优先 */
  agent: string;
  /** 任务正文模板，支持 `{repo}` `{event}` `{sender}` `{title}` `{body}` `{url}` `{number}` `{message}` `{chat}` */
  template?: string;
  /** 可选：任务结果回写的群 id（复用群 task_card 下沉口） */
  groupId?: string;
}

/** 规则限流（每规则每小时最多建多少任务） */
export interface IntegrationRuleLimit {
  maxTasksPerHour?: number;
}

/** 一条触发规则 */
export interface IntegrationRule {
  id: string;
  match: IntegrationRuleMatch;
  action: IntegrationRuleAction;
  limit?: IntegrationRuleLimit;
}

/** GitHub 轮询连接器配置 */
export interface GithubConnectorConfig {
  /** 仓库列表（`owner/name`）；`repo` 是单仓库简写 */
  repos?: string[];
  repo?: string;
  /** 轮询间隔（默认 60s；太低会被 GitHub 限额惩罚，服务端会兜底到 >= 15s） */
  intervalMs?: number;
  /** 首次轮询回看窗口（分钟，默认 30）：避免一启用就把仓库历史 issue 全变成任务 */
  bootstrapWindowMinutes?: number;
  /** API base（测试/企业 GitHub 用；默认 https://api.github.com） */
  baseUrl?: string;
}

/** 飞书 WS 连接器配置（凭据都走 `credentials` 的 secret 引用） */
export interface FeishuConnectorConfig {
  /** 只处理这些 chat_id 的消息（空 = 不限制；规则里还能再收窄） */
  chatIds?: string[];
}

/** GitHub 单仓库轮询游标 */
export interface GithubRepoCursor {
  /** issues 的 `since`（ISO） */
  issuesSince?: string;
  /** issue comments 的 `since`（ISO） */
  commentsSince?: string;
  /** issues 列表 ETag（304 不占限额） */
  issuesEtag?: string;
  /** comments 列表 ETag */
  commentsEtag?: string;
  /** 最近一次成功轮询（ISO） */
  polledAt?: string;
}

/** 轮询游标（按仓库分开，避免多仓库互相覆盖） */
export interface IntegrationCursor {
  repos?: Record<string, GithubRepoCursor>;
}

/** 集成定义（落盘形态；API 回显时凭据只回引用名） */
export interface IntegrationRecord {
  id: string;
  name: string;
  platform: IntegrationPlatform;
  mode: IntegrationMode;
  enabled: boolean;
  /** 凭据引用：key → `secret://NAME`（如 token / appId / appSecret / encryptKey） */
  credentials: Record<string, string>;
  config: GithubConnectorConfig & FeishuConnectorConfig;
  rules: IntegrationRule[];
  cursor?: IntegrationCursor;
  status: IntegrationStatus;
  lastEventAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

/** 连接器产出的标准化事件（与平台无关） */
export interface NormalizedEvent {
  platform: IntegrationPlatform;
  /** `issues.opened` / `issue_comment.created` / `im.message.receive_v1` */
  eventType: string;
  /** 平台投递 id：GitHub 用 `<kind>-<id>-<updated_at>`，飞书用 `message_id` */
  deliveryId: string;
  /** 发送者（GitHub login / 飞书 open_id） */
  sender: string;
  /** 一行摘要（事件日志列表直接展示） */
  summary: string;
  /** 结构化正文（落库前截断 + 脱敏） */
  payload: Record<string, unknown>;
  /** ISO 时间（事件在平台侧发生的时间） */
  occurredAt: string;
  repo?: string;
  labels?: string[];
  chatId?: string;
}

/** 事件日志里的一行（append-only；同一 id 后者覆盖前者 = 状态更新） */
export interface IntegrationEvent {
  id: string;
  integrationId: string;
  platform: IntegrationPlatform;
  eventType: string;
  deliveryId: string;
  idempotencyKey: string;
  /** 收到时间（ISO） */
  receivedAt: string;
  /** 平台侧发生时间（ISO） */
  occurredAt: string;
  sender: string;
  summary: string;
  payload: Record<string, unknown>;
  status: IntegrationEventStatus;
  /** 命中的规则 id */
  ruleIds: string[];
  /** 建出来的任务 id（多规则可能多个） */
  taskIds: string[];
  /** 非白名单 → 审批请求 id */
  approvalId?: string;
  error?: string;
  repo?: string;
  labels?: string[];
  chatId?: string;
}

/** 任务下沉口（生产 = AgentTaskService；测试用假实现） */
export interface IntegrationTaskSink {
  submit(request: {
    agent?: string;
    runtime?: string;
    content: string;
    idempotencyKey?: string;
    groupId?: string;
  }): Promise<{ id: string; status: string }>;
}

/** 审批下沉口（生产 = ApprovalStore；测试用假实现） */
export interface IntegrationApprovalSink {
  request(input: {
    agentId: string;
    toolName: string;
    toolInput?: string;
    reason?: string;
    targetType?: "leader" | "human";
    targetId?: string;
    squadTaskId?: string;
  }): { id: string; status: string };
  get(id: string): { id: string; status: string; note?: string } | undefined;
}

/** 智能体存在性校验（避免把事件派给一个不存在的 agent） */
export interface IntegrationAgentLookup {
  get(id: string): { id: string } | null;
}

/** 凭据解析器：`secret://NAME` → 真值；未配置返回 undefined */
export type SecretResolver = (ref: string) => string | undefined;

/** 连接器接口 */
export interface IntegrationConnector {
  /** 建立连接 / 起轮询；失败抛错由服务记 `lastError` */
  start(): Promise<void>;
  /** 停止（幂等） */
  stop(): Promise<void>;
  /** 立即轮询一次（GitHub；飞书无此能力时 undefined） */
  pollNow?(): Promise<void>;
}

/** 连接器构造上下文 */
export interface ConnectorContext {
  integration: IntegrationRecord;
  resolveSecret: SecretResolver;
  /** 连接器产出事件（服务负责去重 / 规则 / 建任务） */
  emit(event: NormalizedEvent): Promise<void>;
  /** 持久化轮询游标（GitHub 连接器用） */
  saveCursor(cursor: IntegrationCursor): void;
  /** 状态/错误上报（写回 integrations.json + 日志） */
  report(patch: { status?: IntegrationStatus; error?: string | null; lastEventAt?: string }): void;
  log(level: "info" | "warn" | "error", message: string): void;
  now: () => number;
}

/** 连接器工厂（依赖注入，便于测试 mock） */
export type ConnectorFactory = (context: ConnectorContext) => IntegrationConnector;

/** 列表 DTO（前端「集成」子视图用） */
export interface IntegrationDto {
  id: string;
  name: string;
  platform: IntegrationPlatform;
  type: IntegrationMode;
  enabled: boolean;
  status: IntegrationStatus;
  lastEventAt?: string;
  lastError?: string;
  ruleCount: number;
  /** 凭据只回引用名与是否已配置，永不回真值 */
  credentials: Array<{ key: string; ref: string; hasValue: boolean }>;
}

/** 详情 DTO（列表字段 + 规则 + 非敏感配置） */
export interface IntegrationDetailDto extends IntegrationDto {
  rules: IntegrationRule[];
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** 事件日志 DTO（前端事件流用） */
export interface IntegrationEventDto {
  id: string;
  integration: string;
  integrationName: string;
  type: string;
  summary: string;
  createdAt: string;
  status: IntegrationEventStatus;
  sender: string;
  /** 建了任务才有（前端可跳运行树） */
  dispatchedTaskId?: string;
  /** 走了审批才有：pending / approved / denied */
  approvalStatus?: "pending" | "approved" | "denied";
}

/** 建/改集成的请求体 */
export interface IntegrationUpsertRequest {
  id?: string;
  name: string;
  platform: IntegrationPlatform;
  enabled?: boolean;
  credentials?: Record<string, string>;
  config?: Record<string, unknown>;
  rules?: IntegrationRule[];
}
