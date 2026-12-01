/**
 * CopyOverlay 渲染门禁：
 * 标题/快捷键提示、光标行、选区反白、滚动窗口、底部行号。
 */

import { describe, expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { CopyOverlay, copyContentHeight, copyGutterWidth } from "../tui/copy-overlay.tsx";
import { buildCopyLines } from "../tui/copy-mode.ts";

function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-9;]*m/g, "");
}

describe("CopyOverlay", () => {
  test("渲染标题、快捷键与行号", () => {
    const lines = buildCopyLines("hello\nworld", 40);
    const { lastFrame } = render(
      <CopyOverlay
        lines={lines}
        cursor={{ line: 1, col: 3 }}
        anchor={null}
        scrollTop={0}
        contentHeight={5}
        width={60}
      />,
    );
    const out = stripAnsi(lastFrame() ?? "");
    expect(out).toContain("复制模式");
    expect(out).toContain("v 选择");
    expect(out).toContain("y/Enter 复制");
    expect(out).toContain("hello");
    expect(out).toContain("world");
    expect(out).toContain("›   2 │");
    expect(out).toContain("行 2/2");
  });

  test("有选区时显示已选择与反白背景", () => {
    const lines = buildCopyLines("abcdef", 40);
    const { lastFrame } = render(
      <CopyOverlay
        lines={lines}
        cursor={{ line: 0, col: 4 }}
        anchor={{ line: 0, col: 1 }}
        scrollTop={0}
        contentHeight={5}
        width={60}
      />,
    );
    const out = stripAnsi(lastFrame() ?? "");
    expect(out).toContain("已选择");
    expect(out).toContain("复制选中文本");
    expect(out).toContain("abcdef");
    // ink-testing-library 默认不带颜色（chalk level 0），
    // 高亮片段的具体 ANSI 由真实终端负责，这里只验证文本没有被截断
  });

  test("scrollTop 控制可视窗口", () => {
    const lines = buildCopyLines(
      Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join("\n"),
      40,
    );
    const { lastFrame } = render(
      <CopyOverlay
        lines={lines}
        cursor={{ line: 5, col: 0 }}
        anchor={null}
        scrollTop={4}
        contentHeight={3}
        width={60}
      />,
    );
    const out = stripAnsi(lastFrame() ?? "");
    expect(out).toContain("line-5");
    expect(out).toContain("line-6");
    expect(out).toContain("line-7");
    expect(out).not.toContain("line-1");
    expect(out).toContain("5-7/10");
  });

  test("复制结果 status 覆盖底部提示", () => {
    const { lastFrame } = render(
      <CopyOverlay
        lines={buildCopyLines("x", 20)}
        cursor={{ line: 0, col: 0 }}
        anchor={null}
        scrollTop={0}
        contentHeight={3}
        width={40}
        status="已复制 1 字符"
      />,
    );
    expect(stripAnsi(lastFrame() ?? "")).toContain("已复制 1 字符");
  });

  test("copyContentHeight 保底 3 行，copyGutterWidth 固定", () => {
    expect(copyContentHeight(1)).toBe(3);
    expect(copyContentHeight(24)).toBe(21);
    expect(copyGutterWidth()).toBe(8);
  });
});
