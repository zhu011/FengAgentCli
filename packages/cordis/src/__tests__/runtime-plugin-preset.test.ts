/**
 * @fengagent/cordis — 预解析插件（#5 方案 A）回归测试
 *
 * 背景：`bun build --compile` 打单文件二进制时，`import(String(entry.id))` 的
 * 模块解析发生在运行时，内部插件的相对路径 / workspace 包名不会进产物，
 * 二进制一启动就 `Cannot find module`。
 *
 * 修复：`RuntimePluginEntry.plugin` 允许宿主传静态 import 的插件对象；
 * 有 `plugin` 时 runtime 不再走动态 import，config 仍由 cordis 注入。
 */

import { describe, expect, test } from "bun:test";
import { createRuntime } from "../runtime.ts";

/** 记录 apply 调用与收到的配置 */
function makePresetPlugin(applied: Array<Record<string, unknown>>) {
  return {
    name: "test-preset",
    apply(_ctx: unknown, config: Record<string, unknown> = {}) {
      applied.push(config);
    },
  };
}

describe("RuntimePluginEntry.plugin — 预解析插件不经过动态 import", () => {
  test("id 是不可解析的模块路径时，靠 plugin 对象仍能装载", async () => {
    const applied: Array<Record<string, unknown>> = [];
    const runtime = createRuntime({
      workdir: ".",
      plugins: [
        {
          // 故意用编译后不可能解析的相对路径：旧实现在这里必然 Cannot find module
          id: "../../definitely-not-bundled/plugin.ts",
          plugin: makePresetPlugin(applied) as never,
        },
      ],
    });

    await runtime.start();
    expect(applied).toHaveLength(1);
    await runtime.stop();
    expect(runtime.started).toBe(false);
  });

  test("plugin + config：配置仍由 cordis 注入", async () => {
    const applied: Array<Record<string, unknown>> = [];
    const runtime = createRuntime({
      workdir: ".",
      plugins: [
        {
          id: "@fengagent/dsh-compat",
          plugin: makePresetPlugin(applied) as never,
          config: { hooks: { marker: "hooks-registry" } },
        },
      ],
    });

    await runtime.start();
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({ hooks: { marker: "hooks-registry" } });
    await runtime.stop();
  });

  test("只有字符串 id 的用户插件路径仍然走动态 import（缺模块时启动失败）", async () => {
    const runtime = createRuntime({
      workdir: ".",
      plugins: [{ id: "fengagent-module-that-does-not-exist-xyz" }],
    });

    await expect(runtime.start()).rejects.toThrow();
  });

  test("预解析插件优先于同名内置注册表项（plugin 字段是明确意图）", async () => {
    const applied: Array<Record<string, unknown>> = [];
    const runtime = createRuntime({
      workdir: ".",
      plugins: [
        {
          id: "feng.model",
          plugin: makePresetPlugin(applied) as never,
        },
      ],
    });

    await runtime.start();
    // 内置 feng.model 会要求真实 client；走到预设插件说明没被注册表覆盖
    expect(applied).toHaveLength(1);
    const ctx = runtime.ctx as unknown as { model?: unknown };
    expect(ctx.model).toBeUndefined();
    await runtime.stop();
  });
});
