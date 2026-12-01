/**
 * @fengagent/cli — TUI 对话纯文本投影
 *
 * 复制模式与 `/copy` 共用这里：把 UI 里的消息数据模型（Message /
 * ContentBlock / 工具调用）投影成不带颜色、不带边框的纯文本，再交给
 * copy-mode 做换行和选区。
 *
 * 为什么不抓屏幕：Ink 渲染出来的帧里混着 ANSI、边框和动态 spinner，
 * 抓屏得到的文本不可靠；直接投影数据模型才能保证复制内容与原始回复
 * 一致（包括 Markdown 代码块和缩进）。
 */

import type { ContentBlock, Message } from "@fengagent/core";

/** 复制投影需要的工具调用结构（与 ToolCallInfo 结构兼容） */
export interface TranscriptToolCall {
  name: string;
  input: unknown;
  result?: {
    content: string;
    isError?: boolean;
  };
}

/** 复制投影输入 */
export interface TranscriptSource {
  /** 系统消息（命令输出等） */
  systemMessages?: string[];
  /** 已完成的消息 */
  messages?: Message[];
  /** 正在流式输出的文本 */
  streamingText?: string;
  /** 当前轮次的工具调用 */
  toolCalls?: TranscriptToolCall[];
  /** 输入框当前内容 */
  inputValue?: string;
}

/** 格式化工具输入（复制时保留完整 JSON，不截断） */
export function formatToolInput(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    return String(input);
  }
}

/** 投影单个内容块 */
function projectBlock(block: ContentBlock): string {
  switch (block.type) {
    case "text":
      return block.text;
    case "thinking":
      return `[thinking] ${block.text}`;
    case "tool-use": {
      const args = formatToolInput(block.input);
      return args
        ? `[tool] ${block.name}\n${args}`
        : `[tool] ${block.name}`;
    }
    case "tool-result":
      // 工具结果通常已挂在 tool-use 卡片上，避免重复
      return "";
    case "image":
      return "[image]";
    default:
      return "";
  }
}

/** 投影一条消息 */
function projectMessage(message: Message): string {
  const label =
    message.role === "user"
      ? "你"
      : message.role === "assistant"
        ? "FengAgentCli"
        : message.role;
  const body = message.content
    .map(projectBlock)
    .filter((part) => part.length > 0)
    .join("\n");
  return body ? `${label}:\n${body}` : `${label}:`;
}

/** 投影工具调用 */
function projectToolCall(tool: TranscriptToolCall): string {
  const args = formatToolInput(tool.input);
  const lines = [`[tool] ${tool.name}`];
  if (args) lines.push(args);
  if (tool.result) {
    lines.push(
      `[result${tool.result.isError ? " error" : ""}] ${tool.result.content}`,
    );
  }
  return lines.join("\n");
}

/**
 * 把当前 UI 状态投影成可复制的纯文本。
 *
 * 顺序与界面一致：系统消息 → 已完成消息 → 流式文本 → 工具卡片 → 输入框。
 */
export function buildTranscriptText(source: TranscriptSource): string {
  const sections: string[] = [];

  for (const message of source.systemMessages ?? []) {
    if (message.trim().length > 0) sections.push(message);
  }

  for (const message of source.messages ?? []) {
    const projected = projectMessage(message);
    if (projected.trim().length > 0) sections.push(projected);
  }

  const streaming = source.streamingText ?? "";
  if (streaming.trim().length > 0) {
    sections.push(`FengAgentCli:\n${streaming}`);
  }

  for (const tool of source.toolCalls ?? []) {
    sections.push(projectToolCall(tool));
  }

  const input = source.inputValue ?? "";
  if (input.trim().length > 0) {
    sections.push(`输入框:\n${input}`);
  }

  return sections.join("\n\n");
}

/**
 * 最后一条助手回复的文本。
 *
 * 流式文本优先（它比 messages 里的最后一条更新）。
 */
export function lastAssistantText(
  messages: Message[],
  streamingText = "",
): string {
  if (streamingText.trim().length > 0) return streamingText;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role !== "assistant") continue;
    const text = message.content
      .filter((block): block is Extract<ContentBlock, { type: "text" }> =>
        block.type === "text",
      )
      .map((block) => block.text)
      .join("\n");
    if (text.trim().length > 0) return text;
  }

  return "";
}
