/**
 * #3「终端乱码 + 问问题中断」回归测试（TUI 输入/中断链路）。
 *
 * 复现（GitHub issue #3）：
 * 1. 在输入框里点一下鼠标，框里出现 `[<0;113;4M` 这类乱码；
 * 2. 提问后界面/回答直接中断。
 *
 * 乱码根因：`ChatView` 开了鼠标上报（`ESC[?1000h` + `ESC[?1006h`），点击/松开/
 * 滚轮都会以 SGR 序列（`ESC[<b;x;yM/m`）进 stdin；Ink 把整串当普通 input 交给
 * 所有 `useInput` 订阅者（`input="[<0;113;4M"`、`key.meta=false`），输入框只滤
 * `ESC[A-D`，于是整串进了草稿并被当成问题发出去。
 *
 * 中断根因（两条都在源码里）：
 * a. Ink 默认 `exitOnCtrlC: true`：Ctrl+C 直接卸载整棵 TUI，App 自己的
 *    「运行中按 Ctrl+C = 中断本轮」分支根本轮不到 → 想停一轮，整个 CLI 退出；
 *    Esc 的「中断」提示则压根没实现。现在 Ctrl+C / Esc 都只中断本轮；
 * b. 事件处理抛错会让 `handleSubmit` 的 Promise 拒绝 → Bun 按未处理拒绝结束
 *    进程（界面「直接消失」）。现在单个事件失败只降级成一条系统消息。
 */

import { describe, expect, test } from "bun:test";
import { render } from "ink-testing-library";
import type { AgentEvent, Message } from "@fengagent/core";
import { Input, sanitizeKeyInput } from "../tui/input.tsx";
import { App } from "../tui/app.tsx";

function stripAnsi(s: string): string {
  return s.replace(/\u001b\[[0-9;]*m/g, "");
}

async function tick(ms = 80): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe("#3 终端乱码：鼠标转义序列不能进输入框", () => {
  test("SGR 鼠标（按下/松开/滚轮）整串丢弃", () => {
    expect(sanitizeKeyInput("\x1b[<0;113;4M")).toBe("");
    expect(sanitizeKeyInput("[<0;113;4M")).toBe("");
    expect(sanitizeKeyInput("[<0;114;7m")).toBe("");
    expect(sanitizeKeyInput("[<64;10;5M")).toBe("");
    expect(sanitizeKeyInput("[<65;10;5M")).toBe("");
  });

  test("X10 鼠标 / 方向键 / PgUp / 括号粘贴标记都被剥掉", () => {
    expect(sanitizeKeyInput("\x1b[M !!")).toBe("");
    expect(sanitizeKeyInput("\x1b[A")).toBe("");
    expect(sanitizeKeyInput("[5~")).toBe("");
    expect(sanitizeKeyInput("\x1b[200~粘贴内容\x1b[201~")).toBe("粘贴内容");
  });

  test("正常文字原样保留（中文/emoji/空格）", () => {
    expect(sanitizeKeyInput("你好 world 🚀")).toBe("你好 world 🚀");
    // 鼠标序列夹在文字中间也只去掉序列本身
    expect(sanitizeKeyInput("hello[<0;1;1Mworld")).toBe("helloworld");
    expect(sanitizeKeyInput("\x1b")).toBe("");
  });

  test("点击输入框后打字：提交内容不含鼠标序列", async () => {
    let submitted = "";
    const { stdin, lastFrame } = render(
      <Input
        onSubmit={(text) => {
          submitted = text;
        }}
      />,
    );
    await tick();

    stdin.write("\x1b[<0;113;4M"); // 点击输入框
    await tick();
    stdin.write("\x1b[<0;113;4m"); // 松开
    await tick();
    stdin.write("hello");
    await tick();

    const frame = stripAnsi(lastFrame() ?? "");
    expect(frame).not.toContain("[<");
    expect(frame).toContain("hello");

    stdin.write("\r");
    await tick();
    expect(submitted).toBe("hello");
  });
});

describe("#3 提问不中断：Ctrl+C / Esc 只中断本轮，事件异常不掀掉 TUI", () => {
  /** 假的 Agent：先流式吐一个 delta，然后挂住（模拟长回答）直到 release() */
  function hangingAgent() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = {
      id: "s1",
      name: "New Session",
      messages: [] as Message[],
      tokenCount: 0,
      model: "fake-model",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const agent = {
      getConfig: () => ({ model: "fake-model", contextWindow: 8000, provider: "fake" }),
      createSession: () => session,
      getWorkdir: () => process.cwd(),
      getToolNames: () => [],
      getToolRegistry: () => ({ tools: new Map() }),
      compactSession: async () => ({ summary: "", recentCount: 0, beforeTokens: 0, afterTokens: 0 }),
      async *prompt() {
        yield { type: "message-start" } as AgentEvent;
        yield { type: "text-delta", text: "正在回答…" } as AgentEvent;
        await gate; // 挂住：调用方不结束，TUI 保持 running
      },
    } as never;
    return { agent, release };
  }

  test("生成中按 Esc：回到 idle 并提示已中断，不退出应用", async () => {
    const { agent, release } = hangingAgent();
    let exited = false;
    const { stdin, lastFrame, unmount } = render(
      <App
        agent={agent}
        onExit={() => {
          exited = true;
        }}
      />,
    );
    await tick();
    stdin.write("讲个长故事");
    await tick();
    stdin.write("\r");
    await tick(150);
    expect(stripAnsi(lastFrame() ?? "")).toContain("正在回答");

    stdin.write("\x1b"); // Esc
    await tick(150);
    const frame = stripAnsi(lastFrame() ?? "");
    expect(frame).toContain("已中断当前运行（Esc）");
    expect(exited).toBe(false);

    release();
    await tick(100);
    unmount();
  });

  test("生成中按 Ctrl+C：中断本轮而不是退出整个 CLI", async () => {
    const { agent, release } = hangingAgent();
    let exited = false;
    const { stdin, lastFrame, unmount } = render(
      <App
        agent={agent}
        onExit={() => {
          exited = true;
        }}
      />,
    );
    await tick();
    stdin.write("讲个长故事");
    await tick();
    stdin.write("\r");
    await tick(150);

    stdin.write("\x03"); // Ctrl+C
    await tick(150);
    const frame = stripAnsi(lastFrame() ?? "");
    expect(frame).toContain("已中断当前运行");
    expect(exited).toBe(false);

    release();
    await tick(100);
    unmount();
  });

  test("单个事件字段异常：只出一条系统消息，TUI 还活着", async () => {
    const session = {
      id: "s1",
      name: "New Session",
      messages: [] as Message[],
      tokenCount: 0,
      model: "fake-model",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const agent = {
      getConfig: () => ({ model: "fake-model", contextWindow: 8000, provider: "fake" }),
      createSession: () => session,
      getWorkdir: () => process.cwd(),
      getToolNames: () => [],
      getToolRegistry: () => ({ tools: new Map() }),
      compactSession: async () => ({ summary: "", recentCount: 0, beforeTokens: 0, afterTokens: 0 }),
      async *prompt() {
        // 坏事件：session-start 少了 session 字段（旧代码会在这里炸掉整棵 TUI）
        yield { type: "session-start" } as unknown as AgentEvent;
        yield { type: "turn-end" } as AgentEvent;
      },
    } as never;
    let exited = false;
    const { stdin, lastFrame, unmount } = render(
      <App
        agent={agent}
        onExit={() => {
          exited = true;
        }}
      />,
    );
    await tick();
    stdin.write("你好");
    await tick();
    stdin.write("\r");
    await tick(200);

    const frame = stripAnsi(lastFrame() ?? "");
    expect(frame).toContain("事件处理失败（已跳过）");
    expect(frame).not.toContain("ERROR"); // 不是 Ink 的错误屏
    expect(exited).toBe(false);
    unmount();
  });
});
