/**
 * 剪贴板写入门禁：
 * 平台命令选择、OSC 52 编码、系统命令失败后的 OSC 52 兜底、
 * 无 TTY / 超大文本 / 空文本的失败路径。
 * 全部注入 runner 与 stdout，不真的启动剪贴板进程。
 */

import { describe, expect, test } from "bun:test";
import {
  OSC52_MAX_PAYLOAD,
  clipboardCommands,
  copyText,
  encodeOsc52,
  type ClipboardCommand,
  type ClipboardRunner,
} from "../tui/clipboard.ts";
import {
  MOUSE_REPORTING_OFF,
  MOUSE_REPORTING_ON,
  isMouseReportingEnabled,
  setMouseReporting,
  suspendMouseReporting,
  type MouseWriter,
} from "../tui/mouse-reporting.ts";

function fakeWriter(): MouseWriter & { output: string[] } {
  const output: string[] = [];
  return {
    isTTY: true,
    output,
    write(chunk: string) {
      output.push(chunk);
      return true;
    },
  };
}

describe("clipboard / 命令选择", () => {
  test("Windows 优先 PowerShell Set-Clipboard，clip.exe 兜底", () => {
    const commands = clipboardCommands("win32", {});
    expect(commands[0]?.command).toBe("powershell.exe");
    expect(commands[0]?.args.join(" ")).toContain("Set-Clipboard");
    expect(commands.some((c) => c.command === "clip.exe")).toBe(true);
  });

  test("macOS 用 pbcopy", () => {
    expect(clipboardCommands("darwin", {}).map((c) => c.command)).toEqual([
      "pbcopy",
    ]);
  });

  test("Linux Wayland 优先 wl-copy，X11 优先 xclip", () => {
    expect(
      clipboardCommands("linux", { WAYLAND_DISPLAY: "wayland-0" })[0]?.command,
    ).toBe("wl-copy");
    expect(clipboardCommands("linux", { DISPLAY: ":0" })[0]?.command).toBe(
      "xclip",
    );
  });

  test("未知平台返回空列表", () => {
    expect(clipboardCommands("aix", {})).toEqual([]);
  });
});

describe("clipboard / OSC 52", () => {
  test("中文按 UTF-8 base64 编码", () => {
    const seq = encodeOsc52("你好");
    expect(seq.startsWith("\u001b]52;c;")).toBe(true);
    expect(seq.endsWith("\u0007")).toBe(true);
    const payload = seq.slice("\u001b]52;c;".length, -1);
    expect(Buffer.from(payload, "base64").toString("utf8")).toBe("你好");
  });
});

describe("clipboard / copyText", () => {
  test("第一条命令成功时不再走 OSC 52", async () => {
    const writer = fakeWriter();
    const calls: string[] = [];
    const run: ClipboardRunner = async (command: ClipboardCommand) => {
      calls.push(command.command);
      return 0;
    };
    const result = await copyText("hello", {
      platform: "win32",
      env: {},
      stdout: writer,
      run,
    });
    expect(result).toMatchObject({ ok: true, method: "command" });
    expect(calls).toEqual(["powershell.exe"]);
    expect(writer.output).toEqual([]);
  });

  test("命令失败后按顺序尝试，全部失败则发 OSC 52", async () => {
    const writer = fakeWriter();
    const calls: string[] = [];
    const run: ClipboardRunner = async (command: ClipboardCommand) => {
      calls.push(command.command);
      return 1;
    };
    const result = await copyText("中文", {
      platform: "win32",
      env: {},
      stdout: writer,
      run,
    });
    expect(result).toMatchObject({ ok: true, method: "osc52" });
    expect(calls).toEqual(["powershell.exe", "clip.exe"]);
    expect(writer.output[0]).toContain("\u001b]52;c;");
    expect(writer.output[0]).toContain(
      Buffer.from("中文", "utf8").toString("base64"),
    );
  });

  test("命令抛错也继续尝试，错误汇总进 detail", async () => {
    const writer = fakeWriter();
    const run: ClipboardRunner = async () => {
      throw new Error("spawn ENOENT");
    };
    const result = await copyText("x", {
      platform: "darwin",
      env: {},
      stdout: writer,
      run,
    });
    expect(result.ok).toBe(true);
    expect(result.method).toBe("osc52");
    expect(result.detail).toContain("ENOENT");
  });

  test("stdout 不是 TTY 时不写 OSC 52", async () => {
    const writer = fakeWriter();
    writer.isTTY = false;
    const result = await copyText("x", {
      platform: "linux",
      env: {},
      stdout: writer,
      run: async () => 1,
    });
    expect(result.ok).toBe(false);
    expect(result.method).toBe("none");
    expect(writer.output).toEqual([]);
  });

  test("超过 OSC 52 上限时不发 OSC 52", async () => {
    const writer = fakeWriter();
    const huge = "a".repeat(OSC52_MAX_PAYLOAD);
    const result = await copyText(huge, {
      platform: "darwin",
      env: {},
      stdout: writer,
      run: async () => 1,
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("OSC 52");
    expect(writer.output).toEqual([]);
  });

  test("空文本直接失败，不清空用户剪贴板", async () => {
    const result = await copyText("", {
      platform: "darwin",
      env: {},
      stdout: fakeWriter(),
      run: async () => 0,
    });
    expect(result).toMatchObject({ ok: false, method: "none" });
  });
});

describe("mouse-reporting / 复制模式挂起与恢复", () => {
  test("未开启时不写 ON，只写 OFF", () => {
    const writer = fakeWriter();
    const restore = suspendMouseReporting(writer);
    expect(writer.output).toEqual([MOUSE_REPORTING_OFF]);
    expect(isMouseReportingEnabled()).toBe(false);
    restore();
    expect(writer.output).toEqual([MOUSE_REPORTING_OFF]);
  });

  test("原本开启时，退出复制模式恢复 ON", () => {
    const writer = fakeWriter();
    setMouseReporting(writer, true);
    expect(writer.output).toEqual([MOUSE_REPORTING_ON]);
    const restore = suspendMouseReporting(writer);
    expect(writer.output).toEqual([MOUSE_REPORTING_ON, MOUSE_REPORTING_OFF]);
    restore();
    expect(writer.output).toEqual([
      MOUSE_REPORTING_ON,
      MOUSE_REPORTING_OFF,
      MOUSE_REPORTING_ON,
    ]);
    setMouseReporting(writer, false);
  });

  test("非 TTY 不写转义序列", () => {
    const writer = fakeWriter();
    writer.isTTY = false;
    setMouseReporting(writer, true);
    suspendMouseReporting(writer);
    expect(writer.output).toEqual([]);
    setMouseReporting(undefined, false);
  });
});
