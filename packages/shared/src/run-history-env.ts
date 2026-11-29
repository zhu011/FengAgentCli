/**
 * @fengagent/shared — 运行历史保留策略的环境开关（P3-3）
 *
 * owner 拍板：运行历史**默认保留 N 天**（可配）+ 手动清理开关。落成两个变量：
 *
 * | 变量 | 默认 | 含义 |
 * |---|---|---|
 * | `FENG_RUN_HISTORY_TTL_DAYS` | `30` | 保留天数；`0` / `off` / `forever` = 永久保留 |
 * | `FENG_RUN_HISTORY_AUTO_CLEAN` | `on` | `off` = 只留手动清理（自动巡检不跑） |
 *
 * 只解析策略，不碰数据库 —— 清理执行在 `@fengagent/agent` 的 `RunRetention`，
 * 这样 CLI / server 两个装配点拿到的口径一致，测试也能直接注入 env。
 */

/** 运行历史保留的默认口径 */
export const RUN_HISTORY_DEFAULTS = {
  /** 默认保留 30 天（owner 的「N 天」按 30 落地，可配） */
  ttlDays: 30,
  /** 默认开自动清理（启动时 + 每 6 小时一次） */
  autoClean: true,
} as const;

/** 自动清理巡检间隔（毫秒；6 小时） */
export const RUN_HISTORY_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** 解析后的保留策略 */
export interface RunHistoryPolicy {
  /** 保留天数（0 = 永久保留） */
  ttlDays: number;
  /** 保留毫秒数（0 = 永久保留） */
  ttlMs: number;
  /** 是否永久保留（TTL 关闭） */
  keepForever: boolean;
  /** 是否允许自动巡检清理（false 时手动 API 仍可用） */
  autoClean: boolean;
}

/** 一天的毫秒数 */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 读取运行历史保留策略（非法值回退默认，不抛错）。
 *
 * @param env - 环境变量（默认 process.env；测试可注入）
 */
export function resolveRunHistoryPolicy(
  env: Record<string, string | undefined> = process.env,
): RunHistoryPolicy {
  const ttlDays = readTtlDays(env.FENG_RUN_HISTORY_TTL_DAYS);
  const autoClean = readAutoClean(env.FENG_RUN_HISTORY_AUTO_CLEAN);
  return {
    ttlDays,
    ttlMs: ttlDays * DAY_MS,
    keepForever: ttlDays === 0,
    autoClean,
  };
}

/**
 * 按策略算「早于它就该清理」的时间点。
 *
 * @param policy - 保留策略
 * @param now - 当前时间（默认 Date.now）
 * @returns epoch ms；永久保留时返回 `null`
 */
export function runHistoryCutoff(
  policy: RunHistoryPolicy,
  now: number = Date.now(),
): number | null {
  if (policy.keepForever) return null;
  return now - policy.ttlMs;
}

/** 读保留天数：缺省/非法回退 30；显式 0/off/forever 表示永久保留 */
function readTtlDays(raw: string | undefined): number {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "") return RUN_HISTORY_DEFAULTS.ttlDays;
  if (value === "0" || value === "off" || value === "forever" || value === "never") return 0;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return RUN_HISTORY_DEFAULTS.ttlDays;
  return Math.floor(parsed);
}

/** 读自动清理开关：缺省开；off/0/false/no 关 */
function readAutoClean(raw: string | undefined): boolean {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "") return RUN_HISTORY_DEFAULTS.autoClean;
  return !(value === "off" || value === "0" || value === "false" || value === "no");
}
