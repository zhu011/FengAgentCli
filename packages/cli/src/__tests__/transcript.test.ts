/**
 * transcript 纯文本投影门禁：
 * 系统消息 / 用户 / 助手 / 工具 / 输入框的投影顺序与内容，
 * 以及「最后一条回复」的选择规则。
 */

import { describe, expect, test } from "bun:test";
import type { Message } from "@fengagent/core";
import {
  buildTranscriptText,
  formatToolInput,
  lastAssistantText,
} from "../tui/transcript.ts";

function message(
  role: Message["role"],
  blocks: Message["content"],
  id = `${role}-${Math.random()}`,
): Message {
  return { id, role, content: blocks, createdAt: 0 };
}

describe("transcript / 投影", () => {
  test("用户与助手消息带角色标签", () => {
    const text = buildTranscriptText({
      messages: [
        message("user", [{ type: "text", text: "你好" }]),
        message("assistant", [{ type: "text", text: "**你好**！" }]),
      ],
    });
    expect(text).toContain("你:\n你好");
    expect(text).toContain("FengAgentCli:\n**你好**！");
  });

  test("系统消息、流式文本、工具调用、输入框按界面顺序排列", () => {
    const text = buildTranscriptText({
      systemMessages: ["已切换模型"],
      messages: [message("user", [{ type: "text", text: "跑一下" }])],
      streamingText: "正在执行",
      toolCalls: [
        {
          name: "bash",
          input: { command: "ls" },
          result: { content: "a.ts", isError: false },
        },
      ],
      inputValue: "/copy all",
    });

    const order = [
      text.indexOf("已切换模型"),
      text.indexOf("你:\n跑一下"),
      text.indexOf("FengAgentCli:\n正在执行"),
      text.indexOf("[tool] bash"),
      text.indexOf("输入框:\n/copy all"),
    ];
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("工具输入保留完整 JSON，不截断", () => {
    const long = "x".repeat(600);
    const text = buildTranscriptText({
      toolCalls: [{ name: "write", input: { content: long } }],
    });
    expect(text).toContain(long);
  });

  test("thinking / image 内容块也进入复制缓冲区", () => {
    const text = buildTranscriptText({
      messages: [
        message("assistant", [
          { type: "thinking", text: "先看看文件" },
          { type: "image", source: { type: "base64", mediaType: "image/png", data: "AA" } },
        ]),
      ],
    });
    expect(text).toContain("[thinking] 先看看文件");
    expect(text).toContain("[image]");
  });

  test("空输入不会产生空章节", () => {
    const text = buildTranscriptText({
      systemMessages: [],
      messages: [],
      streamingText: "",
      toolCalls: [],
      inputValue: "   ",
    });
    expect(text).toBe("");
  });

  test("formatToolInput 处理字符串与不可序列化值", () => {
    expect(formatToolInput("abc")).toBe("abc");
    expect(formatToolInput({ a: 1 })).toContain('"a": 1');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(formatToolInput(circular)).toBe("[object Object]");
  });
});

describe("transcript / 最后一条回复", () => {
  test("跳过工具消息，取最后一条有文本的 assistant", () => {
    const messages = [
      message("assistant", [{ type: "text", text: "第一版" }]),
      message("user", [{ type: "text", text: "再改" }]),
      message("assistant", [{ type: "text", text: "第二版" }]),
      message("assistant", [
        { type: "tool-use", id: "t1", name: "bash", input: {} },
      ]),
    ];
    expect(lastAssistantText(messages)).toBe("第二版");
  });

  test("流式文本优先", () => {
    const messages = [
      message("assistant", [{ type: "text", text: "旧回复" }]),
    ];
    expect(lastAssistantText(messages, "新回复")).toBe("新回复");
  });

  test("没有回复时返回空串", () => {
    expect(lastAssistantText([])).toBe("");
    expect(
      lastAssistantText([message("user", [{ type: "text", text: "hi" }])]),
    ).toBe("");
  });
});
