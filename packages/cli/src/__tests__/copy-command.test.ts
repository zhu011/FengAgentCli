/**
 * /copy 命令门禁：元数据、帮助信息、参数解析。
 */

import { describe, expect, test } from "bun:test";
import {
  COMMANDS,
  filterCommands,
  getHelpMessage,
  handleCommand,
} from "../commands.ts";

const ctx = { agent: null as never, currentModel: "test" };

describe("/copy 命令", () => {
  test("COMMANDS 注册了 copy 且元数据完整", () => {
    const copy = COMMANDS.find((command) => command.name === "copy");
    expect(copy).toBeDefined();
    expect(copy?.usage).toContain("/copy");
    expect(copy?.category).toBe("导出");
    expect(getHelpMessage()).toContain("/copy");
  });

  test("默认与 last 都复制最后一条回复", () => {
    expect(handleCommand("/copy", ctx)).toEqual({
      handled: true,
      copyRequest: "last",
    });
    expect(handleCommand("/copy last", ctx)).toEqual({
      handled: true,
      copyRequest: "last",
    });
  });

  test("all / input 子命令", () => {
    expect(handleCommand("/copy all", ctx).copyRequest).toBe("all");
    expect(handleCommand("/copy input", ctx).copyRequest).toBe("input");
  });

  test("未知子命令给出用法且不触发复制", () => {
    const result = handleCommand("/copy foo", ctx);
    expect(result.handled).toBe(true);
    expect(result.copyRequest).toBeUndefined();
    expect(result.message).toContain("用法");
  });

  test("补全列表能搜到 copy", () => {
    expect(filterCommands("/cop").some((c) => c.name === "copy")).toBe(true);
    expect(
      filterCommands("/剪贴板").some((c) => c.name === "copy"),
    ).toBe(true);
  });
});
