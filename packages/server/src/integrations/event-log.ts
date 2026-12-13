/**
 * @fengagent/server — 入站事件日志（append-only JSONL + 30 天 TTL）
 *
 * 落点：`<dataRoot>/integrations/events/<YYYY-MM-DD>.jsonl`（UTC 按天分片）。
 *
 * 为什么不是 SQLite：事件是「留痕 + 手动重放」的冷数据，按天分片可以整文件过期，
 * 也不需要和 sessions.db / agent-tasks.db 抢锁；写入用 O_APPEND，单行 < 64KB 时
 * 追加是原子的。
 *
 * 同一事件 id 会**追加多行**（收到 → 建了任务 / 待审批 → 审批通过）。查询时按 id
 * 折叠成最后一行（后写覆盖先写），这样状态变化不依赖原地更新。
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "@fengagent/shared";
import type { IntegrationEvent } from "./types.ts";

const log = createLogger("integrations-events");

/** 默认 TTL：30 天（与运行历史同口径） */
export const DEFAULT_EVENT_TTL_DAYS = 30;

/** 文件名日期（UTC） */
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

/** 事件日志选项 */
export interface IntegrationEventLogOptions {
  /** 事件目录（默认 `<dataRoot>/integrations/events`） */
  dir: string;
  /** TTL 天数（默认 30；<=0 表示不自动清理） */
  ttlDays?: number;
  /** 时钟（测试注入） */
  now?: () => number;
}

/** 查询过滤 */
export interface IntegrationEventQuery {
  integrationId?: string;
  /** 只看某个事件 id（取最后一行） */
  id?: string;
  limit?: number;
}

/**
 * 事件日志。
 *
 * 所有方法都是同步文件操作：事件量级是「分钟级几条」，异步反而增加竞态。
 */
export class IntegrationEventLog {
  readonly dir: string;
  private readonly ttlDays: number;
  private readonly now: () => number;

  constructor(options: IntegrationEventLogOptions) {
    this.dir = options.dir;
    this.ttlDays = options.ttlDays ?? DEFAULT_EVENT_TTL_DAYS;
    this.now = options.now ?? Date.now;
  }

  /** 确保目录存在（首次写入前调用） */
  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true });
  }

  /** 当天文件路径（UTC） */
  private fileFor(at: number): string {
    return join(this.dir, `${new Date(at).toISOString().slice(0, 10)}.jsonl`);
  }

  /**
   * 追加一条事件（同一 id 的后续状态是新的行）。
   *
   * @param event - 事件
   */
  append(event: IntegrationEvent): void {
    this.ensureDir();
    const at = Date.parse(event.receivedAt);
    const path = this.fileFor(Number.isFinite(at) ? at : this.now());
    appendFileSync(path, `${JSON.stringify(event)}\n`, "utf8");
  }

  /** 现有分片文件（新 → 旧） */
  private dayFiles(): Array<{ date: string; path: string }> {
    if (!existsSync(this.dir)) return [];
    const files: Array<{ date: string; path: string }> = [];
    for (const name of readdirSync(this.dir)) {
      const matched = DAY_FILE.exec(name);
      if (!matched) continue;
      files.push({ date: matched[1]!, path: join(this.dir, name) });
    }
    files.sort((a, b) => b.date.localeCompare(a.date));
    return files;
  }

  /** 读一个分片（坏行跳过：一行坏了不能拖垮整个事件流） */
  private readFile(path: string): IntegrationEvent[] {
    const events: IntegrationEvent[] = [];
    let body: string;
    try {
      body = readFileSync(path, "utf8");
    } catch {
      return events;
    }
    for (const line of body.split(/\r?\n/)) {
      if (line.trim() === "") continue;
      try {
        const parsed = JSON.parse(line) as IntegrationEvent;
        if (typeof parsed.id === "string" && typeof parsed.receivedAt === "string") {
          events.push(parsed);
        }
      } catch {
        // 坏行（进程被杀时可能写了半行）：跳过
      }
    }
    return events;
  }

  /**
   * 查询事件（按 id 折叠，最后一行胜出；时间倒序）。
   *
   * @param query - 过滤条件
   * @returns 事件数组
   */
  query(query: IntegrationEventQuery = {}): IntegrationEvent[] {
    const limit = Math.max(1, Math.min(1_000, query.limit ?? 100));
    const latest = new Map<string, IntegrationEvent>();
    for (const file of this.dayFiles()) {
      // 文件内同一 id 可能多行：同一文件按行序后者覆盖
      for (const event of this.readFile(file.path)) {
        if (query.integrationId !== undefined && event.integrationId !== query.integrationId) {
          continue;
        }
        if (query.id !== undefined && event.id !== query.id) continue;
        latest.set(event.id, event);
      }
      // 已经够 limit 且更旧的文件不可能再进结果（文件按天倒序）
      if (latest.size >= limit * 4 && query.id === undefined) break;
    }
    return [...latest.values()]
      .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt))
      .slice(0, limit);
  }

  /** 最近一条事件时间（ISO；无事件返回 undefined） */
  lastEventAt(): string | undefined {
    return this.query({ limit: 1 })[0]?.receivedAt;
  }

  /** 启动去重用：TTL 窗口内所有事件的幂等键 */
  idempotencyKeys(): Set<string> {
    const keys = new Set<string>();
    for (const file of this.dayFiles()) {
      for (const event of this.readFile(file.path)) {
        if (event.idempotencyKey !== "") keys.add(event.idempotencyKey);
      }
    }
    return keys;
  }

  /**
   * 清理过期分片（保留今天与之前 ttlDays 天）。
   *
   * @returns 删除的文件名
   */
  purgeExpired(): string[] {
    if (this.ttlDays <= 0) return [];
    const cutoff = new Date(this.now() - this.ttlDays * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    const removed: string[] = [];
    for (const file of this.dayFiles()) {
      if (file.date >= cutoff) continue;
      try {
        rmSync(file.path, { force: true });
        removed.push(file.path);
      } catch (err) {
        log.warn("purge", `删除过期事件分片失败 ${file.path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return removed;
  }
}
