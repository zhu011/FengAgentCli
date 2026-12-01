/**
 * @fengagent/cli — TUI 主应用组件
 *
 * 管理 Agent 实例和会话状态，渲染对话视图、输入框、状态栏。
 * 处理 AgentEvent 流并更新 UI。
 */

import React, { useState, useCallback, useRef, useEffect } from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";
import type { Key } from "ink";
import type { Agent } from "@fengagent/agent";
import type { Session, Message, AgentEvent, ToolContext } from "@fengagent/core";
import type { McpRegistrationResult } from "@fengagent/tools";
import { registerMcpTools } from "@fengagent/tools";
import { ChatView } from "./chat-view.tsx";
import { Input } from "./input.tsx";
import { StatusBar } from "./status-bar.tsx";
import { Header } from "./header.tsx";
import { ThinkingPet } from "./thinking-pet.tsx";
import {
  CopyOverlay,
  copyContentHeight,
  copyGutterWidth,
} from "./copy-overlay.tsx";
import {
  buildCopyLines,
  clampCursor,
  ensureVisible,
  extractSelection,
  lineText,
  moveCursor,
  selectAllCursor,
  selectionCharCount,
  type CopyCursor,
  type CopyLine,
} from "./copy-mode.ts";
import { buildTranscriptText, lastAssistantText } from "./transcript.ts";
import { copyText } from "./clipboard.ts";
import { suspendMouseReporting } from "./mouse-reporting.ts";
import { setWindowsQuickEdit } from "./win-console.ts";
import {
  handleCommand,
  buildModelListMessage,
  formatMcpStatus,
  MCP_RELOAD_MARKER,
  type CommandContext,
} from "../commands.ts";
import type { ToolCallInfo } from "./tool-view.tsx";
import {
  PermissionDialog,
  usePermissionRequester,
} from "./permission-dialog.tsx";
import { theme, setThemeMode } from "./theme.ts";

export interface AppProps {
  /** Agent 实例 */
  agent: Agent;
  /** 初始会话（恢复已有或新建） */
  initialSession?: Session;
  /** 退出回调 */
  onExit: () => void;
  /**
   * MCP 注册结果（`createAgent` 返回，entry 透传）。
   *
   * TUI 自己持有快照，`/mcp list` 直接读、`/mcp reload` 重连后更新。
   */
  mcpResult?: McpRegistrationResult | null;
}

/** 运行时 Agent 的图/回退扩展面（RuntimeAgent 提供，用于 /rollback） */
type RuntimeAgentLike = {
  rollbackAndRetry(
    session: Session,
    nodeId?: string,
    reason?: string,
    options?: { requestPermission?: ToolContext["requestPermission"] },
  ): AsyncGenerator<AgentEvent>;
};

/** UI 状态 */
interface UiState {
  status: "idle" | "running" | "error" | "compacting";
  streamingText: string;
  /** 流式思考过程内容（thinking-delta 累积，实时展示） */
  streamingThinking: string;
  toolCalls: ToolCallInfo[];
  tokenCount: number;
  inputTokens: number;
  outputTokens: number;
  systemMessages: string[];
}

/** 最大保留的系统消息数 */
const MAX_SYSTEM_MESSAGES = 3;

/** 复制模式状态（进入时对对话做一次快照，避免流式输出把选区顶走） */
interface CopyState {
  /** 快照原文（resize 时按新宽度重新换行） */
  text: string;
  /** 软换行后的显示行 */
  lines: CopyLine[];
  /** 光标 */
  cursor: CopyCursor;
  /** 选区起点（null 表示未选择） */
  anchor: CopyCursor | null;
  /** 视口首行 */
  scrollTop: number;
}

/**
 * 主应用组件。
 *
 * 管理：
 * - 会话状态（当前会话、模型）
 * - Agent 运行状态和流式事件
 * - 命令解析
 * - UI 布局
 */
export function App({
  agent,
  initialSession,
  onExit,
  mcpResult: initialMcpResult,
}: AppProps): React.ReactElement {
  const { exit } = useApp();
  const { stdout: stdoutStream } = useStdout();
  const config = agent.getConfig();

  // 会话状态
  const [session, setSession] = useState<Session>(
    initialSession ?? agent.createSession("New Session"),
  );
  const [model, setModel] = useState(config.model);
  /** 工具卡详情开关（T1：默认单行折叠，Ctrl+O 切换） */
  const [verboseTools, setVerboseTools] = useState(false);
  /** 主题版本号（/theme 切换时自增，强制全树重渲染以刷新 Proxy 令牌读取） */
  const [themeVersion, setThemeVersion] = useState(0);
  void themeVersion;
  const [messages, setMessages] = useState<Message[]>(
    initialSession?.messages ?? [],
  );

  /** MCP 状态快照（/mcp list 读它，/mcp reload 重连后更新） */
  const [mcpResult, setMcpResult] = useState<McpRegistrationResult | null>(
    initialMcpResult ?? null,
  );

  /** 输入框草稿（/skill <name> 注入技能 prompt） */
  const [inputDraft, setInputDraft] = useState<{ text: string; id: number }>();

  // UI 状态
  const [ui, setUi] = useState<UiState>({
    status: "idle",
    streamingText: "",
    streamingThinking: "",
    toolCalls: [],
    tokenCount: session.tokenCount,
    inputTokens: 0,
    outputTokens: 0,
    systemMessages: [],
  });

  // 用于中断运行中的 Agent
  const abortRef = useRef<boolean>(false);

  // 输入框当前内容（复制模式 / `/copy input` 需要；用 ref 避免每次按键重渲染 App）
  const inputValueRef = useRef<string>("");
  const handleInputChange = useCallback((value: string) => {
    inputValueRef.current = value;
  }, []);

  // 终端尺寸（复制模式的换行宽度和视口高度）
  const [terminalSize, setTerminalSize] = useState(() => ({
    columns: stdoutStream.columns || 80,
    rows: stdoutStream.rows || 24,
  }));
  useEffect(() => {
    const onResize = (): void => {
      setTerminalSize({
        columns: stdoutStream.columns || 80,
        rows: stdoutStream.rows || 24,
      });
    };
    stdoutStream.on("resize", onResize);
    return () => {
      stdoutStream.off("resize", onResize);
    };
  }, [stdoutStream]);

  // 复制模式
  const [copy, setCopy] = useState<CopyState | null>(null);
  const mouseRestoreRef = useRef<(() => void) | null>(null);
  const copyContentRows = copyContentHeight(terminalSize.rows);
  const copyWrapWidth = Math.max(
    20,
    terminalSize.columns - copyGutterWidth() - 1,
  );

  // 权限审批请求器（workdir 用于「永久允许」写 .fengagent/permissions.json）
  const { pendingRequest, requestPermission, respond, clear: clearPermission } =
    usePermissionRequester(agent.getWorkdir());

  /** 添加系统消息 */
  const addSystemMessage = useCallback((msg: string) => {
    setUi((prev) => ({
      ...prev,
      systemMessages: [
        ...prev.systemMessages.slice(-MAX_SYSTEM_MESSAGES + 1),
        msg,
      ],
    }));
  }, []);

  /** 草稿序号（单调递增，保证连续两次 /skill 都能刷新输入框） */
  const draftSeq = useRef(0);

  /** 退出复制模式：恢复鼠标上报 / Windows QuickEdit，回到正常 TUI */
  const exitCopyMode = useCallback(() => {
    mouseRestoreRef.current?.();
    mouseRestoreRef.current = null;
    setWindowsQuickEdit(false);
    setCopy(null);
  }, []);

  // 组件卸载时兜底恢复终端状态，避免鼠标上报/QuickEdit 遗留在 shell 里
  useEffect(() => {
    return () => {
      mouseRestoreRef.current?.();
      mouseRestoreRef.current = null;
      setWindowsQuickEdit(false);
    };
  }, []);

  /** 写入剪贴板并提示结果 */
  const copyAndReport = useCallback(
    (text: string) => {
      if (text.trim().length === 0) {
        addSystemMessage("没有可复制的内容。");
        return;
      }
      void copyText(text, { stdout: stdoutStream })
        .then((result) => {
          if (!result.ok) {
            addSystemMessage(
              `复制失败：${result.detail ?? "没有可用的剪贴板通道"}`,
            );
            return;
          }
          const channel =
            result.method === "osc52"
              ? "OSC 52"
              : `系统命令 ${result.detail ?? ""}`.trim();
          addSystemMessage(
            `已复制 ${selectionCharCount(text)} 字符到剪贴板（${channel}）`,
          );
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          addSystemMessage(`复制失败：${message}`);
        });
    },
    [addSystemMessage, stdoutStream],
  );

  /** 进入复制模式：冻结当前对话快照，恢复原生选择，接管键盘选区 */
  const enterCopyMode = useCallback(() => {
    if (pendingRequest) {
      addSystemMessage("请先处理权限请求，再进入复制模式。");
      return;
    }
    const text = buildTranscriptText({
      systemMessages: ui.systemMessages,
      messages,
      streamingText: ui.streamingText,
      toolCalls: ui.toolCalls,
      inputValue: inputValueRef.current,
    });
    if (text.trim().length === 0) {
      addSystemMessage("暂无可复制的对话内容。");
      return;
    }

    const lines = buildCopyLines(text, copyWrapWidth);
    const last = lines.length - 1;
    const cursor: CopyCursor = {
      line: last,
      col: lines[last]?.text.length ?? 0,
    };
    // 关闭鼠标上报（滚轮功能若开启，会在这里让出鼠标），并恢复 Windows 拖选
    mouseRestoreRef.current = suspendMouseReporting(stdoutStream);
    setWindowsQuickEdit(true);
    setCopy({
      text,
      lines,
      cursor,
      anchor: null,
      scrollTop: ensureVisible(last, 0, copyContentRows, lines.length),
    });
  }, [
    addSystemMessage,
    copyContentRows,
    copyWrapWidth,
    messages,
    pendingRequest,
    stdoutStream,
    ui.streamingText,
    ui.systemMessages,
    ui.toolCalls,
  ]);

  /** 终端 resize 后按新宽度重排复制缓冲区，并把光标夹回合法位置 */
  useEffect(() => {
    setCopy((prev) => {
      if (!prev) return prev;
      const lines = buildCopyLines(prev.text, copyWrapWidth);
      const cursor = clampCursor(lines, prev.cursor);
      const anchor = prev.anchor ? clampCursor(lines, prev.anchor) : null;
      return {
        ...prev,
        lines,
        cursor,
        anchor,
        scrollTop: ensureVisible(
          cursor.line,
          prev.scrollTop,
          copyContentRows,
          lines.length,
        ),
      };
    });
  }, [copyContentRows, copyWrapWidth]);

  /** 复制当前选区（无选区则复制当前行），然后退出复制模式 */
  const copySelectionAndExit = useCallback(() => {
    if (!copy) return;
    let text = copy.anchor
      ? extractSelection(copy.lines, copy.anchor, copy.cursor)
      : "";
    if (text.length === 0) {
      text = lineText(copy.lines, copy.cursor).replace(/\n$/, "");
    }
    exitCopyMode();
    if (text.length === 0) {
      addSystemMessage("当前行为空，没有可复制的内容。");
      return;
    }
    copyAndReport(text);
  }, [addSystemMessage, copy, copyAndReport, exitCopyMode]);

  /** 复制模式下的键盘处理（类 tmux copy-mode） */
  const handleCopyModeKey = useCallback(
    (input: string, key: Key) => {
      if (!copy) return;

      const isUp = key.upArrow || input === "\x1b[A" || input === "\x1bOA";
      const isDown = key.downArrow || input === "\x1b[B" || input === "\x1bOB";
      const isLeft = key.leftArrow || input === "\x1b[D" || input === "\x1bOD";
      const isRight =
        key.rightArrow || input === "\x1b[C" || input === "\x1bOC";
      const isHome =
        input === "\x1b[H" ||
        input === "\x1bOH" ||
        input === "\x1b[1~" ||
        input === "\x1b[7~";
      const isEnd =
        input === "\x1b[F" ||
        input === "\x1bOF" ||
        input === "\x1b[4~" ||
        input === "\x1b[8~";

      const move = (direction: Parameters<typeof moveCursor>[2]): void => {
        setCopy((prev) => {
          if (!prev) return prev;
          const cursor = moveCursor(prev.lines, prev.cursor, direction, 10);
          return {
            ...prev,
            cursor,
            scrollTop: ensureVisible(
              cursor.line,
              prev.scrollTop,
              copyContentRows,
              prev.lines.length,
            ),
          };
        });
      };

      if (key.escape || input === "q") {
        exitCopyMode();
        return;
      }
      if (key.ctrl && input === "c") {
        exitCopyMode();
        return;
      }
      if (key.ctrl && input === "a") {
        setCopy((prev) => {
          if (!prev) return prev;
          const cursor = selectAllCursor(prev.lines);
          return {
            ...prev,
            anchor: { line: 0, col: 0 },
            cursor,
            scrollTop: ensureVisible(
              cursor.line,
              prev.scrollTop,
              copyContentRows,
              prev.lines.length,
            ),
          };
        });
        return;
      }
      if (input === "v" && !key.ctrl && !key.meta) {
        setCopy((prev) =>
          prev
            ? { ...prev, anchor: prev.anchor ? null : { ...prev.cursor } }
            : prev,
        );
        return;
      }
      if ((input === "y" && !key.ctrl && !key.meta) || key.return) {
        copySelectionAndExit();
        return;
      }
      if (input === "g" && !key.ctrl && !key.meta) {
        move("top");
        return;
      }
      if (input === "G") {
        move("bottom");
        return;
      }
      if (isUp) {
        move("up");
        return;
      }
      if (isDown) {
        move("down");
        return;
      }
      if (isLeft) {
        move("left");
        return;
      }
      if (isRight) {
        move("right");
        return;
      }
      if (isHome) {
        move("home");
        return;
      }
      if (isEnd) {
        move("end");
        return;
      }
      if (key.pageUp) {
        move("page-up");
        return;
      }
      if (key.pageDown) {
        move("page-down");
      }
    },
    [copy, copyContentRows, copySelectionAndExit, exitCopyMode],
  );

  /** 处理用户输入 */
  const handleSubmit = useCallback(
    async (text: string) => {
      // 检查是否为 slash 命令
      if (text.startsWith("/")) {
        const ctx: CommandContext = {
          agent,
          currentSession: session,
          currentModel: model,
          mcpResult,
        };
        const result = handleCommand(text, ctx);

        if (!result.handled) {
          return;
        }

        // /skill <name> — 技能 prompt 填进输入框（用户可编辑后再发，不花 token）
        if (result.inputDraft !== undefined) {
          draftSeq.current += 1;
          setInputDraft({ text: result.inputDraft, id: draftSeq.current });
        }

        // /mcp reload — 重新连接 MCP 服务器并刷新状态快照
        if (result.message === MCP_RELOAD_MARKER) {
          if (ui.status === "running") {
            addSystemMessage("Agent 正在运行中，请等待完成后再重连 MCP。");
            return;
          }
          addSystemMessage("正在重新连接 MCP 服务器…");
          try {
            const previous = mcpResult;
            const next = await registerMcpTools(
              agent.getToolRegistry(),
              agent.getWorkdir(),
            );
            // 先连新的再断开旧的：新连接失败时旧工具仍可用
            await previous?.client.disconnectAll();
            setMcpResult(next);
            addSystemMessage(
              `MCP 重连完成\n${formatMcpStatus(next, agent.getToolNames(), agent.getWorkdir())}`,
            );
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            addSystemMessage(`MCP 重连失败: ${message}`);
          }
          return;
        }

        // /copy [last|all|input] — 用数据模型投影出纯文本后写剪贴板
        if (result.copyRequest) {
          let copyBody = "";
          if (result.copyRequest === "all") {
            copyBody = buildTranscriptText({
              systemMessages: ui.systemMessages,
              messages,
              streamingText: ui.streamingText,
              toolCalls: ui.toolCalls,
              inputValue: inputValueRef.current,
            });
          } else if (result.copyRequest === "input") {
            copyBody = inputValueRef.current;
            if (copyBody.trim().length === 0) {
              addSystemMessage("输入框为空，没有可复制的内容。");
              return;
            }
          } else {
            copyBody = lastAssistantText(messages, ui.streamingText);
          }
          copyAndReport(copyBody);
          return;
        }

        // /model list — 异步构建真实模型列表（openai-compatible 尝试拉取 /models）
        if (result.message === "__MODEL_LIST__") {
          try {
            const listText = await buildModelListMessage(ctx);
            addSystemMessage(listText);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            addSystemMessage(`获取模型列表失败: ${message}`);
          }
          return;
        }

        if (result.message) {
          addSystemMessage(result.message);
        }

        // /theme — 切换主题并触发全树重渲染
        if (result.themeMode) {
          setThemeMode(result.themeMode);
          setThemeVersion((v) => v + 1);
        }

        if (result.shouldExit) {
          onExit();
          exit();
          return;
        }

        if (result.shouldClear) {
          setUi((prev) => ({ ...prev, systemMessages: [] }));
          // 清屏：用 stdout 写入 ANSI 清屏序列
          stdoutStream.write("\x1b[2J\x1b[H");
          return;
        }

        // /clear context — 清空当前会话的消息历史
        if (result.shouldClearContext) {
          if (session) {
            const clearedSession = { ...session, messages: [], tokenCount: 0, updatedAt: Date.now() };
            setSession(clearedSession);
            setMessages([]);
            setUi((prev) => ({ ...prev, tokenCount: 0 }));
          }
          return;
        }

        // /compact — 异步压缩（需要调用 Agent.compactSession）
        if (result.message === "__COMPACT__") {
          if (session) {
            setUi((prev) => ({ ...prev, status: "compacting" }));
            try {
              const result = await agent.compactSession(session);
              addSystemMessage(
                `上下文已压缩 ✅\n` +
                `  摘要: ${result.summary.slice(0, 100)}${result.summary.length > 100 ? "..." : ""}\n` +
                `  保留近期消息: ${result.recentCount} 条\n` +
                `  Token: ${result.beforeTokens} → ${result.afterTokens} (减少 ${result.beforeTokens - result.afterTokens})`
              );
              setSession({ ...session });
              setMessages([...session.messages]);
              setUi((prev) => ({ ...prev, status: "idle", tokenCount: session.tokenCount }));
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              addSystemMessage(`压缩失败: ${message}`);
              setUi((prev) => ({ ...prev, status: "idle" }));
            }
          }
          return;
        }

        // /rollback — 回退到父节点并重答（Phase 4：经 agent.rollbackAndRetry）
        if (result.message === "__ROLLBACK__") {
          if (ui.status === "running") {
            addSystemMessage("Agent 正在运行中，请等待完成后再操作。");
            return;
          }
          setUi((prev) => ({
            ...prev,
            status: "running",
            streamingText: "",
            toolCalls: [],
            systemMessages: [],
          }));
          abortRef.current = false;
          try {
            const gen = (agent as unknown as RuntimeAgentLike).rollbackAndRetry(
              session,
              result.rollbackNodeId,
              "用户回退",
              { requestPermission },
            );
            for await (const event of gen) {
              if (abortRef.current) break;
              handleAgentEvent(event, { setUi, setMessages, session });
            }
            setUi((prev) => ({
              ...prev,
              status: "idle",
              streamingText: "",
              toolCalls: [],
              tokenCount: session.tokenCount,
            }));
            // 回退已截断会话并重新回答，同步最新消息列表
            setMessages([...session.messages]);
            setSession({ ...session });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            setUi((prev) => ({ ...prev, status: "error", streamingText: "" }));
            addSystemMessage(`回退失败: ${message}`);
          }
          return;
        }

        if (result.newSession) {
          setSession(result.newSession);
          setMessages(result.newSession.messages);
          setUi((prev) => ({
            ...prev,
            tokenCount: result.newSession!.tokenCount,
          }));
        }

        if (result.newModel) {
          setModel(result.newModel);
          // 更新当前会话的模型
          setSession((prev) => ({ ...prev, model: result.newModel! }));
        }

        return;
      }

      // 普通：发送消息给 Agent
      if (ui.status === "running") {
        addSystemMessage("Agent 正在运行中，请等待完成后再发送消息。");
        return;
      }

      // 立即将用户消息加入 UI（不等 Agent 响应）
      const userMessage: Message = {
        id: crypto.randomUUID(),
        role: "user",
        content: [{ type: "text", text }],
        createdAt: Date.now(),
      };
      setMessages((prev) => [...prev, userMessage]);

      // 重置状态
      abortRef.current = false;
      setUi((prev) => ({
        ...prev,
        status: "running",
        streamingText: "",
        toolCalls: [],
        systemMessages: [],
      }));

      try {
        // 运行 Agent，传入当前会话和权限回调
        const gen = agent.prompt(text, session, { requestPermission });

        for await (const event of gen) {
          if (abortRef.current) {
            break;
          }

          // 单个事件处理失败不该掀掉整个 TUI（#3「问问题直接中断」）：
          // 这里抛出去会让 handleSubmit 的 Promise 拒绝，Bun 视作未处理拒绝
          // 直接结束进程 —— 表现就是「刚提问，界面直接没了」。
          try {
            handleAgentEvent(event, {
              setUi,
              setMessages,
              session,
            });
          } catch (err) {
            addSystemMessage(
              `事件处理失败（已跳过）: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        // 运行结束 — 更新最终状态
        setUi((prev) => ({
          ...prev,
          status: abortRef.current ? "idle" : "idle",
          streamingText: "",
          toolCalls: [],
          tokenCount: session.tokenCount,
        }));

        // 更新消息列表（session.messages 已被 loop 修改）
        setMessages([...session.messages]);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setUi((prev) => ({
          ...prev,
          status: "error",
          streamingText: "",
        }));
        addSystemMessage(`错误: ${message}`);
      }
    },
    [
      agent,
      session,
      model,
      ui.status,
      ui.streamingText,
      ui.systemMessages,
      ui.toolCalls,
      messages,
      exit,
      onExit,
      addSystemMessage,
      copyAndReport,
      stdoutStream,
      requestPermission,
      mcpResult,
    ],
  );

  /** Ctrl+Y 复制模式 / Ctrl+C 退出或中断运行 / Ctrl+O 切换工具卡详情 */
  useInput((input, key) => {
    if (copy) {
      handleCopyModeKey(input, key);
      return;
    }

    // 权限对话框自己处理 y/n；这里先让位，避免 Ctrl+Y 被当成「允许」
    if (pendingRequest) return;

    if (key.ctrl && input === "y") {
      enterCopyMode();
      return;
    }

    if (key.ctrl && input === "c") {
      if (ui.status === "running") {
        // 中断当前运行
        abortRef.current = true;
        clearPermission();
        addSystemMessage("已中断当前运行。");
        setUi((prev) => ({
          ...prev,
          status: "idle",
          streamingText: "",
        }));
      } else {
        // 退出
        onExit();
        exit();
      }
    }
    // Esc — 生成中中断本轮（与输入框「生成中，Esc 中断」提示一致）。
    // 空闲时 Esc 留给输入框关补全面板，这里不处理。
    if (key.escape && ui.status === "running") {
      abortRef.current = true;
      clearPermission();
      addSystemMessage("已中断当前运行（Esc）。");
      setUi((prev) => ({
        ...prev,
        status: "idle",
        streamingText: "",
        toolCalls: [],
      }));
    }
    // Ctrl+O — 工具卡 详情/折叠 切换（T1）
    if (key.ctrl && input === "o") {
      setVerboseTools((v) => !v);
    }
  });

  return (
    <Box flexDirection="column" height={terminalSize.rows}>
      {copy ? (
        <CopyOverlay
          lines={copy.lines}
          cursor={copy.cursor}
          anchor={copy.anchor}
          scrollTop={copy.scrollTop}
          contentHeight={copyContentRows}
          width={terminalSize.columns}
        />
      ) : (
        <>
      {/* 标题栏：有消息时单行无边框，无消息时完整欢迎大卡片 */}
      {messages.length === 0 && ui.streamingText === "" && ui.systemMessages.length === 0 ? (
        <Box flexDirection="row" justifyContent="center" marginBottom={0}>
          <Box
            flexDirection="column"
            borderStyle="round"
            borderColor={theme.border}
            paddingX={3}
            paddingY={1}
            width={56}
          >
            <Box flexDirection="row" justifyContent="center" alignItems="center">
              <Text bold color={theme.brand}>⚡ FENGAGENTCLI</Text>
              <Text backgroundColor={theme.backgroundElement} color={theme.brandBright} bold>
                {" v0.2.0 "}
              </Text>
            </Box>
            <Box flexDirection="row" justifyContent="center">
              <Text color={theme.text}>开源本地 AI Agent 编程工具</Text>
            </Box>
            <Box flexDirection="row" justifyContent="center">
              <Text color={theme.dim}>CLI · TUI · Web · Multi-Agent · MCP</Text>
            </Box>
            <Text> </Text>
            <Box flexDirection="row" justifyContent="center">
              <Box width={18}><Text color={theme.brand}>🗣  对话</Text></Box>
              <Box width={18}><Text color={theme.brand}>🔧  工具</Text></Box>
              <Box width={18}><Text color={theme.brand}>🤖  多Agent</Text></Box>
            </Box>
            <Box flexDirection="row" justifyContent="center">
              <Box width={18}><Text color={theme.brand}>🧠  记忆</Text></Box>
              <Box width={18}><Text color={theme.brand}>⚡  MCP</Text></Box>
              <Box width={18}><Text color={theme.brand}>🎨  WebUI</Text></Box>
            </Box>
            <Text> </Text>
            <Box flexDirection="row" justifyContent="center">
              <Text color={theme.border}>━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━</Text>
            </Box>
            <Text> </Text>
            <Box flexDirection="row" justifyContent="center">
              <Text color={theme.text}>📝  输入问题开始对话</Text>
            </Box>
            <Box flexDirection="row" justifyContent="center">
              <Text color={theme.dim}>❓  /help 查看帮助 · /model 切换模型 · /provider 配置</Text>
            </Box>
          </Box>
        </Box>
      ) : (
        <Box flexDirection="row" justifyContent="center" marginBottom={0}>
          <Text bold color={theme.brand}>⚡ FENGAGENTCLI</Text>
          <Text color={theme.subtle}> · v0.2.0</Text>
        </Box>
      )}

      {/* 顶部细 header：品牌 · 会话 · 模型（会话信息自状态栏上移） */}
      <Header
        sessionId={session.id}
        model={model}
        status={ui.status}
      />

      {/* 对话区域（占满剩余空间，flexShrink 让出高度给补全列表）
          注意：必须 flexBasis={0} + minHeight={0}，否则消息内容很长时
          该区域按内容固有高度参与布局，会把宠物/输入框/状态栏挤出屏幕 */}
      <Box
        flexDirection="column"
        flexGrow={1}
        flexShrink={1}
        flexBasis={0}
        minHeight={0}
        width="100%"
        overflowY="hidden"
      >
        {/* 系统消息（命令输出等） */}
        {ui.systemMessages.length > 0 && (
          <Box flexDirection="column" width="100%" marginBottom={1}>
            {ui.systemMessages.map((msg, i) => (
              <Box key={i} flexDirection="column" borderStyle="round" borderColor={theme.subtle} paddingX={1}>
                <Text color={theme.dim} wrap="truncate">
                  {msg}
                </Text>
              </Box>
            ))}
          </Box>
        )}

        {/* 对话视图 */}
        <ChatView
          messages={messages}
          streamingText={ui.streamingText}
          streamingThinking={ui.streamingThinking}
          toolCalls={ui.toolCalls}
          isRunning={ui.status === "running"}
          verboseTools={verboseTools}
        />
      </Box>

      {/* 思考动画宠物 — AI 运行中、无流式文本且无思考内容时显示 */}
      {ui.status === "running" && ui.streamingText === "" && ui.streamingThinking === "" && !pendingRequest && (
        <Box paddingX={1} marginBottom={0}>
          <ThinkingPet text={ui.toolCalls.length > 0 ? "执行工具中" : "思考中"} />
        </Box>
      )}

      {/* 权限审批对话框（工具需要用户审批时显示） */}
      {pendingRequest && (
        <PermissionDialog
          request={pendingRequest}
          onRespond={respond}
        />
      )}

      {/* 输入框 */}
      <Input
        onSubmit={handleSubmit}
        disabled={ui.status === "running"}
        draft={inputDraft}
        workdir={agent.getWorkdir()}
        initialValue={inputValueRef.current}
        onChange={handleInputChange}
      />

      {/* 状态栏 */}
      <StatusBar
        model={model}
        tokenCount={ui.tokenCount}
        status={ui.status}
        sessionId={session.id}
        contextWindow={config.contextWindow}
        verboseTools={verboseTools}
      />
        </>
      )}
    </Box>
  );
}

// ──────────────────────────────────────────────
// AgentEvent 处理
// ──────────────────────────────────────────────

interface EventHandlerContext {
  setUi: React.Dispatch<React.SetStateAction<UiState>>;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  session: Session;
}

/** 处理单个 AgentEvent，更新 UI 状态 */
function handleAgentEvent(
  event: AgentEvent,
  ctx: EventHandlerContext,
): void {
  const { setUi } = ctx;

  switch (event.type) {
    case "session-start": {
      // 在交给 setState **之前**把字段取出来并校验：React 的 updater 是渲染期
      // 执行的，它里面抛错会直接掀掉整棵树（#3「提问直接中断」）。在这里抛，
      // 由外层 handleSubmit 的 try/catch 降级成一条系统消息。
      const tokenCount = (event.session as Session | undefined)?.tokenCount;
      if (typeof tokenCount !== "number") {
        throw new Error("session-start 事件缺少 session.tokenCount");
      }
      // 更新会话信息
      setUi((prev) => ({
        ...prev,
        tokenCount,
      }));
      break;
    }

    case "message-start":
      setUi((prev) => ({
        ...prev,
        streamingText: "",
        streamingThinking: "",
      }));
      break;

    case "text-delta":
      setUi((prev) => ({
        ...prev,
        streamingText: prev.streamingText + event.text,
      }));
      break;

    case "thinking-delta":
      // 思考过程内容流式累积 — ChatView 实时展示（💭 缩进文本）
      setUi((prev) => ({
        ...prev,
        streamingThinking: prev.streamingThinking + event.text,
      }));
      break;

    case "tool-call-start":
      setUi((prev) => ({
        ...prev,
        toolCalls: [
          ...prev.toolCalls,
          {
            id: event.toolUseId,
            name: event.name,
            input: event.input,
          },
        ],
      }));
      break;

    case "tool-call-result": {
      const result = event.result as { content: string; isError?: boolean } | undefined;
      if (!result || typeof result.content !== "string") {
        throw new Error("tool-call-result 事件缺少 result.content");
      }
      setUi((prev) => ({
        ...prev,
        toolCalls: prev.toolCalls.map((tc) =>
          tc.id === event.toolUseId ? { ...tc, result } : tc,
        ),
      }));
      break;
    }

    case "message-end":
      // 流式文本已完成，将在 setMessages 中更新
      setUi((prev) => ({
        ...prev,
        streamingText: "",
        streamingThinking: "",
      }));
      break;

    case "usage":
      setUi((prev) => ({
        ...prev,
        inputTokens: prev.inputTokens + event.inputTokens,
        outputTokens: prev.outputTokens + event.outputTokens,
        tokenCount: prev.tokenCount + event.inputTokens + event.outputTokens,
      }));
      break;

    case "compaction-start":
      setUi((prev) => ({
        ...prev,
        status: "compacting",
      }));
      break;

    case "compaction-end":
      setUi((prev) => ({
        ...prev,
        status: "running",
        tokenCount: ctx.session.tokenCount,
      }));
      break;

    case "error":
      setUi((prev) => ({
        ...prev,
        status: "error",
      }));
      break;

    case "turn-end":
    case "session-end":
      // 这些事件不直接更新 UI（由外层循环处理状态）
      break;
  }
}
