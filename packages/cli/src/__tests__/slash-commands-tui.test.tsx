/**
 * #5「CLI 斜杠命令不生效」回归测试（TUI → handleCommand 全链路）。
 *
 * 复现（GitHub issue #5 第 2 条）：`/help`、`/session`、`/exit` 在终端里
 * 「按了没反应」。
 *
 * 根因：Input 的补全面板打开时，回车只看「候选是否唯一」——`/help` 恰好
 * 只匹配一条，回车被当成补全，值变成 `/help ` 而不是提交；再回车才执行。
 * 用户看到的就是「斜杠命令不生效」；`/exit` 同理退不出去。
 *
 * 修复：回车时「首个词元命中命令表」= 完整命令 → 直接执行；只有不完整前缀
 * 才补全。这里覆盖 `/help`、`/session`、`/exit`、带参数命令与前缀补全。
 */

import { describe, expect, test } from "bun:test";
import { render } from "ink-testing-library";
import type { AgentEvent, Message } from "@fengagent/core";
import { App } from "../tui/app.tsx";
import { isCompleteCommandInput } from "../tui/input.tsx";

function stripAnsi(s: string): string {
  return s.replace(/\u001b\[[0-9;]*m/g, "");
}

async function tick(ms = 120): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** 假 Agent：只需要 App 启动时用到的那几个方法 */
function fakeAgent() {
  const session = {
    id: "s1",
    name: "New Session",
    messages: [] as Message[],
    tokenCount: 0,
    model: "fake-model",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  return {
    getConfig: () => ({ model: "fake-model", contextWindow: 8000, provider: "fake" }),
    createSession: () => session,
    getWorkdir: () => process.cwd(),
    getToolNames: () => [],
    getToolRegistry: () => ({ tools: new Map() }),
    compactSession: async () => ({ summary: "", recentCount: 0, beforeTokens: 0, afterTokens: 0 }),
    async *prompt() {
      yield { type: "message-start" } as AgentEvent;
      yield { type: "turn-end" } as AgentEvent;
    },
  } as never;
}

describe("isCompleteCommandInput：完整命令 vs 前缀", () => {
  test("命令名（含参数）都算完整命令", () => {
    expect(isCompleteCommandInput("/help")).toBe(true);
    expect(isCompleteCommandInput("/help ")).toBe(true);
    expect(isCompleteCommandInput("/session list")).toBe(true);
    expect(isCompleteCommandInput("/model deepseek-v4-pro")).toBe(true);
  });

  test("前缀 / 普通文本 / 单独斜杠都不是完整命令", () => {
    expect(isCompleteCommandInput("/se")).toBe(false);
    expect(isCompleteCommandInput("/")).toBe(false);
    expect(isCompleteCommandInput("你好")).toBe(false);
    expect(isCompleteCommandInput("")).toBe(false);
  });
});

describe("#5 TUI：斜杠命令一次回车即执行", () => {
  test("/help：一次回车出现命令列表", async () => {
    const { stdin, lastFrame, unmount } = render(
      <App agent={fakeAgent()} onExit={() => {}} />,
    );
    await tick();
    stdin.write("/help");
    await tick();
    stdin.write("\r");
    await tick(200);

    const frame = stripAnsi(lastFrame() ?? "");
    expect(frame).toContain("可用命令");
    unmount();
  });

  test("/session：一次回车出现会话子命令帮助（不是只补全）", async () => {
    const { stdin, lastFrame, unmount } = render(
      <App agent={fakeAgent()} onExit={() => {}} />,
    );
    await tick();
    stdin.write("/session");
    await tick();
    stdin.write("\r");
    await tick(200);

    const frame = stripAnsi(lastFrame() ?? "");
    expect(frame).toContain("/session new");
    expect(frame).toContain("/session list");
    unmount();
  });

  test("/exit：一次回车退出（onExit 被调用）", async () => {
    let exited = false;
    const { stdin, unmount } = render(
      <App agent={fakeAgent()} onExit={() => { exited = true; }} />,
    );
    await tick();
    stdin.write("/exit");
    await tick();
    stdin.write("\r");
    await tick(200);

    expect(exited).toBe(true);
    unmount();
  });

  test("带参数命令：/theme 一次回车即执行", async () => {
    const { stdin, lastFrame, unmount } = render(
      <App agent={fakeAgent()} onExit={() => {}} />,
    );
    await tick();
    stdin.write("/theme");
    await tick();
    stdin.write("\r");
    await tick(200);

    const frame = stripAnsi(lastFrame() ?? "");
    // /theme 无参数时打印用法/当前主题，而不是「未知命令」
    expect(frame).not.toContain("未知命令");
    unmount();
  });

  test("不完整前缀 /se：第一次回车补全，第二次回车执行", async () => {
    const { stdin, lastFrame, unmount } = render(
      <App agent={fakeAgent()} onExit={() => {}} />,
    );
    await tick();
    stdin.write("/se");
    await tick();
    stdin.write("\r");
    await tick(150);

    // 补全为 /session，但还没执行
    let frame = stripAnsi(lastFrame() ?? "");
    expect(frame).toContain("/session");
    expect(frame).not.toContain("/session new");

    stdin.write("\r");
    await tick(200);
    frame = stripAnsi(lastFrame() ?? "");
    expect(frame).toContain("/session new");
    unmount();
  });

  test("未知命令仍按未知处理（不会被误当成前缀吞掉）", async () => {
    const { stdin, lastFrame, unmount } = render(
      <App agent={fakeAgent()} onExit={() => {}} />,
    );
    await tick();
    stdin.write("/zzz");
    await tick();
    stdin.write("\r");
    await tick(200);

    const frame = stripAnsi(lastFrame() ?? "");
    expect(frame).toContain("未知命令");
    unmount();
  });
});
