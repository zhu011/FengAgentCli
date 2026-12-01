/**
 * copy-mode 纯逻辑门禁：
 * 软换行（含 CJK 宽度）、光标移动、选区抽取、滚动可见性、全选。
 */

import { describe, expect, test } from "bun:test";
import {
  buildCopyLines,
  clampCursor,
  codePointWidth,
  displayWidth,
  ensureVisible,
  extractSelection,
  lineText,
  moveCursor,
  normalizeRange,
  selectAllCursor,
  selectionCharCount,
  stripAnsi,
  wrapLine,
} from "../tui/copy-mode.ts";

describe("copy-mode / 文本切行", () => {
  test("stripAnsi 去掉颜色序列", () => {
    expect(stripAnsi("\u001b[31mred\u001b[0m")).toBe("red");
  });

  test("CJK 与 ASCII 的显示宽度", () => {
    expect(codePointWidth("中".codePointAt(0)!)).toBe(2);
    expect(codePointWidth("a".codePointAt(0)!)).toBe(1);
    expect(displayWidth("中文ab")).toBe(6);
    expect(displayWidth("🙂")).toBe(2);
  });

  test("wrapLine 按显示宽度软换行，不切断代理对", () => {
    expect(wrapLine("abcdef", 4)).toEqual(["abcd", "ef"]);
    expect(wrapLine("中文中文", 4)).toEqual(["中文", "中文"]);
    expect(wrapLine("a🙂b", 2)).toEqual(["a", "🙂", "b"]);
    expect(wrapLine("", 10)).toEqual([""]);
  });

  test("buildCopyLines 标记逻辑行与最后一段", () => {
    const lines = buildCopyLines("abcdef\nxy", 4);
    expect(lines.length).toBe(3);
    expect(lines[0]).toMatchObject({ text: "abcd", logical: 0, end: false });
    expect(lines[1]).toMatchObject({ text: "ef", logical: 0, end: true });
    expect(lines[2]).toMatchObject({ text: "xy", logical: 1, end: true });
  });

  test("空文本与结尾换行都保留成可显示行", () => {
    expect(buildCopyLines("", 10)).toEqual([
      { text: "", logical: 0, end: true },
    ]);
    const lines = buildCopyLines("a\n", 10);
    expect(lines.map((l) => l.text)).toEqual(["a", ""]);
    expect(lines[1]?.logical).toBe(1);
  });
});

describe("copy-mode / 光标", () => {
  const lines = buildCopyLines("abcdef\nxy", 4);

  test("clampCursor 夹住越界行列", () => {
    expect(clampCursor(lines, { line: 99, col: 99 })).toEqual({
      line: 2,
      col: 2,
    });
    expect(clampCursor(lines, { line: -3, col: -1 })).toEqual({
      line: 0,
      col: 0,
    });
  });

  test("上下移动保留列号并夹到行尾", () => {
    expect(moveCursor(lines, { line: 0, col: 3 }, "down")).toEqual({
      line: 1,
      col: 2,
    });
    expect(moveCursor(lines, { line: 1, col: 1 }, "up")).toEqual({
      line: 0,
      col: 1,
    });
  });

  test("左右移动可跨行", () => {
    expect(moveCursor(lines, { line: 0, col: 4 }, "right")).toEqual({
      line: 1,
      col: 0,
    });
    expect(moveCursor(lines, { line: 1, col: 0 }, "left")).toEqual({
      line: 0,
      col: 4,
    });
  });

  test("home/end/top/bottom/page 移动", () => {
    expect(moveCursor(lines, { line: 1, col: 2 }, "home")).toEqual({
      line: 1,
      col: 0,
    });
    expect(moveCursor(lines, { line: 1, col: 0 }, "end")).toEqual({
      line: 1,
      col: 2,
    });
    expect(moveCursor(lines, { line: 1, col: 1 }, "top")).toEqual({
      line: 0,
      col: 0,
    });
    expect(moveCursor(lines, { line: 0, col: 1 }, "bottom")).toEqual({
      line: 2,
      col: 2,
    });
    expect(moveCursor(lines, { line: 0, col: 0 }, "page-down", 2)).toEqual({
      line: 2,
      col: 0,
    });
    expect(moveCursor(lines, { line: 2, col: 0 }, "page-up", 2)).toEqual({
      line: 0,
      col: 0,
    });
  });

  test("emoji 左右移动按码点跳转", () => {
    const emojiLines = buildCopyLines("a🙂b", 20);
    expect(moveCursor(emojiLines, { line: 0, col: 1 }, "right").col).toBe(3);
    expect(moveCursor(emojiLines, { line: 0, col: 3 }, "left").col).toBe(1);
  });
});

describe("copy-mode / 选区", () => {
  const lines = buildCopyLines("abcdefgh\n第二行", 4);

  test("normalizeRange 交换前后顺序", () => {
    expect(normalizeRange({ line: 1, col: 2 }, { line: 0, col: 1 })).toEqual({
      start: { line: 0, col: 1 },
      end: { line: 1, col: 2 },
    });
  });

  test("同一显示行内抽取子串（end 不含）", () => {
    expect(
      extractSelection(lines, { line: 0, col: 1 }, { line: 0, col: 3 }),
    ).toBe("bc");
  });

  test("跨软换行不插入换行", () => {
    // 逻辑行 "abcdefgh" 被切成 abcd / efgh
    expect(
      extractSelection(lines, { line: 0, col: 2 }, { line: 1, col: 2 }),
    ).toBe("cdef");
  });

  test("跨逻辑行保留换行", () => {
    expect(
      extractSelection(lines, { line: 0, col: 0 }, { line: 2, col: 2 }),
    ).toBe("abcdefgh\n第二");
  });

  test("反向选区自动归一", () => {
    expect(
      extractSelection(lines, { line: 2, col: 2 }, { line: 0, col: 0 }),
    ).toBe("abcdefgh\n第二");
  });

  test("空选区返回空串", () => {
    expect(
      extractSelection(lines, { line: 1, col: 2 }, { line: 1, col: 2 }),
    ).toBe("");
  });

  test("lineText 逻辑行结尾保留换行", () => {
    expect(lineText(lines, { line: 0, col: 0 })).toBe("abcd");
    expect(lineText(lines, { line: 1, col: 0 })).toBe("efgh\n");
  });

  test("selectAllCursor 指向最后一行末尾", () => {
    expect(selectAllCursor(lines)).toEqual({ line: 3, col: 1 });
    expect(extractSelection(lines, { line: 0, col: 0 }, selectAllCursor(lines))).toBe(
      "abcdefgh\n第二行",
    );
  });

  test("selectionCharCount 按码点计数", () => {
    expect(selectionCharCount("中文🙂")).toBe(3);
  });
});

describe("copy-mode / 滚动", () => {
  test("ensureVisible 保持光标在视口内", () => {
    expect(ensureVisible(0, 5, 10, 100)).toBe(0);
    expect(ensureVisible(50, 0, 10, 100)).toBe(41);
    expect(ensureVisible(99, 0, 10, 100)).toBe(90);
    // 光标在视口上方时，scrollTop 跟随光标（旧 scrollTop 已越界）
    expect(ensureVisible(5, 95, 10, 100)).toBe(5);
  });

  test("内容不足一屏时固定从 0 开始", () => {
    expect(ensureVisible(2, 5, 10, 3)).toBe(0);
  });
});
