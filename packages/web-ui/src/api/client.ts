/**
 * @fengagent/web-ui — API 客户端
 *
 * fetch 封装：创建会话、发送消息（SSE 流）、中断、权限响应、获取模型列表。
 *
 * SSE 流通过 fetch + ReadableStream 手动解析（而非 EventSource），
 * 因为 POST 请求不支持 EventSource，且需要自定义 headers。
 */

import type {
  AgentEvent,
  AgentCard,
  AgentDetail,
  AgentInput,
  AgentOverview,
  AgentRun,
  RunRetentionInfo,
  RunCleanupResult,
  AgentTask,
  AgentTemplate,
  AgentTaskCreateRequest,
  AgentTaskDetailResponse,
  AgentTaskListResponse,
  AgentTaskStreamEvent,
  AgentTaskStreamRequest,
  CallChainResponse,
  EvalOverview,
  GraphData,
  GroupCreateRequest,
  GroupDetailResponse,
  GroupInfo,
  GroupListResponse,
  GroupMessage,
  GroupMessageRequest,
  GroupStopResponse,
  GroupStreamEvent,
  MarkdownReport,
  MarketCatalogResponse,
  MarketQuery,
  MessageEvalResponse,
  MessageTracesResponse,
  ModelsResponse,
  PermanentPermissionRule,
  PermissionGrants,
  PermissionResult,
  PluginMutationResult,
  PluginsListResponse,
  RollbackResponse,
  RuntimeEntryInput,
  RuntimeInfo,
  AvailableRuntime,
  RuntimeProbeResult,
  Session,
  SessionMeta,
  AgentSkillMount,
  ClaimableTask,
  PoolTask,
  AgentMcpServerView,
  McpServerInput,
  McpProbeResult,
  ClaimResult,
  SquadInfo,
  SquadInput,
  SquadMember,
  SquadRunNode,
  SquadBatchProgress,
  IntegrationDto,
  IntegrationDetailDto,
  IntegrationEventDto,
  ApprovalStatus,
  ApprovalScope,
  ApprovalRequest,
  ApprovalDetail,
  ApprovalAuditEntry,
  SkillEntryInput,
  SkillImportInput,
  SkillImportResult,
  SkillInfo,
  SkillListView,
  TraceAnalysisResponse,
  TraceFileMeta,
} from "./types.ts";

/** API 错误 */
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** 创建会话请求 */
export interface CreateSessionRequest {
  title?: string;
  model?: string;
}

/** 发送消息请求 */
export interface SendMessageRequest {
  sessionId: string;
  content: string;
  model?: string;
  signal?: AbortSignal;
}

/**
 * API 客户端 — 封装所有与后端 server 的 HTTP 交互。
 */
export class ApiClient {
  private baseUrl: string;

  constructor(baseUrl?: string) {
    // 开发模式通过 Vite proxy 转发 /api，生产模式同源
    this.baseUrl = baseUrl ?? "";
  }

  // ──────────────────────────────────────────────
  // 会话管理
  // ──────────────────────────────────────────────

  /** POST /api/sessions — 创建会话 */
  async createSession(req?: CreateSessionRequest): Promise<Session> {
    const res = await fetch(`${this.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req ?? {}),
    });
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to create session");
    }
    return (await res.json()) as Session;
  }

  /** GET /api/sessions — 列出会话 */
  async listSessions(): Promise<SessionMeta[]> {
    const res = await fetch(`${this.baseUrl}/api/sessions`);
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to list sessions");
    }
    return (await res.json()) as SessionMeta[];
  }

  /** GET /api/sessions/:id — 获取会话详情 */
  async getSession(id: string): Promise<Session> {
    const res = await fetch(`${this.baseUrl}/api/sessions/${id}`);
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to get session");
    }
    return (await res.json()) as Session;
  }

  /** PATCH /api/sessions/:id — 重命名会话（侧边栏双击重命名 / 顶栏标题编辑） */
  async renameSession(id: string, title: string): Promise<Session> {
    const res = await fetch(`${this.baseUrl}/api/sessions/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to rename session");
    }
    return (await res.json()) as Session;
  }

  /** DELETE /api/sessions/:id — 销毁会话 */
  async deleteSession(id: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/sessions/${id}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to delete session");
    }
  }

  // ──────────────────────────────────────────────
  // 消息 + SSE
  // ──────────────────────────────────────────────

  /**
   * POST /api/sessions/:id/messages — 发送消息并返回 SSE 事件流。
   *
   * 使用 fetch + ReadableStream 手动解析 SSE 帧，
   * 因为需要 POST + JSON body（EventSource 不支持 POST）。
   */
  async *sendMessage(req: SendMessageRequest): AsyncGenerator<AgentEvent> {
    const body: Record<string, unknown> = { content: req.content };
    if (req.model) body.model = req.model;
    yield* this.postSSE(`/api/sessions/${req.sessionId}/messages`, body, req.signal);
  }

  /**
   * GET /api/sessions/:id/events — 订阅某会话的事件流（SSE，按会话路由）。
   *
   * 真后台语义（AGE-29）：运行与单个连接解耦 —— 本订阅可随时连接/断开而不
   * 影响后台运行；若订阅时该会话正在运行，服务端会先回放本次运行已产生的事件
   * （补看进度），随后实时接收。流以内部 `run-end` 帧标记一轮运行结束
   * （连接保持打开，可等待下一次运行）。
   */
  async *sessionEvents(
    sessionId: string,
    signal?: AbortSignal,
  ): AsyncGenerator<AgentEvent> {
    const res = await fetch(
      `${this.baseUrl}/api/sessions/${sessionId}/events`,
      { signal },
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to subscribe session events");
    }
    yield* this.readSSEBody(res);
  }

  /**
   * POST /api/sessions/:id/rollback-retry — 回退到目标节点并自动重答（SSE 流）。
   *
   * 与 CLI /rollback <节点id> 同一语义：回退（旧分支作废保留）→ 截断 → 重答。
   *
   * 增量（AGE-29 图三件套）：
   * - `granularity: "step"` → 步级续跑（回退点精确到一轮内的一步，已执行工具不重跑）；
   * - `toolOverride` → 图上「改参并重放」：该工具调用以新入参执行（与 HITL 审批改参同链路），
   *   同时会带 `mode: "replay"`（必须重放该步，改写入参才会被那次调用命中）。
   */
  async *rollbackRetry(
    sessionId: string,
    nodeId?: string,
    reason = "用户回退并重答",
    signal?: AbortSignal,
    extras?: {
      granularity?: "turn" | "step";
      mode?: "replay" | "resume";
      toolOverride?: { toolName: string; from?: unknown; to: unknown };
    },
  ): AsyncGenerator<AgentEvent> {
    // 改参重放必须重放该步（否则改写入参等不到匹配的那次调用）
    const mode = extras?.mode ?? (extras?.toolOverride ? "replay" : undefined);
    yield* this.postSSE(
      `/api/sessions/${sessionId}/rollback-retry`,
      {
        ...(nodeId ? { nodeId } : {}),
        ...(reason ? { reason } : {}),
        ...(extras?.granularity ? { granularity: extras.granularity } : {}),
        ...(mode ? { mode } : {}),
        ...(extras?.toolOverride ? { toolOverride: extras.toolOverride } : {}),
      },
      signal,
    );
  }

  /**
   * 通用 SSE POST：发起 JSON POST 请求并解析 SSE 事件流。
   */
  private async *postSSE(
    path: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): AsyncGenerator<AgentEvent> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      throw await this.toApiError(res, `POST ${path} failed`);
    }

    yield* this.readSSEBody(res);
  }

  // ──────────────────────────────────────────────
  // Agents 外派能力（P2 契约；后端未落地时页面自动回退 mock）
  // ──────────────────────────────────────────────

  /** GET /api/runtimes — 运行时注册表（含探测状态） */
  async listRuntimes(): Promise<RuntimeInfo[]> {
    const res = await fetch(`${this.baseUrl}/api/runtimes`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list runtimes");
    return (await res.json()) as RuntimeInfo[];
  }

  /** POST /api/runtimes/probe — 显式探测全部（进团队/智能体/运行时页时触发；回更新后的卡片） */
  async probeRuntimes(): Promise<RuntimeInfo[]> {
    const res = await fetch(`${this.baseUrl}/api/runtimes/probe`, { method: "POST" });
    if (!res.ok) throw await this.toApiError(res, "Failed to probe runtimes");
    return (await res.json()) as RuntimeInfo[];
  }

  /** GET /api/runtimes/available — 可用 runtime（已注册 + 自动发现；接口未实现时 404 → 前端降级注册列表） */
  async listAvailableRuntimes(): Promise<AvailableRuntime[]> {
    const res = await fetch(`${this.baseUrl}/api/runtimes/available`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list available runtimes");
    return (await res.json()) as AvailableRuntime[];
  }

  /** POST /api/runtimes — 添加 runtime（失败回 {error:{message,code}} 具体原因） */
  async createRuntime(req: RuntimeEntryInput): Promise<RuntimeInfo[]> {
    const res = await fetch(`${this.baseUrl}/api/runtimes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to create runtime");
    return (await res.json()) as RuntimeInfo[];
  }

  /** PATCH /api/runtimes/:name — 编辑 runtime（command/args/protocol/env/enabled） */
  async updateRuntime(name: string, req: Partial<RuntimeEntryInput>): Promise<RuntimeInfo[]> {
    const res = await fetch(`${this.baseUrl}/api/runtimes/${encodeURIComponent(name)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to update runtime");
    return (await res.json()) as RuntimeInfo[];
  }

  /** DELETE /api/runtimes/:name — 删除 runtime */
  async deleteRuntime(name: string): Promise<RuntimeInfo[]> {
    const res = await fetch(`${this.baseUrl}/api/runtimes/${encodeURIComponent(name)}`, {
      method: "DELETE",
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to delete runtime");
    return (await res.json()) as RuntimeInfo[];
  }

  /** POST /api/runtimes/probe-candidate — 探测表单里的候选项（不落盘，「探测验证」按钮用） */
  async probeRuntimeCandidate(req: {
    command: string;
    args?: string[];
    protocol?: string;
    env?: Record<string, string>;
  }): Promise<RuntimeProbeResult> {
    const res = await fetch(`${this.baseUrl}/api/runtimes/probe-candidate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to probe runtime");
    return (await res.json()) as RuntimeProbeResult;
  }

  /** POST /api/runtimes/:name/enabled — 启停 runtime */
  async setRuntimeEnabled(name: string, enabled: boolean): Promise<RuntimeInfo[]> {
    const res = await fetch(`${this.baseUrl}/api/runtimes/${encodeURIComponent(name)}/enabled`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to toggle runtime");
    return (await res.json()) as RuntimeInfo[];
  }

  // ──────────────────────────────────────────────
  // 智能体（AI 团队平台 P0；后端未落地时智能体子视图回退 mock）
  // ──────────────────────────────────────────────

  /** GET /api/agents — 智能体列表（含 runtime 状态、7 天 run 计数） */
  async listAgents(): Promise<AgentCard[]> {
    const res = await fetch(`${this.baseUrl}/api/agents`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list agents");
    return (await res.json()) as AgentCard[];
  }

  /** GET /api/agents/:id — 详情（配置聚合） */
  async getAgent(id: string): Promise<AgentDetail> {
    const res = await fetch(`${this.baseUrl}/api/agents/${encodeURIComponent(id)}`);
    if (!res.ok) throw await this.toApiError(res, "Failed to get agent");
    return (await res.json()) as AgentDetail;
  }

  /** POST /api/agents — 创建（`template` 传入时后端用内置模板预填指令） */
  async createAgent(req: AgentInput): Promise<AgentDetail> {
    const res = await fetch(`${this.baseUrl}/api/agents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to create agent");
    return (await res.json()) as AgentDetail;
  }

  /** PATCH /api/agents/:id — 改指令 / runtime 绑定（null 解绑）/ 模型 / 权限 */
  async updateAgent(id: string, patch: AgentInput): Promise<AgentDetail> {
    const res = await fetch(`${this.baseUrl}/api/agents/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to update agent");
    return (await res.json()) as AgentDetail;
  }

  /** DELETE /api/agents/:id — 归档（软删，历史保留） */
  async archiveAgent(id: string): Promise<{ ok: boolean }> {
    const res = await fetch(`${this.baseUrl}/api/agents/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!res.ok) throw await this.toApiError(res, "Failed to archive agent");
    return (await res.json()) as { ok: boolean };
  }

  /** GET /api/agents/:id/overview — 概览（指标卡 + 最近运行） */
  async getAgentOverview(id: string): Promise<AgentOverview> {
    const res = await fetch(`${this.baseUrl}/api/agents/${encodeURIComponent(id)}/overview`);
    if (!res.ok) throw await this.toApiError(res, "Failed to get agent overview");
    return (await res.json()) as AgentOverview;
  }

  /** GET /api/agents/:id/runs — 运行历史（kind/status 过滤，keyset 分页） */
  async listAgentRuns(
    id: string,
    query: { kind?: string; cursor?: string; limit?: number } = {},
  ): Promise<{ runs: AgentRun[]; nextCursor?: string }> {
    const params = new URLSearchParams();
    if (query.kind) params.set("kind", query.kind);
    if (query.cursor) params.set("cursor", query.cursor);
    if (query.limit) params.set("limit", String(query.limit));
    const qs = params.toString();
    const res = await fetch(`${this.baseUrl}/api/agents/${encodeURIComponent(id)}/runs${qs ? `?${qs}` : ""}`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list agent runs");
    return (await res.json()) as { runs: AgentRun[]; nextCursor?: string };
  }

  /** GET /api/agents/:id/runs/retention — 保留策略（P3-3：清理入口的说明；503 = 未装配） */
  async getRunRetention(id: string): Promise<RunRetentionInfo> {
    const res = await fetch(`${this.baseUrl}/api/agents/${encodeURIComponent(id)}/runs/retention`);
    if (!res.ok) throw await this.toApiError(res, "Failed to read run retention");
    return (await res.json()) as RunRetentionInfo;
  }

  /** POST /api/agents/:id/runs/cleanup — 手动清理（dryRun 先看会删多少；默认 kinds=dispatch+session） */
  async cleanupAgentRuns(
    id: string,
    body: { before?: string; dryRun?: boolean; kinds?: string[] } = {},
  ): Promise<RunCleanupResult> {
    const res = await fetch(`${this.baseUrl}/api/agents/${encodeURIComponent(id)}/runs/cleanup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to cleanup run history");
    return (await res.json()) as RunCleanupResult;
  }

  /** GET /api/agents/templates — 内置模板（P0 一键创建用） */
  async listAgentTemplates(): Promise<AgentTemplate[]> {
    const res = await fetch(`${this.baseUrl}/api/agents/templates`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list agent templates");
    return (await res.json()) as AgentTemplate[];
  }

  // ──────────────────────────────────────────────
  // 小队（AI 团队平台 P2；后端未落地时小队子视图回退 mock）
  // ──────────────────────────────────────────────

  /** GET /api/squads — 小队列表 */
  async listSquads(): Promise<SquadInfo[]> {
    const res = await fetch(`${this.baseUrl}/api/squads`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list squads");
    return (await res.json()) as SquadInfo[];
  }

  /** GET /api/squads/:id — 小队详情（含成员） */
  async getSquad(id: string): Promise<SquadInfo> {
    const res = await fetch(`${this.baseUrl}/api/squads/${encodeURIComponent(id)}`);
    if (!res.ok) throw await this.toApiError(res, "Failed to get squad");
    return (await res.json()) as SquadInfo;
  }

  /** POST /api/squads — 建队（name + leaderId 必填；leader 自动入成员） */
  async createSquad(req: SquadInput): Promise<SquadInfo> {
    const res = await fetch(`${this.baseUrl}/api/squads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to create squad");
    return (await res.json()) as SquadInfo;
  }

  /** PATCH /api/squads/:id — 改名/描述/指令/模式 */
  async updateSquad(id: string, patch: SquadInput): Promise<SquadInfo> {
    const res = await fetch(`${this.baseUrl}/api/squads/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to update squad");
    return (await res.json()) as SquadInfo;
  }

  /** DELETE /api/squads/:id — 归档（软删，历史保留） */
  async archiveSquad(id: string): Promise<{ ok: boolean }> {
    const res = await fetch(`${this.baseUrl}/api/squads/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!res.ok) throw await this.toApiError(res, "Failed to archive squad");
    return (await res.json()) as { ok: boolean };
  }

  /** POST /api/squads/:id/members — 添加成员（agent id + 自由 role） */
  async addSquadMember(id: string, member: SquadMember): Promise<SquadInfo> {
    const res = await fetch(`${this.baseUrl}/api/squads/${encodeURIComponent(id)}/members`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(member),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to add squad member");
    return (await res.json()) as SquadInfo;
  }

  /** DELETE /api/squads/:id/members/:memberType/:memberId — 移除成员（现任队长 → 409） */
  async removeSquadMember(id: string, member: Pick<SquadMember, "memberType" | "memberId">): Promise<SquadInfo> {
    const res = await fetch(
      `${this.baseUrl}/api/squads/${encodeURIComponent(id)}/members/${encodeURIComponent(member.memberType)}/${encodeURIComponent(member.memberId)}`,
      { method: "DELETE" },
    );
    if (!res.ok) throw await this.toApiError(res, "Failed to remove squad member");
    return (await res.json()) as SquadInfo;
  }

  /** POST /api/squads/:id/leader — 换队长（新队长必须是成员） */
  async setSquadLeader(id: string, memberId: string): Promise<SquadInfo> {
    const res = await fetch(`${this.baseUrl}/api/squads/${encodeURIComponent(id)}/leader`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ leaderId: memberId }),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to set squad leader");
    return (await res.json()) as SquadInfo;
  }

  /** POST /api/squads/:id/tasks — 派任务（mode 缺省用小队配置） */
  async dispatchSquadTask(id: string, req: { content: string; mode?: "leader" | "auto" }): Promise<{ taskId: string }> {
    const res = await fetch(`${this.baseUrl}/api/squads/${encodeURIComponent(id)}/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to dispatch squad task");
    return (await res.json()) as { taskId: string };
  }

  // ────────────────────────────────────────────────────────────────────────
  // 外部平台入站触发（P1：GitHub 轮询 + 飞书 WS）
  // ──────────────────────────────────────────────────────────────────

  /** GET /api/integrations — 集成列表（启停状态/最后事件/错误） */
  async listIntegrations(): Promise<IntegrationDto[]> {
    const res = await fetch(`${this.baseUrl}/api/integrations`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list integrations");
    const body = (await res.json()) as { integrations: IntegrationDto[] };
    return body.integrations;
  }

  /** GET /api/integrations/:id — 集成详情（规则 + 凭据引用名，不回真值） */
  async getIntegration(id: string): Promise<IntegrationDetailDto> {
    const res = await fetch(`${this.baseUrl}/api/integrations/${encodeURIComponent(id)}`);
    if (!res.ok) throw await this.toApiError(res, "Failed to get integration");
    return (await res.json()) as IntegrationDetailDto;
  }

  /** POST /api/integrations — 新增/编辑（凭据永远只存 secret:// 引用） */
  async upsertIntegration(body: Record<string, unknown>): Promise<IntegrationDetailDto> {
    const res = await fetch(`${this.baseUrl}/api/integrations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to save integration");
    return (await res.json()) as IntegrationDetailDto;
  }

  /** POST /api/integrations/:id/enabled — 启停 */
  async setIntegrationEnabled(id: string, enabled: boolean): Promise<IntegrationDto> {
    const res = await fetch(`${this.baseUrl}/api/integrations/${encodeURIComponent(id)}/enabled`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to toggle integration");
    return (await res.json()) as IntegrationDto;
  }

  /** POST /api/integrations/:id/test — 连通性测试 */
  async testIntegration(id: string): Promise<{ ok: boolean; message?: string }> {
    const res = await fetch(`${this.baseUrl}/api/integrations/${encodeURIComponent(id)}/test`, { method: "POST" });
    if (!res.ok) throw await this.toApiError(res, "Failed to test integration");
    return (await res.json()) as { ok: boolean; message?: string };
  }

  /** POST /api/integrations/:id/poll — 手动轮询一次（GitHub；演示/排障用） */
  async pollIntegration(id: string): Promise<{ polled: number; matched: number }> {
    const res = await fetch(`${this.baseUrl}/api/integrations/${encodeURIComponent(id)}/poll`, { method: "POST" });
    if (!res.ok) throw await this.toApiError(res, "Failed to poll integration");
    return (await res.json()) as { polled: number; matched: number };
  }

  /** DELETE /api/integrations/:id — 删除 */
  async deleteIntegration(id: string): Promise<{ ok: boolean }> {
    const res = await fetch(`${this.baseUrl}/api/integrations/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!res.ok) throw await this.toApiError(res, "Failed to delete integration");
    return (await res.json()) as { ok: boolean };
  }

  /** GET /api/integrations/events — 事件日志（倒序；含建任务/审批状态） */
  async listIntegrationEvents(query: { limit?: number; integration?: string } = {}): Promise<IntegrationEventDto[]> {
    const params = new URLSearchParams();
    if (query.limit) params.set("limit", String(query.limit));
    if (query.integration) params.set("integration", query.integration);
    const qs = params.toString();
    const res = await fetch(`${this.baseUrl}/api/integrations/events${qs ? `?${qs}` : ""}`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list integration events");
    const body = (await res.json()) as { events: IntegrationEventDto[] };
    return body.events;
  }

  /** GET /api/squads/:id/batches/:batchId — 批次进度读模型（P3-3a：成员清单 + done/total/failed） */
  async getBatchProgress(squadId: string, batchId: string): Promise<SquadBatchProgress> {
    const res = await fetch(
      `${this.baseUrl}/api/squads/${encodeURIComponent(squadId)}/batches/${encodeURIComponent(batchId)}`,
    );
    if (!res.ok) throw await this.toApiError(res, "Failed to get batch progress");
    return (await res.json()) as SquadBatchProgress;
  }

  /** POST /api/squads/:id/batches/:batchId/cancel — 取消批次（未终态成员取消，已完成结果保留） */
  async cancelBatch(squadId: string, batchId: string): Promise<{ batch: { id: string; status: string } }> {
    const res = await fetch(
      `${this.baseUrl}/api/squads/${encodeURIComponent(squadId)}/batches/${encodeURIComponent(batchId)}/cancel`,
      { method: "POST" },
    );
    if (!res.ok) throw await this.toApiError(res, "Failed to cancel batch");
    return (await res.json()) as { batch: { id: string; status: string } };
  }

  /** GET /api/squads/:id/runs — 运行树（leader 父 + worker 子） */
  async listSquadRuns(id: string): Promise<SquadRunNode[]> {
    const res = await fetch(`${this.baseUrl}/api/squads/${encodeURIComponent(id)}/runs`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list squad runs");
    return (await res.json()) as SquadRunNode[];
  }

  // ──────────────────────────────────────────────
  // 负责人确认审批（P2 第二阶段：裁决面板 + 审计）
  // ──────────────────────────────────────────────

  /** GET /api/approvals — 审批列表（新 → 旧；可按 status/squadId/agentId 过滤） */
  async listApprovals(query: { status?: ApprovalStatus; squadId?: string; agentId?: string } = {}): Promise<ApprovalRequest[]> {
    const params = new URLSearchParams();
    if (query.status) params.set("status", query.status);
    if (query.squadId) params.set("squadId", query.squadId);
    if (query.agentId) params.set("agentId", query.agentId);
    const qs = params.toString();
    const res = await fetch(`${this.baseUrl}/api/approvals${qs ? `?${qs}` : ""}`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list approvals");
    return (await res.json()) as ApprovalRequest[];
  }

  /** GET /api/approvals/:id — 详情 + 审计时间线 */
  async getApprovalDetail(id: string): Promise<ApprovalDetail> {
    const res = await fetch(`${this.baseUrl}/api/approvals/${encodeURIComponent(id)}`);
    if (!res.ok) throw await this.toApiError(res, "Failed to get approval detail");
    return (await res.json()) as ApprovalDetail;
  }

  /**
   * POST /api/approvals/:id/resolve — 人类裁决（approve / deny + 三档 scope）。
   *
   * pending 之外的请求裁决 → 409；队长侧裁决走 resolve_approval 工具，同写审计。
   */
  async resolveApproval(
    id: string,
    req: { decision: "approve" | "deny"; scope?: ApprovalScope; note?: string },
  ): Promise<ApprovalRequest> {
    const res = await fetch(`${this.baseUrl}/api/approvals/${encodeURIComponent(id)}/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to resolve approval");
    return (await res.json()) as ApprovalRequest;
  }

  /** POST /api/approvals/:id/escalate — 上抛（队长拿不准 → 人类发起人） */
  async escalateApproval(id: string, req: { note?: string } = {}): Promise<ApprovalRequest> {
    const res = await fetch(`${this.baseUrl}/api/approvals/${encodeURIComponent(id)}/escalate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to escalate approval");
    return (await res.json()) as ApprovalRequest;
  }

  /** GET /api/approvals/audit/recent — 最近审计（治理视图） */
  async listRecentApprovalAudit(limit = 100): Promise<ApprovalAuditEntry[]> {
    const res = await fetch(`${this.baseUrl}/api/approvals/audit/recent?limit=${limit}`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list approval audit");
    return (await res.json()) as ApprovalAuditEntry[];
  }

  /** POST /api/approvals/revoke — 收回某成员的授权（permanent 收回） */
  async revokeApprovals(agentId: string, toolName?: string): Promise<{ revoked: number }> {
    const res = await fetch(`${this.baseUrl}/api/approvals/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentId, ...(toolName ? { toolName } : {}) }),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to revoke approvals");
    return (await res.json()) as { revoked: number };
  }
  // ──────────────────────────────────────────────
  // 团队级技能库（对齐后端 4c67aca 契约；后端未落地时技能库页回退 mock）
  // ──────────────────────────────────────────────

  /** GET /api/skills — 列表视图（merge=1 时 skills=胜出项、layers=逐层明细含被覆盖条目） */
  async listSkills(merge = false): Promise<SkillListView> {
    const res = await fetch(`${this.baseUrl}/api/skills${merge ? "?merge=1" : ""}`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list skills");
    return (await res.json()) as SkillListView;
  }

  /** GET /api/skills/:name — 单个技能详情（含 prompt，「填入输入框」用） */
  async getSkill(name: string): Promise<SkillInfo> {
    const res = await fetch(`${this.baseUrl}/api/skills/${encodeURIComponent(name)}`);
    if (!res.ok) throw await this.toApiError(res, "Failed to get skill");
    return (await res.json()) as SkillInfo;
  }

  /** POST /api/skills — 添加团队级技能（.md 由后端拼装落盘；团队层重名 409） */
  async createSkill(req: SkillEntryInput): Promise<SkillInfo> {
    const res = await fetch(`${this.baseUrl}/api/skills`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to create skill");
    return (await res.json()) as SkillInfo;
  }

  /** PATCH /api/skills/:name — 编辑（名称锁定；内置/本目录 = 在团队层创建同名覆盖） */
  async updateSkill(name: string, patch: Partial<SkillEntryInput>): Promise<SkillInfo> {
    const res = await fetch(`${this.baseUrl}/api/skills/${encodeURIComponent(name)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to update skill");
    return (await res.json()) as SkillInfo;
  }

  /** DELETE /api/skills/:name — 删除团队层文件（内置/本目录 409 提示用 reset） */
  async deleteSkill(name: string): Promise<{ ok: boolean; name: string }> {
    const res = await fetch(`${this.baseUrl}/api/skills/${encodeURIComponent(name)}`, { method: "DELETE" });
    if (!res.ok) throw await this.toApiError(res, "Failed to delete skill");
    return (await res.json()) as { ok: boolean; name: string };
  }

  /** POST /api/skills/:name/reset — 恢复默认（移除团队覆盖 + 解除停用） */
  async resetSkill(name: string): Promise<SkillInfo> {
    const res = await fetch(`${this.baseUrl}/api/skills/${encodeURIComponent(name)}/reset`, { method: "POST" });
    if (!res.ok) throw await this.toApiError(res, "Failed to reset skill");
    return (await res.json()) as SkillInfo;
  }

  // ──────────────────────────────────────────────
  // Skill 导入与挂载（AI 团队平台 P1；后端未落地时导入表单回退 mock）
  // ──────────────────────────────────────────────

  /**
   * POST /api/skills/import — 四路导入的后三路（local / url / runtime_copy）。
   *
   * URL 导入只允许 https + 域名白名单（github 系），≤1 MiB；同名按 onConflict。
   */
  async importSkill(req: SkillImportInput): Promise<SkillImportResult> {
    const res = await fetch(`${this.baseUrl}/api/skills/import`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to import skill");
    return (await res.json()) as SkillImportResult;
  }

  /** GET /api/agents/:id/skills — 已挂载列表（含 enabled / 来源 / shadow） */
  async listAgentSkills(agentId: string): Promise<AgentSkillMount[]> {
    const res = await fetch(`${this.baseUrl}/api/agents/${encodeURIComponent(agentId)}/skills`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list agent skills");
    return (await res.json()) as AgentSkillMount[];
  }

  /** POST /api/agents/:id/skills — 增量挂载 {name}（幂等） */
  async addAgentSkill(agentId: string, name: string): Promise<AgentSkillMount[]> {
    const res = await fetch(`${this.baseUrl}/api/agents/${encodeURIComponent(agentId)}/skills`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to add agent skill");
    return (await res.json()) as AgentSkillMount[];
  }

  /** PATCH /api/agents/:id/skills/:name — 启停挂载（enabled） */
  async setAgentSkillEnabled(agentId: string, name: string, enabled: boolean): Promise<AgentSkillMount[]> {
    const res = await fetch(
      `${this.baseUrl}/api/agents/${encodeURIComponent(agentId)}/skills/${encodeURIComponent(name)}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled }),
      },
    );
    if (!res.ok) throw await this.toApiError(res, "Failed to toggle agent skill");
    return (await res.json()) as AgentSkillMount[];
  }

  /** DELETE /api/agents/:id/skills/:name — 卸载（只删挂载关系，不删内容） */
  async removeAgentSkill(agentId: string, name: string): Promise<AgentSkillMount[]> {
    const res = await fetch(
      `${this.baseUrl}/api/agents/${encodeURIComponent(agentId)}/skills/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    );
    if (!res.ok) throw await this.toApiError(res, "Failed to remove agent skill");
    return (await res.json()) as AgentSkillMount[];
  }


  // ──────────────────────────────────────────────
  // agent 的 MCP server 配置（P3-2）
  // ──────────────────────────────────────────────

  /** GET /api/agents/:id/mcp — MCP server 列表（敏感值掩码 + mounted 状态） */
  async listMcpServers(agentId: string): Promise<AgentMcpServerView[]> {
    const res = await fetch(`${this.baseUrl}/api/agents/${encodeURIComponent(agentId)}/mcp`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list MCP servers");
    return (await res.json()) as AgentMcpServerView[];
  }

  /** POST /api/agents/:id/mcp — 新增 server（重名 409） */
  async addMcpServer(agentId: string, name: string, config: McpServerInput): Promise<AgentMcpServerView[]> {
    const res = await fetch(`${this.baseUrl}/api/agents/${encodeURIComponent(agentId)}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, config }),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to add MCP server");
    return (await res.json()) as AgentMcpServerView[];
  }

  /** PATCH /api/agents/:id/mcp/:name — 改配置 / 启停（"****" 沿用旧敏感值） */
  async updateMcpServer(agentId: string, name: string, patch: Partial<McpServerInput>): Promise<AgentMcpServerView[]> {
    const res = await fetch(`${this.baseUrl}/api/agents/${encodeURIComponent(agentId)}/mcp/${encodeURIComponent(name)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to update MCP server");
    return (await res.json()) as AgentMcpServerView[];
  }

  /** DELETE /api/agents/:id/mcp/:name — 删除（并摘掉启用名单） */
  async deleteMcpServer(agentId: string, name: string): Promise<AgentMcpServerView[]> {
    const res = await fetch(`${this.baseUrl}/api/agents/${encodeURIComponent(agentId)}/mcp/${encodeURIComponent(name)}`, { method: "DELETE" });
    if (!res.ok) throw await this.toApiError(res, "Failed to delete MCP server");
    return (await res.json()) as AgentMcpServerView[];
  }

  /** POST /api/agents/:id/mcp/:name/probe — 真连一次（测试连接，回工具清单） */
  async probeMcpServer(agentId: string, name: string): Promise<McpProbeResult> {
    const res = await fetch(`${this.baseUrl}/api/agents/${encodeURIComponent(agentId)}/mcp/${encodeURIComponent(name)}/probe`, { method: "POST" });
    if (!res.ok) throw await this.toApiError(res, "Failed to probe MCP server");
    return (await res.json()) as McpProbeResult;
  }
  // ──────────────────────────────────────────────
  // 任务池认领（P3-1：opt-in claim_policy=pool；默认点名派发不变）
  // ──────────────────────────────────────────────

  /** GET /api/agent-tasks?claimable=1 — 池内可认领任务（可按 squad 过滤） */
  async listClaimableTasks(squadId?: string, agentId?: string): Promise<ClaimableTask[]> {
    const params = new URLSearchParams({ claimable: "1" });
    if (squadId) params.set("squad", squadId);
    if (agentId) params.set("agent", agentId);
    const qs = `?${params.toString()}`;
    const res = await fetch(`${this.baseUrl}/api/agent-tasks${qs}`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list claimable tasks");
    return (await res.json()) as ClaimableTask[];
  }

  /**
   * POST /api/agent-tasks/:id/claim — 原子认领（条件 UPDATE，输家 409）。
   *
   * 认领后任务进 claimed + 租约；租约过期 requeue 回池（不判死）。
   */
  /** GET /api/agent-tasks?pool=1 — 池视图（含已被认领/租约态，leaseExpired 后端给结论） */
  async listPoolTasks(squadId?: string): Promise<PoolTask[]> {
    const qs = squadId ? `?pool=1&squad=${encodeURIComponent(squadId)}` : "?pool=1";
    const res = await fetch(`${this.baseUrl}/api/agent-tasks${qs}`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list pool tasks");
    return (await res.json()) as PoolTask[];
  }

  async claimTask(taskId: string, agentId: string): Promise<ClaimResult> {
    const res = await fetch(`${this.baseUrl}/api/agent-tasks/${encodeURIComponent(taskId)}/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: agentId }),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to claim task");
    return (await res.json()) as ClaimResult;
  }
  /** GET /api/agent-tasks — 外派任务列表 */
  async listAgentTasks(): Promise<AgentTaskListResponse> {
    const res = await fetch(`${this.baseUrl}/api/agent-tasks`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list agent tasks");
    return (await res.json()) as AgentTaskListResponse;
  }

  /** GET /api/agent-tasks/:id — 任务详情 + 事件日志 */
  async getAgentTask(taskId: string): Promise<AgentTaskDetailResponse> {
    const res = await fetch(`${this.baseUrl}/api/agent-tasks/${encodeURIComponent(taskId)}`);
    if (!res.ok) throw await this.toApiError(res, "Failed to get agent task");
    return (await res.json()) as AgentTaskDetailResponse;
  }

  /** POST /api/agent-tasks — 发起外派任务 */
  async createAgentTask(req: AgentTaskCreateRequest): Promise<AgentTask> {
    const res = await fetch(`${this.baseUrl}/api/agent-tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to create agent task");
    return (await res.json()) as AgentTask;
  }

  /** POST /api/agent-tasks/:id/cancel — 取消（非终态可取消） */
  async cancelAgentTask(taskId: string): Promise<AgentTask> {
    const res = await fetch(`${this.baseUrl}/api/agent-tasks/${encodeURIComponent(taskId)}/cancel`, {
      method: "POST",
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to cancel agent task");
    return (await res.json()) as AgentTask;
  }

  /** POST /api/agent-tasks/:id/retry — 重试（终态 failed/cancelled/expired 可重试；幂等台账防重复执行） */
  async retryAgentTask(taskId: string): Promise<AgentTask> {
    const res = await fetch(`${this.baseUrl}/api/agent-tasks/${encodeURIComponent(taskId)}/retry`, {
      method: "POST",
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to retry agent task");
    return (await res.json()) as AgentTask;
  }

  /**
   * GET /api/agent-tasks/:id/stream — 任务流式进度（SSE）。
   * 与 sendMessage 同一套 fetch + ReadableStream 解析，但事件类型为 AgentTaskStreamEvent。
   */
  async *streamAgentTask(req: AgentTaskStreamRequest): AsyncGenerator<AgentTaskStreamEvent> {
    const res = await fetch(`${this.baseUrl}/api/agent-tasks/${encodeURIComponent(req.taskId)}/stream`, {
      signal: req.signal,
    });
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to stream agent task");
    }
    if (!res.body) {
      throw new Error("Response has no body");
    }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      while (true) {
        const idx = buffer.indexOf("\n\n");
        if (idx === -1) break;
        const rawEvent = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLines = rawEvent
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim());
        if (dataLines.length === 0) continue;
        try {
          yield JSON.parse(dataLines.join("\n")) as AgentTaskStreamEvent;
        } catch {
          // 忽略无法解析的帧
        }
      }
    }
  }

  // ──────────────────────────────────────────────
  // 群聊（G1 契约 v1.0；后端未落地时页面自动回退 mock）
  // ──────────────────────────────────────────────

  /** GET /api/groups — 群列表 + 可选成员（runtime 卡片） */
  async listGroups(): Promise<GroupListResponse> {
    const res = await fetch(`${this.baseUrl}/api/groups`);
    if (!res.ok) throw await this.toApiError(res, "Failed to list groups");
    return (await res.json()) as GroupListResponse;
  }

  /** POST /api/groups — 建群 */
  async createGroup(req: GroupCreateRequest): Promise<GroupInfo> {
    const res = await fetch(`${this.baseUrl}/api/groups`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to create group");
    return (await res.json()) as GroupInfo;
  }

  /** GET /api/groups/:id — 群详情 + 全量消息 */
  async getGroup(groupId: string): Promise<GroupDetailResponse> {
    const res = await fetch(`${this.baseUrl}/api/groups/${encodeURIComponent(groupId)}`);
    if (!res.ok) throw await this.toApiError(res, "Failed to get group");
    return (await res.json()) as GroupDetailResponse;
  }

  /** POST /api/groups/:id/messages — human 发言（fromKind 固定 human） */
  async sendGroupMessage(groupId: string, req: GroupMessageRequest): Promise<GroupMessage> {
    const res = await fetch(`${this.baseUrl}/api/groups/${encodeURIComponent(groupId)}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to send group message");
    return (await res.json()) as GroupMessage;
  }

  /** PATCH /api/groups/:id — 改发言模式（V2-3/V2-4） */
  async updateGroup(groupId: string, patch: { speechMode?: "coordinated" | "free" }): Promise<GroupInfo> {
    const res = await fetch(`${this.baseUrl}/api/groups/${encodeURIComponent(groupId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to update group");
    return (await res.json()) as GroupInfo;
  }

  /** GET /api/groups/:id/status — 编排状态快照（V2-4 状态条） */
  async getGroupStatus(groupId: string): Promise<{ speechMode: "coordinated" | "free"; rounds: number; maxRounds: number; lastSpeaker?: string; nextSpeaker?: string; budget?: { limit: number; remaining: Record<string, number> } }> {
    const res = await fetch(`${this.baseUrl}/api/groups/${encodeURIComponent(groupId)}/status`);
    if (!res.ok) throw await this.toApiError(res, "Failed to get group status");
    return await res.json();
  }

  /** POST /api/groups/:id/conclude — 结束讨论（幂等） */
  async concludeGroup(groupId: string): Promise<GroupInfo> {
    const res = await fetch(`${this.baseUrl}/api/groups/${encodeURIComponent(groupId)}/conclude`, {
      method: "POST",
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to conclude group");
    return (await res.json()) as GroupInfo;
  }

  /** POST /api/groups/:id/stop — 人类中途关停（收口 + 取消该群未终态任务，G3） */
  async stopGroup(groupId: string): Promise<GroupStopResponse> {
    const res = await fetch(`${this.baseUrl}/api/groups/${encodeURIComponent(groupId)}/stop`, {
      method: "POST",
    });
    if (!res.ok) throw await this.toApiError(res, "Failed to stop group");
    return (await res.json()) as GroupStopResponse;
  }

  /**
   * GET /api/groups/:id/stream?after=<seq> — 群 SSE（快照 → 回放 → 实时）。
   * 与 streamAgentTask 同一套 fetch + ReadableStream 解析。
   */
  async *streamGroup(
    groupId: string,
    after = 0,
    signal?: AbortSignal,
  ): AsyncGenerator<GroupStreamEvent> {
    const res = await fetch(
      `${this.baseUrl}/api/groups/${encodeURIComponent(groupId)}/stream?after=${after}`,
      { signal },
    );
    if (!res.ok) throw await this.toApiError(res, "Failed to stream group");
    if (!res.body) throw new Error("Response has no body");
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      while (true) {
        const idx = buffer.indexOf("\n\n");
        if (idx === -1) break;
        const rawEvent = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLines = rawEvent
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim());
        if (dataLines.length === 0) continue;
        try {
          yield JSON.parse(dataLines.join("\n")) as GroupStreamEvent;
        } catch {
          // 忽略无法解析的帧
        }
      }
    }
  }

  /**
   * 从 SSE Response 中解析 AgentEvent 事件流（fetch + ReadableStream 手动解析）。
   */
  private async *readSSEBody(res: Response): AsyncGenerator<AgentEvent> {
    if (!res.body) {
      throw new Error("Response has no body");
    }

    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += value;

      // SSE 帧以 \n\n 分隔
      while (true) {
        const idx = buffer.indexOf("\n\n");
        if (idx === -1) break;

        const rawEvent = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);

        const parsed = this.parseSSEChunk(rawEvent);
        if (parsed) {
          yield parsed;
        }
      }
    }
  }

  /** POST /api/sessions/:id/interrupt — 中断当前运行 */
  async interrupt(sessionId: string): Promise<boolean> {
    const res = await fetch(
      `${this.baseUrl}/api/sessions/${sessionId}/interrupt`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to interrupt");
    }
    const data = (await res.json()) as { interrupted: boolean };
    return data.interrupted;
  }

  // ──────────────────────────────────────────────
  // 权限
  // ──────────────────────────────────────────────

  /** POST /api/sessions/:id/permissions/:reqId — 响应权限请求 */
  async respondPermission(
    sessionId: string,
    reqId: string,
    result: PermissionResult,
  ): Promise<boolean> {
    const res = await fetch(
      `${this.baseUrl}/api/sessions/${sessionId}/permissions/${reqId}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(result),
      },
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to respond permission");
    }
    const data = (await res.json()) as { responded: boolean };
    return data.responded;
  }

  /** GET /api/sessions/:id/permissions — 获取待处理权限请求 */
  async getPendingPermissions(
    sessionId: string,
  ): Promise<
    Array<Omit<import("./types.ts").PermissionRequest, "resolve" | "reject">>
  > {
    const res = await fetch(
      `${this.baseUrl}/api/sessions/${sessionId}/permissions`,
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to get pending permissions");
    }
    return await res.json();
  }

  /** GET /api/sessions/:id/permissions/grants — 全局权限规则（permissions.json） */
  async getPermissionGrants(sessionId: string): Promise<PermissionGrants> {
    const res = await fetch(
      `${this.baseUrl}/api/sessions/${sessionId}/permissions/grants`,
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to get permission grants");
    }
    return (await res.json()) as PermissionGrants;
  }

  /**
   * POST /api/sessions/:id/permissions/rules — 添加全局权限规则。
   *
   * 同 tool+action 幂等（不重复添加）；写入后立即生效。
   */
  async addPermissionRule(
    sessionId: string,
    rule: { tool: string; action: "allow" | "deny" | "ask"; reason?: string },
  ): Promise<{
    rules: PermanentPermissionRule[];
    grants: PermissionGrants;
  }> {
    const res = await fetch(
      `${this.baseUrl}/api/sessions/${sessionId}/permissions/rules`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(rule),
      },
    );
    if (!res.ok) throw await this.toApiError(res, "Failed to add permission rule");
    return (await res.json()) as {
      rules: PermanentPermissionRule[];
      grants: PermissionGrants;
    };
  }

  /**
   * DELETE /api/sessions/:id/permissions/rules — 撤销 permissions.json 永久规则。
   *
   * @param rule - `tool` 必填；`action` 缺省 = 撤销该工具的全部规则
   */
  async revokePermissionRule(
    sessionId: string,
    rule: { tool: string; action?: "allow" | "deny" | "ask" },
  ): Promise<{
    removed: number;
    rules: PermanentPermissionRule[];
    grants: PermissionGrants;
  }> {
    const res = await fetch(
      `${this.baseUrl}/api/sessions/${sessionId}/permissions/rules`,
      {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(rule),
      },
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to revoke permission rule");
    }
    return (await res.json()) as {
      removed: number;
      rules: PermanentPermissionRule[];
      grants: PermissionGrants;
    };
  }

  // ──────────────────────────────────────────────
  // 模型
  // ──────────────────────────────────────────────

  /** GET /api/models — 获取可用模型列表 */
  async getModels(): Promise<ModelsResponse> {
    const res = await fetch(`${this.baseUrl}/api/models`);
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to get models");
    }
    return (await res.json()) as ModelsResponse;
  }

  // ──────────────────────────────────────────────
  // 导出
  // ──────────────────────────────────────────────

  /** GET /api/sessions/:id/export — 导出会话为 JSON */
  async exportSession(sessionId: string): Promise<string> {
    const res = await fetch(`${this.baseUrl}/api/sessions/${sessionId}/export`);
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to export session");
    }
    return await res.text();
  }

  // ──────────────────────────────────────────────
  // 对话图（Phase 3/4：分支可视化 + 回退）
  // ──────────────────────────────────────────────

  /** GET /api/sessions/:id/graph — 获取会话对话图（节点/分支/溯源链） */
  async getGraph(sessionId: string): Promise<GraphData> {
    const res = await fetch(`${this.baseUrl}/api/sessions/${sessionId}/graph`);
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to get graph");
    }
    return (await res.json()) as GraphData;
  }

  /** POST /api/sessions/:id/rollback — 回退到目标节点（旧分支保留可溯源） */
  async rollbackSession(
    sessionId: string,
    nodeId?: string,
    reason = "用户回退",
  ): Promise<RollbackResponse> {
    const res = await fetch(
      `${this.baseUrl}/api/sessions/${sessionId}/rollback`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(nodeId ? { nodeId } : {}),
          ...(reason ? { reason } : {}),
        }),
      },
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to rollback session");
    }
    return (await res.json()) as RollbackResponse;
  }

  // ──────────────────────────────────────────────
  // 可观测性（AgentLoop 观测面板）
  // ──────────────────────────────────────────────

  /** GET /api/observability/traces — 列出全部 trace 日志文件 */
  async listTraces(): Promise<TraceFileMeta[]> {
    const res = await fetch(`${this.baseUrl}/api/observability/traces`);
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to list traces");
    }
    return (await res.json()) as TraceFileMeta[];
  }

  /** GET /api/observability/traces/:date — 指定日期的指标分析 */
  async getTraceAnalysis(
    date: string,
    options?: { includeTest?: boolean },
  ): Promise<TraceAnalysisResponse> {
    const qs = options?.includeTest ? "?includeTest=1" : "";
    const res = await fetch(
      `${this.baseUrl}/api/observability/traces/${encodeURIComponent(date)}${qs}`,
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to get trace analysis");
    }
    return (await res.json()) as TraceAnalysisResponse;
  }

  /** GET /api/observability/traces/:date/callchain — 指定日期的完整调用链 */
  async getCallChains(
    date: string,
    options?: { includeTest?: boolean },
  ): Promise<CallChainResponse> {
    const qs = options?.includeTest ? "?includeTest=1" : "";
    const res = await fetch(
      `${this.baseUrl}/api/observability/traces/${encodeURIComponent(date)}/callchain${qs}`,
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to get call chains");
    }
    return (await res.json()) as CallChainResponse;
  }

  /** GET /api/observability/traces/:date/callchain?sessionId&messageId — 单条消息轮次的调用链（deep-link） */
  async getCallChainForMessage(
    date: string,
    sessionId: string,
    messageId: string,
  ): Promise<CallChainResponse> {
    const params = new URLSearchParams({ sessionId, messageId });
    const res = await fetch(
      `${this.baseUrl}/api/observability/traces/${encodeURIComponent(date)}/callchain?${params.toString()}`,
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to get message call chain");
    }
    return (await res.json()) as CallChainResponse;
  }

  /** GET /api/observability/traces/:date/messages?sessionId — 指定会话的按消息粒度摘要（消息选择器） */
  async getMessageTraces(date: string, sessionId: string): Promise<MessageTracesResponse> {
    const params = new URLSearchParams({ sessionId });
    const res = await fetch(
      `${this.baseUrl}/api/observability/traces/${encodeURIComponent(date)}/messages?${params.toString()}`,
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to get message traces");
    }
    return (await res.json()) as MessageTracesResponse;
  }

  // ──────────────────────────────────────────────
  // 评测模块
  // ──────────────────────────────────────────────

  /** GET /api/eval/overview — 评测报告 / 自优化建议 / 测试集清单 */
  async getEvalOverview(): Promise<EvalOverview> {
    const res = await fetch(`${this.baseUrl}/api/eval/overview`);
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to get eval overview");
    }
    return (await res.json()) as EvalOverview;
  }

  /** GET /api/eval/reports/:date — 评测报告（Markdown） */
  async getEvalReport(date: string): Promise<MarkdownReport> {
    const res = await fetch(
      `${this.baseUrl}/api/eval/reports/${encodeURIComponent(date)}`,
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to get eval report");
    }
    return (await res.json()) as MarkdownReport;
  }

  /** GET /api/eval/optimizations/:date — 自优化建议报告（Markdown） */
  async getOptimizationReport(date: string): Promise<MarkdownReport> {
    const res = await fetch(
      `${this.baseUrl}/api/eval/optimizations/${encodeURIComponent(date)}`,
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to get optimization report");
    }
    return (await res.json()) as MarkdownReport;
  }

  /** GET /api/eval/testsets/:name — 单个测试集原始 JSON */
  async getTestSet(name: string): Promise<unknown> {
    const res = await fetch(
      `${this.baseUrl}/api/eval/testsets/${encodeURIComponent(name)}`,
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to get test set");
    }
    return await res.json();
  }

  /** GET /api/eval/messages/:date?sessionId&messageId — 单条消息评测（trace 指标 + judge 状态） */
  async getMessageEval(
    date: string,
    sessionId: string,
    messageId: string,
  ): Promise<MessageEvalResponse> {
    const params = new URLSearchParams({ sessionId, messageId });
    const res = await fetch(
      `${this.baseUrl}/api/eval/messages/${encodeURIComponent(date)}?${params.toString()}`,
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to get message eval");
    }
    return (await res.json()) as MessageEvalResponse;
  }

  /**
   * POST /api/eval/reports — 触发生成评测报告（复用 CLI 评测管线）。
   *
   * 服务端为真实 LLM/CPU 工作，耗时较长；成功时返回刷新后的三合一清单。
   */
  async generateEvalReport(
    date?: string,
    options?: { optimize?: boolean },
  ): Promise<EvalOverview & { date: string }> {
    const res = await fetch(`${this.baseUrl}/api/eval/reports`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date, optimize: options?.optimize === true }),
    });
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to generate eval report");
    }
    return (await res.json()) as EvalOverview & { date: string };
  }

  // ──────────────────────────────────────────────
  // 插件管理与市场（/api/plugins）
  // ──────────────────────────────────────────────

  /** GET /api/plugins — 已装插件列表 */
  async listPlugins(): Promise<PluginsListResponse> {
    const res = await fetch(`${this.baseUrl}/api/plugins`, { headers: { Accept: "application/json" } });
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to list plugins");
    }
    return (await res.json()) as PluginsListResponse;
  }

  /** POST /api/plugins/install — 本地源安装（目录或 .tgz 路径） */
  async installPluginFromSource(source: string): Promise<PluginMutationResult> {
    const res = await fetch(`${this.baseUrl}/api/plugins/install`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source }),
    });
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to install plugin");
    }
    return (await res.json()) as PluginMutationResult;
  }

  /** POST /api/plugins/install — 市场安装（`{marketName, marketVersion?}`，spec 由服务端从 catalog 策展解析，marketVersion 缺省 = latest） */
  async installPluginFromMarket(name: string, version?: string): Promise<PluginMutationResult> {
    const res = await fetch(`${this.baseUrl}/api/plugins/install`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ marketName: name, ...(version ? { marketVersion: version } : {}) }),
    });
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to install market plugin");
    }
    return (await res.json()) as PluginMutationResult;
  }

  /** POST /api/plugins/:id/enable|disable — 启停插件 */
  async setPluginEnabled(id: string, enabled: boolean): Promise<PluginMutationResult> {
    const res = await fetch(
      `${this.baseUrl}/api/plugins/${encodeURIComponent(id)}/${enabled ? "enable" : "disable"}`,
      { method: "POST" },
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to toggle plugin");
    }
    return (await res.json()) as PluginMutationResult;
  }

  /** DELETE /api/plugins/:id — 卸载插件 */
  async uninstallPlugin(id: string): Promise<PluginMutationResult> {
    const res = await fetch(`${this.baseUrl}/api/plugins/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to uninstall plugin");
    }
    return (await res.json()) as PluginMutationResult;
  }

  /** GET /api/plugins/market — 市场目录（服务端搜索分页） */
  async getMarketCatalog(query: MarketQuery = {}): Promise<MarketCatalogResponse> {
    const params = new URLSearchParams();
    if (query.q) params.set("q", query.q);
    if (query.category) params.set("category", query.category);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    if (query.offset !== undefined) params.set("offset", String(query.offset));
    const qs = params.toString();
    const res = await fetch(`${this.baseUrl}/api/plugins/market${qs ? `?${qs}` : ""}`, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw await this.toApiError(res, "Failed to load market catalog");
    }
    return (await res.json()) as MarketCatalogResponse;
  }


  // ──────────────────────────────────────────────
  // SSE 解析
  // ──────────────────────────────────────────────

  /**
   * 解析单个 SSE 帧（event: xxx\ndata: {...}）。
   */
  private parseSSEChunk(chunk: string): AgentEvent | null {
    const lines = chunk.split("\n").map((l) => l.trimEnd()).filter(Boolean);
    if (lines.length === 0) return null;

    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
      // "event:" 行不需要单独解析——data JSON 中已包含 type
    }

    if (dataLines.length === 0) return null;

    try {
      return JSON.parse(dataLines.join("\n")) as AgentEvent;
    } catch {
      return null;
    }
  }

  /** 将非 OK 响应转换为 ApiError */
  private async toApiError(res: Response, fallback: string): Promise<ApiError> {
    let message = fallback;
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: { message?: string; code?: string } };
      if (body?.error?.message) {
        message = body.error.message;
        code = body.error.code;
      }
    } catch {
      // 非 JSON 响应
    }
    return new ApiError(message, res.status, code);
  }
}

/** 创建默认 API 客户端实例 */
export function createApiClient(baseUrl?: string): ApiClient {
  return new ApiClient(baseUrl);
}
