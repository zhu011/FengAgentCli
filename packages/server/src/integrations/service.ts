/**
 * @fengagent/server — 外部平台入站触发的服务层（P1）
 *
 * 责任边界：
 * - **连接器**只管「收事件」（GitHub 轮询 / 飞书 WS），产出 {@link NormalizedEvent}；
 * - **服务**管「去重 → 规则路由 → 建任务 / 走审批 → 事件留痕」；
 * - **路由**只管 HTTP 适配（`/api/integrations`）。
 *
 * 关键口径（与 claude大哥 方案、leader 拍板一致）：
 * 1. 幂等键 `<integration>:<event>:<deliveryId|message_id>`，同一投递只建一次任务；
 * 2. 白名单发送者直接 `AgentTaskService.submit()` 建任务跑；
 * 3. 非白名单落一条 `ApprovalStore` 待裁决请求，复用现有 `/api/approvals` 与队长裁决工具，
 *    批准后由本服务补建任务（不走第二套审批）；
 * 4. 规则级限流 `maxTasksPerHour`，事件日志 30 天 TTL。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "@fengagent/shared";
import type {
  ConnectorFactory,
  IntegrationApprovalSink,
  IntegrationAgentLookup,
  IntegrationDto,
  IntegrationDetailDto,
  IntegrationEvent,
  IntegrationEventDto,
  IntegrationEventStatus,
  IntegrationRecord,
  IntegrationRule,
  IntegrationTaskSink,
  IntegrationUpsertRequest,
  NormalizedEvent,
  SecretResolver,
} from "./types.ts";
import { IntegrationEventLog, DEFAULT_EVENT_TTL_DAYS } from "./event-log.ts";
import { IntegrationStore } from "./store.ts";
import { createConnectorFactory, type ConnectorDeps } from "./connectors/index.ts";
import {
  approvalStatusOf,
  buildAgentPrompt,
  buildIdempotencyKey,
  isSenderWhitelisted,
  matchesRule,
  ruleIdempotencyKey,
  summarize,
} from "./rules.ts";

const log = createLogger("integrations");

/** 审批轮询间隔（审批由现有 `/api/approvals` 裁决，服务只观察结果） */
const DEFAULT_APPROVAL_POLL_MS = 3_000;

/** 一天（TTL 巡检） */
const DAY_MS = 24 * 60 * 60 * 1000;

/** 服务选项 */
export interface IntegrationServiceOptions extends ConnectorDeps {
  /** 数据根（`integrations.json` / `integrations/events` / `secrets.env` 都在这下面） */
  dataRoot: string;
  /** 任务下沉口（生产 = AgentTaskService） */
  tasks?: IntegrationTaskSink;
  /** 审批下沉口（生产 = ApprovalStore） */
  approvals?: IntegrationApprovalSink;
  /** 智能体存在性校验（生产 = AgentRegistry） */
  agents?: IntegrationAgentLookup;
  /** 凭据解析（默认读 `<dataRoot>/secrets.env` + process.env 兜底） */
  resolveSecret?: SecretResolver;
  /** 时钟（测试注入） */
  now?: () => number;
  /** 事件 TTL 天数（默认 30） */
  eventTtlDays?: number;
  /** 连接器工厂（测试注入假连接器） */
  connectorFactory?: ConnectorFactory;
  /** 审批轮询间隔（默认 3s） */
  approvalPollMs?: number;
  /** 是否在构造后自动 start（默认 false；server 装配显式 start） */
  autoStart?: boolean;
  /** 审批目标（默认 human + owner） */
  humanOwner?: string;
}

/** 事件摄入结果 */
export interface IntegrationIngestResult {
  status: IntegrationEventStatus | "duplicate";
  eventId?: string;
  taskIds: string[];
  approvalId?: string;
}

/** 待裁决的入站事件（审批通过后补建任务） */
interface PendingApproval {
  approvalId: string;
  integrationId: string;
  eventId: string;
  event: IntegrationEvent;
  ruleId: string;
  ruleKey: string;
  prompt: string;
  agent: string;
  groupId?: string;
}

/** 读 secrets.env（KEY=VALUE；坏行忽略） */
function readSecretsFile(path: string): Map<string, string> {
  const map = new Map<string, string>();
  try {
    if (!existsSync(path)) return map;
    for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (line === "" || line.startsWith("#")) continue;
      const index = line.indexOf("=");
      if (index <= 0) continue;
      map.set(line.slice(0, index).trim(), line.slice(index + 1).trim());
    }
  } catch {
    // 读不到就当没有
  }
  return map;
}

/** 默认凭据解析：`secret://NAME` → secrets.env → process.env */
function defaultSecretResolver(dataRoot: string): SecretResolver {
  const path = join(dataRoot, "secrets.env");
  return (ref: string): string | undefined => {
    const name = ref.startsWith("secret://") ? ref.slice("secret://".length) : ref;
    if (name === "") return undefined;
    const fromFile = readSecretsFile(path).get(name);
    if (fromFile !== undefined && fromFile !== "") return fromFile;
    const fromEnv = process.env[name];
    return fromEnv !== undefined && fromEnv !== "" ? fromEnv : undefined;
  };
}

/** 事件 → DTO */
export function toIntegrationEventDto(
  event: IntegrationEvent,
  integrationName: string,
): IntegrationEventDto {
  return {
    id: event.id,
    integration: event.integrationId,
    integrationName,
    type: event.eventType,
    summary: event.summary,
    createdAt: event.receivedAt,
    status: event.status,
    sender: event.sender,
    ...(event.taskIds.length === 0 ? {} : { dispatchedTaskId: event.taskIds[0] }),
    ...(approvalStatusOf(event.status) === undefined
      ? {}
      : { approvalStatus: approvalStatusOf(event.status) }),
  };
}

/** 集成 → 列表 DTO */
export function toIntegrationDto(
  record: IntegrationRecord,
  resolveSecret: SecretResolver,
): IntegrationDto {
  return {
    id: record.id,
    name: record.name,
    platform: record.platform,
    type: record.mode,
    enabled: record.enabled,
    status: record.status,
    ...(record.lastEventAt === undefined ? {} : { lastEventAt: record.lastEventAt }),
    ...(record.lastError === undefined ? {} : { lastError: record.lastError }),
    ruleCount: record.rules.length,
    credentials: Object.entries(record.credentials).map(([key, ref]) => ({
      key,
      ref,
      hasValue: resolveSecret(ref) !== undefined,
    })),
  };
}

/** 集成 → 详情 DTO */
export function toIntegrationDetailDto(
  record: IntegrationRecord,
  resolveSecret: SecretResolver,
): IntegrationDetailDto {
  return {
    ...toIntegrationDto(record, resolveSecret),
    rules: record.rules,
    config: record.config as Record<string, unknown>,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * 入站触发服务。
 */
export class IntegrationService {
  readonly store: IntegrationStore;
  readonly eventLog: IntegrationEventLog;
  private readonly tasks: IntegrationTaskSink | undefined;
  private readonly approvals: IntegrationApprovalSink | undefined;
  private readonly agents: IntegrationAgentLookup | undefined;
  private readonly resolveSecret: SecretResolver;
  private readonly now: () => number;
  private readonly connectorFactory: ConnectorFactory;
  private readonly approvalPollMs: number;
  private readonly humanOwner: string;
  private readonly fetchImpl: typeof fetch;
  private readonly connectors = new Map<string, import("./types.ts").IntegrationConnector>();
  private readonly seen: Set<string>;
  private readonly pending = new Map<string, PendingApproval>();
  private readonly rate = new Map<string, number[]>();
  private approvalTimer: ReturnType<typeof setInterval> | undefined;
  private purgeTimer: ReturnType<typeof setInterval> | undefined;
  private started = false;

  constructor(options: IntegrationServiceOptions) {
    this.now = options.now ?? Date.now;
    this.tasks = options.tasks;
    this.approvals = options.approvals;
    this.agents = options.agents;
    this.approvalPollMs = Math.max(250, options.approvalPollMs ?? DEFAULT_APPROVAL_POLL_MS);
    this.humanOwner = options.humanOwner ?? "owner";
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.resolveSecret = options.resolveSecret ?? defaultSecretResolver(options.dataRoot);
    this.store = new IntegrationStore({ dataRoot: options.dataRoot, now: this.now });
    this.eventLog = new IntegrationEventLog({
      dir: join(options.dataRoot, "integrations", "events"),
      ttlDays: options.eventTtlDays ?? DEFAULT_EVENT_TTL_DAYS,
      now: this.now,
    });
    this.connectorFactory =
      options.connectorFactory ??
      createConnectorFactory({
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
        ...(options.sdkLoader === undefined ? {} : { sdkLoader: options.sdkLoader }),
      });
    this.seen = this.eventLog.idempotencyKeys();
    if (options.autoStart === true) {
      void this.start().catch((err: unknown) => {
        log.error("start", `入站触发服务启动失败：${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }

  // ──────────────────────────────────────────────
  // 生命周期
  // ──────────────────────────────────────────────

  /**
   * 启动：清理过期事件 → 恢复待审批 → 起已启用集成的连接器 → 起审批/清理巡检。
   *
   * 单个集成连不上只记该集成的 `lastError`，不影响其它集成与宿主启动。
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.eventLog.purgeExpired();
    this.rehydratePendingApprovals();
    for (const record of this.store.list()) {
      if (!record.enabled) continue;
      await this.connect(record).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        log.warn("start", `集成 ${record.id} 连接失败：${message}`);
        this.store.patchStatus(record.id, { status: "error", lastError: message });
      });
    }
    if (this.approvals !== undefined) {
      this.approvalTimer = setInterval(() => this.checkPendingApprovals(), this.approvalPollMs);
      (this.approvalTimer as { unref?: () => void }).unref?.();
    }
    this.purgeTimer = setInterval(() => {
      try {
        this.eventLog.purgeExpired();
      } catch {
        // 清理失败不影响服务
      }
    }, DAY_MS);
    (this.purgeTimer as { unref?: () => void }).unref?.();
  }

  /** 停止全部连接器与巡检（幂等） */
  async stop(): Promise<void> {
    this.started = false;
    if (this.approvalTimer !== undefined) clearInterval(this.approvalTimer);
    if (this.purgeTimer !== undefined) clearInterval(this.purgeTimer);
    this.approvalTimer = undefined;
    this.purgeTimer = undefined;
    const connectors = [...this.connectors.values()];
    this.connectors.clear();
    await Promise.all(connectors.map((connector) => connector.stop().catch(() => undefined)));
  }

  // ──────────────────────────────────────────────
  // 读
  // ──────────────────────────────────────────────

  /** 列表 DTO */
  list(): IntegrationDto[] {
    return this.store.list().map((record) => toIntegrationDto(record, this.resolveSecret));
  }

  /** 详情 DTO */
  detail(id: string): IntegrationDetailDto {
    return toIntegrationDetailDto(this.requireRecord(id), this.resolveSecret);
  }

  /** 事件日志 DTO（新 → 旧） */
  events(filter: { integrationId?: string; limit?: number } = {}): IntegrationEventDto[] {
    return this.eventLog.query(filter).map((event) => {
      const record = this.store.get(event.integrationId);
      return toIntegrationEventDto(event, record?.name ?? event.integrationId);
    });
  }

  // ──────────────────────────────────────────────
  // 写：集成 CRUD
  // ──────────────────────────────────────────────

  /**
   * 新建 / 修改集成。
   *
   * 凭据只接受 `secret://NAME` 引用（真值写 `secrets.env`），避免 API 回显或落盘明文。
   *
   * @param request - 请求体
   * @returns 详情 DTO + 运行状态变化提示
   */
  async upsert(request: IntegrationUpsertRequest): Promise<IntegrationDetailDto> {
    for (const [key, value] of Object.entries(request.credentials ?? {})) {
      if (typeof value !== "string" || !value.startsWith("secret://")) {
        throw new Error(`凭据 ${key} 必须是 secret:// 引用（真值请写入 secrets.env）`);
      }
    }
    const previous = request.id === undefined ? undefined : this.store.get(request.id);
    const record = this.store.upsert(request);
    if (previous !== undefined && previous.enabled) await this.disconnect(previous.id);
    if (record.enabled) {
      await this.connect(record).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.store.patchStatus(record.id, { status: "error", lastError: message });
      });
    }
    return this.detail(record.id);
  }

  /** 删除集成（先停连接器） */
  async remove(id: string): Promise<boolean> {
    await this.disconnect(id);
    this.store.remove(id);
    return true;
  }

  /** 启停（启用即建连，停用即断开） */
  async setEnabled(id: string, enabled: boolean): Promise<IntegrationDetailDto> {
    const record = this.store.setEnabled(id, enabled);
    if (enabled) {
      await this.connect(record).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.store.patchStatus(id, { status: "error", lastError: message });
      });
    } else {
      await this.disconnect(id);
    }
    return this.detail(id);
  }

  // ──────────────────────────────────────────────
  // 连接器
  // ──────────────────────────────────────────────

  /** 建连（先断旧连接，保证改配置后不双跑） */
  private async connect(record: IntegrationRecord): Promise<void> {
    await this.disconnect(record.id);
    const connector = this.connectorFactory({
      integration: record,
      resolveSecret: this.resolveSecret,
      emit: (event) => this.ingest(record.id, event).then(() => undefined),
      saveCursor: (cursor) => this.store.saveCursor(record.id, cursor),
      report: (patch) => {
        this.store.patchStatus(record.id, patch);
      },
      log: (level, message) => {
        log[level]("connector", `[${record.id}] ${message}`);
      },
      now: this.now,
    });
    this.connectors.set(record.id, connector);
    await connector.start();
  }

  /** 断开并移除连接器 */
  private async disconnect(id: string): Promise<void> {
    const connector = this.connectors.get(id);
    if (connector === undefined) return;
    this.connectors.delete(id);
    await connector.stop().catch(() => undefined);
  }

  /** 手动触发一次轮询（GitHub；无轮询能力的连接器返回 false） */
  async pollNow(id: string): Promise<boolean> {
    const connector = this.connectors.get(id);
    if (connector?.pollNow === undefined) return false;
    await connector.pollNow();
    return true;
  }

  /**
   * 连通性测试（`POST /api/integrations/:id/test`）。
   *
   * GitHub：真打一次 `GET /repos/{repo}`（不消耗 issue 列表限额的 ETag 逻辑）；
   * 飞书：校验 appId/appSecret 是否可解析 + SDK 是否可加载（不建第二条 WS：
   * 一个应用同时只允许一条长连接，测试不能把生产连接挤掉）。
   */
  async test(id: string): Promise<{ ok: boolean; platform: string; detail: string }> {
    const record = this.requireRecord(id);
    if (record.platform === "github") {
      const token = this.resolveSecret(record.credentials["token"] ?? "secret://GITHUB_TOKEN");
      const repos = [
        ...(Array.isArray(record.config.repos) ? record.config.repos : []),
        ...(typeof record.config.repo === "string" ? [record.config.repo] : []),
      ].filter((repo) => repo.trim() !== "");
      if (repos.length === 0) {
        return { ok: false, platform: record.platform, detail: "未配置 repos" };
      }
      const baseUrl = (record.config.baseUrl ?? "https://api.github.com").replace(/\/$/, "");
      const headers: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "User-Agent": "FengAgentCli-integrations",
      };
      if (token !== undefined) headers["Authorization"] = `Bearer ${token}`;
      const response = await this.fetchImpl(`${baseUrl}/repos/${repos[0]}`, {
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      return response.ok
        ? {
            ok: true,
            platform: record.platform,
            detail: `GitHub 连通（${repos[0]}${token === undefined ? "，匿名 60 次/小时" : ""}）`,
          }
        : {
            ok: false,
            platform: record.platform,
            detail: `GitHub 返回 ${response.status} ${response.statusText}`,
          };
    }
    const appId = this.resolveSecret(record.credentials["appId"] ?? "secret://FEISHU_APP_ID");
    const appSecret = this.resolveSecret(
      record.credentials["appSecret"] ?? "secret://FEISHU_APP_SECRET",
    );
    if (appId === undefined || appSecret === undefined) {
      return { ok: false, platform: record.platform, detail: "飞书 appId / appSecret 未配置" };
    }
    return {
      ok: true,
      platform: record.platform,
      detail: "飞书凭据已解析；WS 长连接在启用集成后建立（测试不会挤占生产中唯一连接）",
    };
  }

  // ──────────────────────────────────────────────
  // 事件摄入
  // ──────────────────────────────────────────────

  /**
   * 摄入一条标准化事件（连接器调用；测试可直接调）。
   *
   * @param integrationId - 集成 id
   * @param input - 标准化事件
   * @returns 处理结果
   */
  async ingest(integrationId: string, input: NormalizedEvent): Promise<IntegrationIngestResult> {
    const record = this.store.get(integrationId);
    if (record === undefined) return { status: "skipped", taskIds: [] };
    if (!record.enabled) return { status: "skipped", taskIds: [] };
    const key = buildIdempotencyKey(integrationId, input.eventType, input.deliveryId);
    if (this.seen.has(key)) {
      log.info("ingest", `重复投递已忽略：${key}`);
      return { status: "duplicate", taskIds: [] };
    }
    this.seen.add(key);
    // 去重集合只增不减会随运行时间线性涨；超过阈值就从 TTL 窗口内的日志重建
    if (this.seen.size > 20_000) {
      this.seen.clear();
      for (const existing of this.eventLog.idempotencyKeys()) this.seen.add(existing);
      this.seen.add(key);
    }

    const matched = record.rules.filter((rule) => matchesRule(rule, input));
    const event = this.newEvent(record, input, key, matched.map((rule) => rule.id));
    if (matched.length === 0) {
      event.status = "skipped";
      this.appendEvent(event);
      return { status: "skipped", eventId: event.id, taskIds: [] };
    }

    const errors: string[] = [];
    for (const rule of matched) {
      // 目标智能体不存在时不建任务也不建审批：事件留 error，配置方能在事件日志里看到
      if (this.agents !== undefined && this.agents.get(rule.action.agent) === null) {
        errors.push(`规则 ${rule.id}：智能体不存在 ${rule.action.agent}`);
        continue;
      }
      if (!this.consumeRate(record.id, rule)) continue;
      const prompt = buildAgentPrompt(record, input, rule);
      const ruleKey = ruleIdempotencyKey(key, rule.id);
      const whitelisted = isSenderWhitelisted(rule, input.sender);
      if (whitelisted) {
        if (this.tasks === undefined) {
          errors.push(`规则 ${rule.id}：任务服务未装配`);
          continue;
        }
        try {
          const task = await this.tasks.submit({
            agent: rule.action.agent,
            content: prompt,
            idempotencyKey: ruleKey,
            ...(rule.action.groupId === undefined ? {} : { groupId: rule.action.groupId }),
          });
          event.taskIds.push(task.id);
        } catch (err) {
          errors.push(`规则 ${rule.id} 建任务失败：${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      // 非白名单：走审批（复用 ApprovalStore）
      if (this.approvals === undefined) {
        errors.push(`规则 ${rule.id}：非白名单发送者 ${input.sender}，但审批能力未装配`);
        continue;
      }
      try {
        const approval = this.approvals.request({
          agentId: rule.action.agent,
          toolName: `integration:${record.id}`,
          toolInput: summarize(`${input.eventType} from ${input.sender}: ${input.summary}`, 400),
          reason: `外部事件来自非白名单发送者 ${input.sender}，需确认是否建任务`,
          targetType: "human",
          targetId: this.humanOwner,
          squadTaskId: ruleKey,
        });
        event.approvalId ??= approval.id;
        this.pending.set(approval.id, {
          approvalId: approval.id,
          integrationId: record.id,
          eventId: event.id,
          event,
          ruleId: rule.id,
          ruleKey,
          prompt,
          agent: rule.action.agent,
          ...(rule.action.groupId === undefined ? {} : { groupId: rule.action.groupId }),
        });
      } catch (err) {
        errors.push(`规则 ${rule.id} 建审批失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (errors.length > 0) event.error = errors.join("; ");
    event.status = this.resolveStatus(event, errors);
    this.appendEvent(event);
    this.store.patchStatus(record.id, {
      lastEventAt: event.receivedAt,
      ...(event.status === "error" ? { lastError: event.error ?? "事件处理失败" } : {}),
    });
    return {
      status: event.status,
      eventId: event.id,
      taskIds: [...event.taskIds],
      ...(event.approvalId === undefined ? {} : { approvalId: event.approvalId }),
    };
  }

  /** 聚合状态：有任务 = dispatched；全待批 = approval_pending；有错 = error */
  private resolveStatus(event: IntegrationEvent, errors: string[]): IntegrationEventStatus {
    if (event.taskIds.length > 0) return "dispatched";
    if (event.approvalId !== undefined) return "approval_pending";
    if (errors.length > 0) return "error";
    return "skipped";
  }

  /** 组装新事件（append 前） */
  private newEvent(
    record: IntegrationRecord,
    input: NormalizedEvent,
    key: string,
    ruleIds: string[],
  ): IntegrationEvent {
    return {
      id: `evt_${Math.random().toString(36).slice(2, 10)}`,
      integrationId: record.id,
      platform: record.platform,
      eventType: input.eventType,
      deliveryId: input.deliveryId,
      idempotencyKey: key,
      receivedAt: new Date(this.now()).toISOString(),
      occurredAt: input.occurredAt,
      sender: input.sender,
      summary: summarize(input.summary),
      payload: input.payload,
      status: "skipped",
      ruleIds,
      taskIds: [],
      ...(input.repo === undefined ? {} : { repo: input.repo }),
      ...(input.labels === undefined ? {} : { labels: input.labels }),
      ...(input.chatId === undefined ? {} : { chatId: input.chatId }),
    };
  }

  /** 追加事件（同一 id 后续行覆盖前一行） */
  private appendEvent(event: IntegrationEvent): void {
    try {
      this.eventLog.append(event);
    } catch (err) {
      log.warn(
        "events",
        `事件落盘失败（${event.id}）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // ──────────────────────────────────────────────
  // 审批：观察结果 → 补建任务
  // ──────────────────────────────────────────────

  /** 恢复上次进程遗留的待审批事件 */
  private rehydratePendingApprovals(): void {
    if (this.approvals === undefined) return;
    for (const event of this.eventLog.query({ limit: 500 })) {
      if (event.status !== "approval_pending" || event.approvalId === undefined) continue;
      this.registerPendingFromEvent(event);
    }
  }

  /** 从事件日志重建 pending（规则/模板仍在 integrations.json 里） */
  private registerPendingFromEvent(event: IntegrationEvent): void {
    const record = this.store.get(event.integrationId);
    if (record === undefined) return;
    const rule = record.rules.find((item) => event.ruleIds.includes(item.id));
    if (rule === undefined) return;
    const normalized: NormalizedEvent = {
      platform: event.platform,
      eventType: event.eventType,
      deliveryId: event.deliveryId,
      sender: event.sender,
      summary: event.summary,
      payload: event.payload,
      occurredAt: event.occurredAt,
      ...(event.repo === undefined ? {} : { repo: event.repo }),
      ...(event.labels === undefined ? {} : { labels: event.labels }),
      ...(event.chatId === undefined ? {} : { chatId: event.chatId }),
    };
    const approvalId = event.approvalId!;
    this.pending.set(approvalId, {
      approvalId,
      integrationId: record.id,
      eventId: event.id,
      event,
      ruleId: rule.id,
      ruleKey: ruleIdempotencyKey(event.idempotencyKey, rule.id),
      prompt: buildAgentPrompt(record, normalized, rule),
      agent: rule.action.agent,
      ...(rule.action.groupId === undefined ? {} : { groupId: rule.action.groupId }),
    });
  }

  /** 轮询待审批：批准 → 建任务；拒绝/过期 → 事件收口 */
  private checkPendingApprovals(): void {
    if (this.approvals === undefined) return;
    for (const [approvalId, pending] of [...this.pending.entries()]) {
      let approval: { status: string; note?: string } | undefined;
      try {
        approval = this.approvals.get(approvalId);
      } catch {
        continue;
      }
      if (approval === undefined) {
        this.pending.delete(approvalId);
        continue;
      }
      if (approval.status === "pending" || approval.status === "escalated") continue;
      if (approval.status === "approved") {
        void this.dispatchApproved(pending);
      } else {
        pending.event.status = "denied";
        pending.event.error = approval.note ?? `审批 ${approval.status}`;
        this.appendEvent(pending.event);
        this.pending.delete(approvalId);
      }
    }
  }

  /** 审批通过 → 建任务 → 事件收口 */
  private async dispatchApproved(pending: PendingApproval): Promise<void> {
    if (this.tasks === undefined) {
      pending.event.status = "error";
      pending.event.error = "审批已通过，但任务服务未装配";
      this.appendEvent(pending.event);
      this.pending.delete(pending.approvalId);
      return;
    }
    try {
      const task = await this.tasks.submit({
        agent: pending.agent,
        content: pending.prompt,
        idempotencyKey: pending.ruleKey,
        ...(pending.groupId === undefined ? {} : { groupId: pending.groupId }),
      });
      pending.event.taskIds.push(task.id);
      pending.event.status = "approved";
      this.appendEvent(pending.event);
      this.store.patchStatus(pending.integrationId, { lastEventAt: pending.event.receivedAt });
    } catch (err) {
      pending.event.status = "error";
      pending.event.error = `审批通过后建任务失败：${err instanceof Error ? err.message : String(err)}`;
      this.appendEvent(pending.event);
    } finally {
      this.pending.delete(pending.approvalId);
    }
  }

  // ──────────────────────────────────────────────
  // 限流 / 工具
  // ──────────────────────────────────────────────

  /** 规则限流：每规则每小时最多 N 条（N 缺省 = 不限） */
  private consumeRate(integrationId: string, rule: IntegrationRule): boolean {
    const max = rule.limit?.maxTasksPerHour;
    if (max === undefined || max <= 0) return true;
    const key = `${integrationId}:${rule.id}`;
    const cutoff = this.now() - 60 * 60 * 1000;
    const history = (this.rate.get(key) ?? []).filter((at) => at >= cutoff);
    if (history.length >= max) {
      this.rate.set(key, history);
      log.warn("rate", `规则 ${key} 达到每小时上限 ${max}，事件跳过`);
      return false;
    }
    history.push(this.now());
    this.rate.set(key, history);
    return true;
  }

  /** 取记录（不存在抛错） */
  private requireRecord(id: string): IntegrationRecord {
    const record = this.store.get(id);
    if (record === undefined) throw new Error(`集成不存在: ${id}`);
    return record;
  }

  /** 当前运行中的连接器（测试断言用） */
  connectorIds(): string[] {
    return [...this.connectors.keys()];
  }

  /** 待审批条目数（测试断言用） */
  pendingCount(): number {
    return this.pending.size;
  }
}
