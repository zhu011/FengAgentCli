/**
 * @fengagent/cli — TUI 复制模式覆盖层
 *
 * 进入复制模式后整个对话区切换成这份「纯文本缓冲区 + 光标/选区」视图：
 * - 没有 spinner、没有流式重绘，画面稳定，既方便键盘选择，也不会把
 *   终端的原生选区刷掉；
 * - 左侧行号 + 光标行标记，选中文字用品牌色反白；
 * - 顶部/底部固定提示，正文区域按 contentHeight 滚动。
 */

import React from "react";
import { Box, Text } from "ink";
import {
  normalizeRange,
  type CopyCursor,
  type CopyLine,
} from "./copy-mode.ts";
import { theme } from "./theme.ts";

export interface CopyOverlayProps {
  /** 复制缓冲区（已按宽度软换行） */
  lines: CopyLine[];
  /** 光标 */
  cursor: CopyCursor;
  /** 选区起点（null 表示未选择） */
  anchor: CopyCursor | null;
  /** 视口首行 */
  scrollTop: number;
  /** 正文可视行数 */
  contentHeight: number;
  /** 终端总宽度 */
  width: number;
  /** 底部状态文案（复制结果等） */
  status?: string;
}

/** 行号栏宽度（光标标记 + 4 位行号 + ` │ `） */
const GUTTER_WIDTH = 8;

/** 渲染一整行的选中/光标高亮 */
function HighlightedLine({
  line,
  index,
  cursor,
  anchor,
}: {
  line: CopyLine;
  index: number;
  cursor: CopyCursor;
  anchor: CopyCursor | null;
}): React.ReactElement {
  const isCursorLine = index === cursor.line;
  const gutter = `${isCursorLine ? "›" : " "}${String(index + 1).padStart(4, " ")} │ `;

  if (!anchor) {
    // 无选区：在光标列显示一个反白方块
    if (!isCursorLine) {
      return (
        <Text>
          <Text color={theme.subtle}>{gutter}</Text>
          <Text>{line.text}</Text>
        </Text>
      );
    }
    const col = Math.max(0, Math.min(line.text.length, cursor.col));
    const before = line.text.slice(0, col);
    const at = line.text.slice(col, col + 1);
    const after = line.text.slice(col + 1);
    return (
      <Text>
        <Text color={theme.subtle}>{gutter}</Text>
        <Text>{before}</Text>
        <Text inverse>{at || " "}</Text>
        <Text>{after}</Text>
      </Text>
    );
  }

  const { start, end } = normalizeRange(anchor, cursor);
  const inRange = index >= start.line && index <= end.line;
  const from = index === start.line ? start.col : 0;
  const to = index === end.line ? end.col : line.text.length;

  if (!inRange || from >= to) {
    return (
      <Text>
        <Text color={theme.subtle}>{gutter}</Text>
        <Text>{line.text}</Text>
      </Text>
    );
  }

  const before = line.text.slice(0, from);
  const selected = line.text.slice(from, to);
  const after = line.text.slice(to);

  return (
    <Text>
      <Text color={theme.subtle}>{gutter}</Text>
      <Text>{before}</Text>
      <Text backgroundColor={theme.brand} color="#0B1220">
        {selected}
      </Text>
      <Text>{after}</Text>
    </Text>
  );
}

/** 复制模式覆盖层 */
export function CopyOverlay({
  lines,
  cursor,
  anchor,
  scrollTop,
  contentHeight,
  width,
  status,
}: CopyOverlayProps): React.ReactElement {
  const height = Math.max(1, contentHeight);
  const maxScroll = Math.max(0, lines.length - height);
  const top = Math.max(0, Math.min(scrollTop, maxScroll));
  const visible = lines.slice(top, top + height);
  const selecting = anchor !== null;
  const footer =
    status ??
    `${selecting ? "已选择" : "未选择"} · 行 ${cursor.line + 1}/${lines.length}`;

  return (
    <Box flexDirection="column" width={width} height={height + 2}>
      <Box>
        <Text bold color={theme.brand}>
          📋 复制模式
        </Text>
        <Text color={theme.dim}>
          {" "}· ↑↓←→ 移动 · v 选择 · y/Enter 复制 · Esc 退出
        </Text>
      </Box>

      <Box flexDirection="column" height={height}>
        {visible.map((line, i) => (
          <HighlightedLine
            key={top + i}
            line={line}
            index={top + i}
            cursor={cursor}
            anchor={anchor}
          />
        ))}
        {/* 内容不足时补空行，保持覆盖层高度稳定 */}
        {Array.from({ length: Math.max(0, height - visible.length) }).map(
          (_, i) => (
            <Text key={`pad-${i}`}> </Text>
          ),
        )}
      </Box>

      <Box justifyContent="space-between">
        <Text color={theme.dim}>{footer}</Text>
        <Text color={theme.subtle}>
          {selecting ? "复制选中文本" : "复制当前行"} · {top + 1}-
          {Math.min(lines.length, top + height)}/{lines.length}
        </Text>
      </Box>
    </Box>
  );
}

/** 覆盖层最小正文高度（防止终端过矮时布局为负） */
export const MIN_COPY_CONTENT_HEIGHT = 3;

/** 由终端总行数推正文高度：标题 + 正文 + 底部提示占 2 行，留 1 行余量 */
export function copyContentHeight(terminalRows: number): number {
  return Math.max(MIN_COPY_CONTENT_HEIGHT, terminalRows - 3);
}

/** 行号栏宽度（供换行宽度计算） */
export function copyGutterWidth(): number {
  return GUTTER_WIDTH;
}
