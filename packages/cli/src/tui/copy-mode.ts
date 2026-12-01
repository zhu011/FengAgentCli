/**
 * @fengagent/cli — TUI 复制模式（纯逻辑）
 *
 * 本模块不依赖 React / Ink，只负责把「对话文本」切成可显示的行、维护
 * 光标与选区、抽取选区文本。这样复制行为可以在单测里完整验证，不依赖
 * 真实终端。
 *
 * 设计要点：
 * 1. 文本先按终端宽度软换行；每行记录它属于哪条逻辑行、是否为该逻辑行
 *    的最后一段。抽取选区时，软换行不插入 `\n`，逻辑行之间才插入 `\n`，
 *    因此复制出来的段落不会被终端宽度截断。
 * 2. 光标列使用 JS 字符串下标（不是显示宽度），避免 CJK/emoji 的宽度换算
 *    影响选区边界；显示宽度只在换行时使用。
 */

/** 复制缓冲区中的一行（可能是逻辑行的软换行片段） */
export interface CopyLine {
  /** 该显示行的文本 */
  text: string;
  /** 所属逻辑行下标（从 0 开始） */
  logical: number;
  /** 是否为所属逻辑行的最后一段（只有这里才补 `\n`） */
  end: boolean;
}

/** 光标位置：display line 下标 + 该行文本下标 */
export interface CopyCursor {
  line: number;
  col: number;
}

/** 光标移动方向 */
export type CopyMoveDirection =
  | "up"
  | "down"
  | "left"
  | "right"
  | "home"
  | "end"
  | "top"
  | "bottom"
  | "page-up"
  | "page-down";

/** 去掉 ANSI 转义序列（工具输出可能带颜色） */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

/** 单个码点的终端显示宽度（CJK / emoji 记 2，组合字符记 0） */
export function codePointWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp >= 0x0300 && cp <= 0x036f) return 0; // combining marks
  if (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || // CJK
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) || // Fullwidth Forms
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) || // emoji
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** 字符串的终端显示宽度 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += codePointWidth(ch.codePointAt(0) ?? 0);
  }
  return width;
}

/** 归一化一行：去 ANSI、制表符转 4 空格、去 `\r` */
function normalizeLine(line: string): string {
  return stripAnsi(line).replace(/\r/g, "").replace(/\t/g, "    ");
}

/**
 * 按显示宽度把一条逻辑行软换行。
 *
 * @param line - 逻辑行文本（可含 ANSI）
 * @param width - 最大显示宽度（>=1）
 * @returns 至少一个片段；空行返回 `[""]`
 */
export function wrapLine(line: string, width: number): string[] {
  const text = normalizeLine(line);
  const max = Math.max(1, Math.floor(width));
  if (text.length === 0) return [""];

  const segments: string[] = [];
  let current = "";
  let currentWidth = 0;

  for (const ch of text) {
    const w = codePointWidth(ch.codePointAt(0) ?? 0);
    // 当前片段放不下时先断行（宽字符本身超过 max 时仍单独成行，避免死循环）
    if (current.length > 0 && currentWidth + w > max) {
      segments.push(current);
      current = "";
      currentWidth = 0;
    }
    current += ch;
    currentWidth += w;
    if (currentWidth >= max) {
      segments.push(current);
      current = "";
      currentWidth = 0;
    }
  }

  if (current.length > 0) segments.push(current);
  return segments.length > 0 ? segments : [""];
}

/**
 * 把整段文本切成可显示的复制缓冲区行。
 *
 * @param text - 原始文本（可多行）
 * @param width - 终端可用宽度（>=1）
 */
export function buildCopyLines(text: string, width: number): CopyLine[] {
  const logicalLines = text.split("\n");
  const lines: CopyLine[] = [];

  for (let i = 0; i < logicalLines.length; i++) {
    const segments = wrapLine(logicalLines[i] ?? "", width);
    for (let j = 0; j < segments.length; j++) {
      lines.push({
        text: segments[j] ?? "",
        logical: i,
        end: j === segments.length - 1,
      });
    }
  }

  return lines.length > 0 ? lines : [{ text: "", logical: 0, end: true }];
}

/** 把光标夹到合法范围 */
export function clampCursor(lines: CopyLine[], cursor: CopyCursor): CopyCursor {
  if (lines.length === 0) return { line: 0, col: 0 };
  const line = Math.max(0, Math.min(lines.length - 1, cursor.line));
  const text = lines[line]?.text ?? "";
  const col = Math.max(0, Math.min(text.length, cursor.col));
  return { line, col };
}

/** 前一个码点的起始下标（用于 ←） */
function prevCharIndex(text: string, col: number): number {
  if (col <= 0) return 0;
  const code = text.charCodeAt(col - 1);
  // 低代理项：连同前面的高代理项一起跳过
  if (code >= 0xdc00 && code <= 0xdfff && col >= 2) return col - 2;
  return col - 1;
}

/** 后一个码点的起始下标（用于 →） */
function nextCharIndex(text: string, col: number): number {
  if (col >= text.length) return text.length;
  const code = text.charCodeAt(col);
  if (code >= 0xd800 && code <= 0xdbff && col + 1 < text.length) return col + 2;
  return col + 1;
}

/**
 * 移动光标。
 *
 * @param lines - 复制缓冲区
 * @param cursor - 当前光标
 * @param direction - 移动方向
 * @param pageSize - PageUp/PageDown 的行数（默认 10）
 */
export function moveCursor(
  lines: CopyLine[],
  cursor: CopyCursor,
  direction: CopyMoveDirection,
  pageSize = 10,
): CopyCursor {
  const maxLine = Math.max(0, lines.length - 1);
  const current = clampCursor(lines, cursor);
  const lineText = lines[current.line]?.text ?? "";

  switch (direction) {
    case "up":
      return clampCursor(lines, { line: current.line - 1, col: current.col });
    case "down":
      return clampCursor(lines, { line: current.line + 1, col: current.col });
    case "page-up":
      return clampCursor(lines, {
        line: current.line - Math.max(1, pageSize),
        col: current.col,
      });
    case "page-down":
      return clampCursor(lines, {
        line: current.line + Math.max(1, pageSize),
        col: current.col,
      });
    case "home":
      return { line: current.line, col: 0 };
    case "end":
      return { line: current.line, col: lineText.length };
    case "top":
      return { line: 0, col: 0 };
    case "bottom":
      return { line: maxLine, col: (lines[maxLine]?.text ?? "").length };
    case "left":
      if (current.col > 0) {
        return { line: current.line, col: prevCharIndex(lineText, current.col) };
      }
      if (current.line > 0) {
        const prevLine = lines[current.line - 1];
        return {
          line: current.line - 1,
          col: (prevLine?.text ?? "").length,
        };
      }
      return { line: 0, col: 0 };
    case "right":
      if (current.col < lineText.length) {
        return {
          line: current.line,
          col: nextCharIndex(lineText, current.col),
        };
      }
      if (current.line < maxLine) {
        return { line: current.line + 1, col: 0 };
      }
      return { line: current.line, col: lineText.length };
  }
}

/** 把 anchor/cursor 排成起点在前、终点在后 */
export function normalizeRange(
  a: CopyCursor,
  b: CopyCursor,
): { start: CopyCursor; end: CopyCursor } {
  if (a.line < b.line || (a.line === b.line && a.col <= b.col)) {
    return { start: { ...a }, end: { ...b } };
  }
  return { start: { ...b }, end: { ...a } };
}

/**
 * 抽取 `[start, end)` 选区文本。
 *
 * 软换行的片段直接拼接；逻辑行结尾补 `\n`。
 */
export function extractSelection(
  lines: CopyLine[],
  a: CopyCursor,
  b: CopyCursor,
): string {
  if (lines.length === 0) return "";
  const { start, end } = normalizeRange(
    clampCursor(lines, a),
    clampCursor(lines, b),
  );
  if (start.line === end.line && start.col === end.col) return "";

  let out = "";
  for (let i = start.line; i <= end.line; i++) {
    const line = lines[i];
    if (!line) break;
    const from = i === start.line ? start.col : 0;
    const to = i === end.line ? end.col : line.text.length;
    if (to > from) out += line.text.slice(from, to);
    // 只有「逻辑行结束」且后面还有选区行时才补换行
    if (i < end.line && line.end) out += "\n";
  }
  return out;
}

/** 当前行整行文本（含逻辑行末尾换行） */
export function lineText(lines: CopyLine[], cursor: CopyCursor): string {
  const line = lines[clampCursor(lines, cursor).line];
  if (!line) return "";
  return line.end ? `${line.text}\n` : line.text;
}

/** 全选：anchor=(0,0)，cursor=最后一行的末尾 */
export function selectAllCursor(lines: CopyLine[]): CopyCursor {
  const last = Math.max(0, lines.length - 1);
  return { line: last, col: (lines[last]?.text ?? "").length };
}

/**
 * 计算滚动位置，保证光标行在视口内。
 *
 * @param line - 光标所在显示行
 * @param scrollTop - 当前视口首行
 * @param height - 视口行数
 * @param total - 总行数
 */
export function ensureVisible(
  line: number,
  scrollTop: number,
  height: number,
  total: number,
): number {
  const viewHeight = Math.max(1, height);
  const maxScroll = Math.max(0, total - viewHeight);
  let top = Math.max(0, Math.min(scrollTop, maxScroll));
  if (line < top) top = line;
  if (line >= top + viewHeight) top = line - viewHeight + 1;
  return Math.max(0, Math.min(top, maxScroll));
}

/** 统计选中的字符数（按码点，便于提示） */
export function selectionCharCount(text: string): number {
  return [...text].length;
}
