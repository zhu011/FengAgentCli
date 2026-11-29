/**
 * @fengagent/shared — 运行历史保留策略（P3-3）测试
 *
 * 口径：默认 30 天 + 自动清理开；`0/off/forever` = 永久保留；非法值回退默认；
 * `FENG_RUN_HISTORY_AUTO_CLEAN=off` 只关自动巡检（手动清理仍可用）。
 */

import { describe, expect, test } from "bun:test";
import {
  RUN_HISTORY_DEFAULTS,
  resolveRunHistoryPolicy,
  runHistoryCutoff,
} from "../run-history-env.ts";

const DAY = 24 * 60 * 60 * 1000;

describe("运行历史保留策略 — 环境变量", () => {
  test("缺省：30 天 + 自动清理开", () => {
    const policy = resolveRunHistoryPolicy({});
    expect(policy.ttlDays).toBe(RUN_HISTORY_DEFAULTS.ttlDays);
    expect(policy.ttlDays).toBe(30);
    expect(policy.ttlMs).toBe(30 * DAY);
    expect(policy.keepForever).toBe(false);
    expect(policy.autoClean).toBe(true);
  });

  test("可配天数；非法值回退默认", () => {
    expect(resolveRunHistoryPolicy({ FENG_RUN_HISTORY_TTL_DAYS: "7" }).ttlDays).toBe(7);
    expect(resolveRunHistoryPolicy({ FENG_RUN_HISTORY_TTL_DAYS: " 3 " }).ttlDays).toBe(3);
    expect(resolveRunHistoryPolicy({ FENG_RUN_HISTORY_TTL_DAYS: "abc" }).ttlDays).toBe(30);
    expect(resolveRunHistoryPolicy({ FENG_RUN_HISTORY_TTL_DAYS: "-5" }).ttlDays).toBe(30);
  });

  test("0 / off / forever = 永久保留", () => {
    for (const raw of ["0", "off", "forever", "never", " OFF "]) {
      const policy = resolveRunHistoryPolicy({ FENG_RUN_HISTORY_TTL_DAYS: raw });
      expect(policy.keepForever).toBe(true);
      expect(policy.ttlDays).toBe(0);
      expect(policy.ttlMs).toBe(0);
    }
  });

  test("自动清理开关：off/0/false/no 关，手动清理不受影响（策略里没有手动开关）", () => {
    for (const raw of ["off", "0", "false", "no", " OFF "]) {
      expect(resolveRunHistoryPolicy({ FENG_RUN_HISTORY_AUTO_CLEAN: raw }).autoClean).toBe(false);
    }
    expect(resolveRunHistoryPolicy({ FENG_RUN_HISTORY_AUTO_CLEAN: "on" }).autoClean).toBe(true);
  });

  test("cut-off：TTL 天数换算；永久保留时没有 cut-off", () => {
    const policy = resolveRunHistoryPolicy({ FENG_RUN_HISTORY_TTL_DAYS: "7" });
    expect(runHistoryCutoff(policy, 1_000 * DAY)).toBe(993 * DAY);
    const forever = resolveRunHistoryPolicy({ FENG_RUN_HISTORY_TTL_DAYS: "0" });
    expect(runHistoryCutoff(forever, 1_000 * DAY)).toBeNull();
  });
});
