/**
 * @fengagent/server — 内部插件条目回归测试（#5 方案 A）
 *
 * 二进制 `Cannot find module '@fengagent/group-plugin'` / `../../dsh-compat/src/plugin.ts`
 * 的根因是这些内部插件当年以字符串 id 交给 runtime 动态 import。这里锁死：
 * 三个内部插件条目必须携带**静态导入**的插件对象（`plugin` 字段），id 只是标识。
 *
 * 真正的端到端验证在 `bun run smoke:binary`（真编译 + `--version` + ACP initialize）；
 * 本测试是提交期的快速哨兵。
 */

import { describe, expect, test } from "bun:test";
import { dshCompatPlugin } from "../../../dsh-compat/src/plugin.ts";
import { dshServicesPlugin } from "../../../dsh-compat/src/services-plugin.ts";
import {
  createGroupPluginEntry,
  DSH_PLUGIN_ENTRIES,
} from "../create-runtime-agent.ts";

/** 内部插件 id 必须是稳定标识，不能是模块路径（路径形式 = 动态 import 回归） */
function expectIdentifierNotPath(id: string): void {
  expect(id.startsWith(".")).toBe(false);
  expect(id.endsWith(".ts")).toBe(false);
  expect(id.includes("\\")).toBe(false);
  expect(id).toMatch(/^@fengagent\/[a-z-]+$/);
}

describe("内部插件条目：静态导入对象（#5）", () => {
  test("dsh 兼容层 tools 面带预解析插件对象", () => {
    expect(DSH_PLUGIN_ENTRIES.compat.plugin).toBe(dshCompatPlugin);
    expectIdentifierNotPath(DSH_PLUGIN_ENTRIES.compat.id);
  });

  test("dsh 兼容层服务面带预解析插件对象", () => {
    expect(DSH_PLUGIN_ENTRIES.services.plugin).toBe(dshServicesPlugin);
    expectIdentifierNotPath(DSH_PLUGIN_ENTRIES.services.id);
  });

  test("群插件条目由工厂产出预解析插件对象", () => {
    const entry = createGroupPluginEntry({ dataRoot: ".fengagent-test" });
    expectIdentifierNotPath(entry.id);
    // groupPlugin(...) 返回函数插件（feng 形状），不再是字符串 id
    expect(typeof entry.plugin).toBe("function");
  });
});
