/**
 * @fengagent/agent — 运行历史保留与清理（P3-3）
 *
 * owner 拍板：运行历史默认保留 N 天（`FENG_RUN_HISTORY_TTL_DAYS`，默认 30）+ 手动
 * 清理开关。本模块只做**写侧的删除**，读侧仍是 `RunIndex` 的三路 UNION —— 删完之后
 * 列表自然看不到，不需要额外的墓碑表。
 *
 * 清理口径（与 `RunIndex` 的归属规则保持一致）：
 *
 * | 来源 | 删什么 | 默认清？ | 为什么 |
 * |---|---|---|---|
 * | `dispatch` | `agent_tasks` + `agent_task_events`（仅终态） | ✅ | 派单历史属于 agent 自己的运行记录 |
 * | `session` | `sessions` + `messages`（跳过 `running`） | ✅ | 会话是 agent 的运行历史 |
 * | `group` | `group_messages`（仅 runtime 发言） | ❌ 显式 `kinds` 才清 | 群消息是**群**的共同历史，删了会给别的成员留下断档 |
 *
 * 安全边界：
 * - **只删终态**：派单停在 `created/claimed/dispatched/running` 一律不动（租约/重试中）；
 *   会话 `status=running` 不删（可能正在用）。
 * - **只删早于 cut-off 的**：时间取 `COALESCE(finished_at/updated_at, created_at)`，
 *   缺列/缺表一律降级为 0，不因为老库结构差异把清理整体搞挂。
 * - **`dryRun` 只数不删**：手动清理入口先给用户看「会删多少」，确认后再真删。
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RunKind } from "./run-index.ts";

/** 终态派单（只有这些状态允许被清理） */
const CLEANABLE_TASK_STATUSES = ["replied", "failed", "cancelled", "expired"] as const;

/** 默认清理来源：群消息不默认删（见文件头说明） */
export const DEFAULT_CLEANUP_KINDS: readonly RunKind[] = ["dispatch", "session"];

/** 构造选项 */
export interface RunRetentionOptions {
  /** 数据根（三个库默认都在它下面） */
  dataRoot: string;
  /** 覆盖三个库路径（测试用） */
  sessionsDb?: string;
  tasksDb?: string;
  groupsDb?: string;
  now?: () => number;
}

/** 一次清理的入参 */
export interface RunCleanupInput {
  /** 只清某个智能体的历史（缺省 = 全部智能体） */
  agentId?: string;
  /**
   * 该智能体绑定的 runtime（可选）：老派单没有 `agent_id` 列时按 runtime 归属，
   * 与 `RunIndex` 的向后兼容规则同口径。
   */
  runtime?: string | null;
  /** 早于这个时间点的删（epoch ms；缺省由调用方按 TTL 算） */
  before: number;
  /** 只统计不删（手动清理的「预演」） */
  dryRun?: boolean;
  /** 要清的来源（默认 `dispatch` + `session`；`group` 需显式传） */
  kinds?: RunKind[];
}

/** 各来源的条数 */
export interface RunCleanupCounts {
  /** 派单任务 */
  dispatch: number;
  /** 派单事件 */
  events: number;
  /** 会话 */
  session: number;
  /** 会话消息 */
  messages: number;
  /** 群发言（仅显式清 group 时非 0） */
  group: number;
}

/** 一次清理的结果 */
export interface RunCleanupResult {
  /** 真正的 cut-off（epoch ms） */
  cutoff: number;
  dryRun: boolean;
  /** 本次涉及的来源（稳定顺序） */
  kinds: RunKind[];
  /** 命中/删除条数（dryRun 时是「本会删掉」的条数） */
  counts: RunCleanupCounts;
  /** 因非终态/正在跑而跳过的条数 */
  skipped: { dispatch: number; session: number };
}

/**
 * 运行历史清理器。
 *
 * ```ts
 * const retention = new RunRetention({ dataRoot });
 * const preview = retention.cleanup({ agentId: "coder", before, dryRun: true });
 * const result = retention.cleanup({ agentId: "coder", before });
 * ```
 */
export class RunRetention {
  private readonly sessionsPath: string;
  private readonly tasksPath: string;
  private readonly groupsPath: string;
  private readonly now: () => number;

  constructor(options: RunRetentionOptions) {
    this.sessionsPath = options.sessionsDb ?? join(options.dataRoot, "sessions.db");
    this.tasksPath = options.tasksDb ?? join(options.dataRoot, "agent-tasks.db");
    this.groupsPath = options.groupsDb ?? join(options.dataRoot, "groups.db");
    this.now = options.now ?? Date.now;
  }

  /**
   * 按 cut-off 清理一次（默认只清 `dispatch` + `session`）。
   *
   * @param input - 清理范围（agent / before / dryRun / kinds）
   * @returns 命中条数与跳过条数
   */
  cleanup(input: RunCleanupInput): RunCleanupResult {
    const kinds = normalizeKinds(input.kinds);
    const dryRun = input.dryRun === true;
    const cutoff = Math.floor(input.before);
    const counts: RunCleanupCounts = { dispatch: 0, events: 0, session: 0, messages: 0, group: 0 };
    const skipped = { dispatch: 0, session: 0 };

    if (kinds.includes("dispatch")) {
      this.withDb(this.tasksPath, (db) => {
        this.cleanupDispatch(db, input, cutoff, dryRun, counts, skipped);
      });
    }
    if (kinds.includes("session")) {
      this.withDb(this.sessionsPath, (db) => {
        this.cleanupSessions(db, input, cutoff, dryRun, counts, skipped);
      });
    }
    if (kinds.includes("group")) {
      this.withDb(this.groupsPath, (db) => {
        this.cleanupGroups(db, input, cutoff, dryRun, counts);
      });
    }
    return { cutoff, dryRun, kinds, counts, skipped };
  }

  /** 当前时间（可注入，测试用） */
  nowMs(): number {
    return this.now();
  }

  // ──────────────────────────────────────────────
  // 派单
  // ──────────────────────────────────────────────

  private cleanupDispatch(
    db: Database,
    input: RunCleanupInput,
    cutoff: number,
    dryRun: boolean,
    counts: RunCleanupCounts,
    skipped: { dispatch: number; session: number },
  ): void {
    const columns = tableColumns(db, "agent_tasks");
    if (columns.size === 0) return;
    const hasAgent = columns.has("agent_id");

    const where: string[] = [
      `status IN (${CLEANABLE_TASK_STATUSES.map(() => "?").join(", ")})`,
      "COALESCE(finished_at, created_at) < ?",
    ];
    const params: Array<string | number> = [...CLEANABLE_TASK_STATUSES, cutoff];

    if (input.agentId !== undefined && input.agentId !== "") {
      if (!hasAgent) return; // 老库没有归属列：按 agent 清不了，宁可不删
      const runtime = input.runtime ?? null;
      if (runtime !== null && runtime !== "") {
        where.push("(agent_id = ? OR (agent_id IS NULL AND runtime = ?))");
        params.push(input.agentId, runtime);
      } else {
        where.push("agent_id = ?");
        params.push(input.agentId);
      }
    } else {
      // 全局清理只清「有归属」的派单；无 agent_id 的老任务留给按 agent 的兼容路径
      if (!hasAgent) return;
      where.push("agent_id IS NOT NULL");
    }

    const ids = queryIds(db, `SELECT id FROM agent_tasks WHERE ${where.join(" AND ")}`, params);
    counts.dispatch = ids.length;
    // 同口径统计「因为还在跑而没被清」的条数（手动清理的可见性；与是否存在可删记录无关）
    skipped.dispatch = this.countNonTerminal(db, columns, input, cutoff);
    if (ids.length === 0) return;

    if (dryRun) {
      counts.events = this.countEvents(db, ids);
      return;
    }
    const tx = db.transaction(() => {
      counts.events = deleteEvents(db, ids);
      deleteByIds(db, "agent_tasks", ids);
    });
    tx();
  }

  private countNonTerminal(
    db: Database,
    columns: Set<string>,
    input: RunCleanupInput,
    cutoff: number,
  ): number {
    if (!columns.has("agent_id")) return 0;
    const placeholders = CLEANABLE_TASK_STATUSES.map(() => "?").join(", ");
    const where = [`status NOT IN (${placeholders})`, "COALESCE(finished_at, created_at) < ?"];
    const params: Array<string | number> = [...CLEANABLE_TASK_STATUSES, cutoff];
    if (input.agentId !== undefined && input.agentId !== "") {
      const runtime = input.runtime ?? null;
      if (runtime !== null && runtime !== "") {
        where.push("(agent_id = ? OR (agent_id IS NULL AND runtime = ?))");
        params.push(input.agentId, runtime);
      } else {
        where.push("agent_id = ?");
        params.push(input.agentId);
      }
    } else {
      where.push("agent_id IS NOT NULL");
    }
    try {
      const row = db
        .query(`SELECT COUNT(*) AS n FROM agent_tasks WHERE ${where.join(" AND ")}`)
        .get(...params) as { n: number } | null;
      return row?.n ?? 0;
    } catch {
      return 0;
    }
  }

  private countEvents(db: Database, taskIds: string[]): number {
    if (!hasTable(db, "agent_task_events")) return 0;
    let total = 0;
    for (const chunk of chunks(taskIds, 400)) {
      try {
        const row = db
          .query(
            `SELECT COUNT(*) AS n FROM agent_task_events WHERE task_id IN (${chunk
              .map(() => "?")
              .join(", ")})`,
          )
          .get(...chunk) as { n: number } | null;
        total += row?.n ?? 0;
      } catch {
        return total;
      }
    }
    return total;
  }

  // ──────────────────────────────────────────────
  // 会话
  // ──────────────────────────────────────────────

  private cleanupSessions(
    db: Database,
    input: RunCleanupInput,
    cutoff: number,
    dryRun: boolean,
    counts: RunCleanupCounts,
    skipped: { dispatch: number; session: number },
  ): void {
    const columns = tableColumns(db, "sessions");
    if (columns.size === 0) return;
    if (!columns.has("agent_id")) return; // 没有归属列 = 不是 agent 运行历史

    const where: string[] = [
      "agent_id IS NOT NULL",
      "COALESCE(updated_at, created_at) < ?",
      "(status IS NULL OR status <> 'running')",
    ];
    const params: Array<string | number> = [cutoff];
    if (input.agentId !== undefined && input.agentId !== "") {
      where.push("agent_id = ?");
      params.push(input.agentId);
    }

    const ids = queryIds(db, `SELECT id FROM sessions WHERE ${where.join(" AND ")}`, params);
    counts.session = ids.length;

    const skipWhere: string[] = [
      "agent_id IS NOT NULL",
      "COALESCE(updated_at, created_at) < ?",
      "status = 'running'",
    ];
    const skipParams: Array<string | number> = [cutoff];
    if (input.agentId !== undefined && input.agentId !== "") {
      skipWhere.push("agent_id = ?");
      skipParams.push(input.agentId);
    }
    try {
      const row = db
        .query(`SELECT COUNT(*) AS n FROM sessions WHERE ${skipWhere.join(" AND ")}`)
        .get(...skipParams) as { n: number } | null;
      skipped.session = row?.n ?? 0;
    } catch {
      skipped.session = 0;
    }

    if (ids.length === 0) return;

    if (dryRun) {
      counts.messages = this.countMessages(db, ids);
      return;
    }
    const tx = db.transaction(() => {
      counts.messages = 0;
      for (const chunk of chunks(ids, 400)) {
        const placeholders = chunk.map(() => "?").join(", ");
        try {
          const result = db
            .query(`DELETE FROM messages WHERE session_id IN (${placeholders})`)
            .run(...chunk);
          counts.messages += Number(result.changes ?? 0);
        } catch {
          // 老库没有 messages 表：只删会话
        }
      }
      deleteByIds(db, "sessions", ids);
    });
    tx();
  }

  private countMessages(db: Database, sessionIds: string[]): number {
    let total = 0;
    for (const chunk of chunks(sessionIds, 400)) {
      try {
        const row = db
          .query(
            `SELECT COUNT(*) AS n FROM messages WHERE session_id IN (${chunk
              .map(() => "?")
              .join(", ")})`,
          )
          .get(...chunk) as { n: number } | null;
        total += row?.n ?? 0;
      } catch {
        return total;
      }
    }
    return total;
  }

  // ──────────────────────────────────────────────
  // 群聊（显式 opt-in）
  // ──────────────────────────────────────────────

  private cleanupGroups(
    db: Database,
    input: RunCleanupInput,
    cutoff: number,
    dryRun: boolean,
    counts: RunCleanupCounts,
  ): void {
    const columns = tableColumns(db, "group_messages");
    if (columns.size === 0) return;
    const where: string[] = ["from_kind = 'runtime'", "created_at < ?"];
    const params: Array<string | number> = [cutoff];
    if (input.agentId !== undefined && input.agentId !== "") {
      const runtime = input.runtime ?? null;
      if (runtime !== null && runtime !== "") {
        where.push("(from_name = ? OR from_name = ?)");
        params.push(input.agentId, runtime);
      } else {
        where.push("from_name = ?");
        params.push(input.agentId);
      }
    }
    const ids = queryIds(db, `SELECT id FROM group_messages WHERE ${where.join(" AND ")}`, params);
    counts.group = ids.length;
    if (dryRun || ids.length === 0) return;
    const tx = db.transaction(() => {
      deleteByIds(db, "group_messages", ids);
    });
    tx();
  }

  // ──────────────────────────────────────────────
  // 基础设施
  // ──────────────────────────────────────────────

  /** 惰性打开可写库（文件不存在 → 不创建、直接跳过） */
  private withDb(path: string, fn: (db: Database) => void): void {
    if (!existsSync(path)) return;
    let db: Database | null = null;
    try {
      db = new Database(path);
      fn(db);
    } catch {
      // 坏库/锁住：清理是后台动作，不能把服务拖挂
    } finally {
      try {
        db?.close();
      } catch {
        // 已关闭
      }
    }
  }
}

/** 来源去重 + 稳定顺序；空数组回默认（不默认清群聊） */
export function normalizeKinds(kinds: RunKind[] | undefined): RunKind[] {
  const order: RunKind[] = ["dispatch", "session", "group"];
  const input = kinds === undefined || kinds.length === 0 ? DEFAULT_CLEANUP_KINDS : kinds;
  const set = new Set(input);
  return order.filter((kind) => set.has(kind));
}

/** 表字段（表不存在 → 空集合） */
function tableColumns(db: Database, table: string): Set<string> {
  try {
    const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return new Set(rows.map((row) => row.name));
  } catch {
    return new Set();
  }
}

/** 表是否存在 */
function hasTable(db: Database, table: string): boolean {
  try {
    const row = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) as { name: string } | null;
    return row !== null && row !== undefined;
  } catch {
    return false;
  }
}

/** 查 id 列表（失败 → 空） */
function queryIds(db: Database, sql: string, params: Array<string | number>): string[] {
  try {
    const rows = db.query(sql).all(...params) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  } catch {
    return [];
  }
}

/** 按 id 删（分块，避开 SQLite 变量上限） */
function deleteByIds(db: Database, table: string, ids: string[]): number {
  let changes = 0;
  for (const chunk of chunks(ids, 400)) {
    try {
      const result = db
        .query(`DELETE FROM ${table} WHERE id IN (${chunk.map(() => "?").join(", ")})`)
        .run(...chunk);
      changes += Number(result.changes ?? 0);
    } catch {
      // 缺表/缺列：跳过
    }
  }
  return changes;
}

/** 删派单事件，返回删除条数 */
function deleteEvents(db: Database, taskIds: string[]): number {
  if (!hasTable(db, "agent_task_events")) return 0;
  let changes = 0;
  for (const chunk of chunks(taskIds, 400)) {
    try {
      const result = db
        .query(
          `DELETE FROM agent_task_events WHERE task_id IN (${chunk.map(() => "?").join(", ")})`,
        )
        .run(...chunk);
      changes += Number(result.changes ?? 0);
    } catch {
      // 缺表：跳过
    }
  }
  return changes;
}

/** 数组分块 */
function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
}
