/**
 * App 级复制模式集成测试：
 * 用 ink-testing-library 真实驱动 stdin，验证 Ctrl+Y 入口、快照内容、
 * 选区状态、退出恢复，以及「复制模式卸载输入框后草稿不丢」。
 *
 * 注意：这里不按 y 触发真实剪贴板写入（会 spawn 系统命令）；
 * 剪贴板通道路径由 clipboard.test.ts 用注入 runner 覆盖。
 */

import { describe, expect, test } from "bun:test";
import React from "react";
import { render } from "ink-testing-library";
import type { Session } from "@fengagent/core";
import { App } from "../tui/app.tsx";

function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, "");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFrame(
  getFrame: () => string | undefined,
  predicate: (frame: string) => boolean,
  timeoutMs = 2000,
): Promise<string> {
  const start = Date.now();
  for (;;) {
    const frame = stripAnsi(getFrame() ?? "");
    if (predicate(frame)) return frame;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`frame condition not met; last frame:\n${frame}`);
    }
    await delay(20);
  }
}

function createSession(): Session {
  return {
    id: "session-1",
    title: "copy test",
    messages: [
      {
        id: "m1",
        role: "assistant",
        content: [{ type: "text", text: "hello **world**\n```ts\nconst a = 1;\n```" }],
        createdAt: 0,
      },
    ],
    tokenCount: 0,
    createdAt: 0,
    updatedAt: 0,
    model: "test-model",
    status: "idle",
  };
}

function createAgent(session: Session) {
  return {
    getConfig: () => ({ model: "test-model", contextWindow: 100000 }),
    createSession: () => session,
    prompt: async function* () {
      // 集成测试不触发 Agent 运行
    },
    loadSession: () => undefined,
    getToolNames: () => [],
    // refactor 主线的 App 挂载即需要（权限请求器 + 输入框 @ 补全基准）
    getWorkdir: () => process.cwd(),
  };
}

function renderApp() {
  const session = createSession();
  const instance = render(
    React.createElement(App, {
      agent: createAgent(session) as never,
      initialSession: session,
      onExit: () => {},
    }),
  );
  return instance;
}

/** 等 App 挂载、Ink 注册好 useInput 后再写按键 */
async function renderReady() {
  const instance = renderApp();
  await waitForFrame(instance.lastFrame, (f) => f.includes("FENGAGENTCLI"));
  await delay(60);
  return instance;
}

describe("App 复制模式", () => {
  test("Ctrl+Y 进入复制模式，展示回复快照并支持选区/退出", async () => {
    const { stdin, lastFrame, unmount } = await renderReady();

    stdin.write("\u0019"); // Ctrl+Y
    let frame = await waitForFrame(lastFrame, (f) => f.includes("复制模式"));
    expect(frame).toContain("FengAgentCli:");
    expect(frame).toContain("hello **world**");
    expect(frame).toContain("const a = 1;");
    // 刚进入时光标在最后一行，未选择
    expect(frame).toContain("未选择");
    await delay(60);

    stdin.write("v");
    await delay(40);
    stdin.write("\u001b[A"); // ↑ 扩展选区
    frame = await waitForFrame(lastFrame, (f) => f.includes("已选择"));
    expect(frame).toContain("复制选中文本");

    stdin.write("q");
    frame = await waitForFrame(lastFrame, (f) => !f.includes("复制模式"));
    // 回到正常 TUI：新 UI 的 Header + 输入框回来了（旧断言 "Session:" 是老状态栏文案）
    expect(frame).toContain("FengAgentCli");
    expect(frame).toContain("发消息");

    unmount();
  });

  test("Ctrl+A 全选并显示选区状态", async () => {
    const { stdin, lastFrame, unmount } = await renderReady();

    stdin.write("\u0019");
    await waitForFrame(lastFrame, (f) => f.includes("复制模式"));
    await delay(60);
    stdin.write("\u0001"); // Ctrl+A
    const frame = await waitForFrame(lastFrame, (f) => f.includes("已选择"));
    expect(frame).toContain("复制选中文本");

    stdin.write("q");
    unmount();
  });

  test("复制模式卸载输入框后，未发送的草稿会恢复", async () => {
    const { stdin, lastFrame, unmount } = await renderReady();

    stdin.write("草稿文字");
    await waitForFrame(lastFrame, (f) => f.includes("草稿文字"));
    // 等 Input 的 onChange effect 把值同步给 App
    await delay(80);

    stdin.write("\u0019");
    const frame = await waitForFrame(lastFrame, (f) => f.includes("复制模式"));
    // 输入框内容也进入复制缓冲区
    expect(frame).toContain("输入框:");
    expect(frame).toContain("草稿文字");
    await delay(60);

    stdin.write("q");
    const restored = await waitForFrame(
      lastFrame,
      (f) => !f.includes("复制模式") && f.includes("草稿文字"),
    );
    expect(restored).toContain("草稿文字");

    unmount();
  });
});
