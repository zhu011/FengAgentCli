/**
 * @fengagent/cli — 系统剪贴板写入
 *
 * Node/Bun 没有跨平台的剪贴板 API，TUI 又运行在 raw mode，不能依赖终端
 * 的「选中 → 右键复制」。这里提供两条通道：
 *
 * 1. **系统命令**（本地终端最稳，支持大文本）：
 *    - Windows: PowerShell `Set-Clipboard`（从 stdin 读 UTF-8 原始字节）
 *    - macOS: `pbcopy`
 *    - Linux: `wl-copy` / `xclip` / `xsel`
 * 2. **OSC 52**（终端原生协议，SSH/tmux 下也能用）：
 *    `ESC ] 52 ; c ; <base64> BEL`，由终端把内容写进系统剪贴板。
 *    终端或 tmux 可能禁用/限制长度，所以只作为兜底。
 *
 * 先试系统命令、失败再发 OSC 52：本地 Windows 上 PowerShell 能正确处理
 * 中文和超大文本；远程终端里没有这些命令时自动落到 OSC 52。
 */

import { spawn } from "node:child_process";

/** 一条剪贴板命令 */
export interface ClipboardCommand {
  command: string;
  args: string[];
}

/** OSC 52 载荷上限（base64 字符数）；超过则只走系统命令 */
export const OSC52_MAX_PAYLOAD = 100_000;

/** Windows PowerShell：不经过控制台代码页，直接从 stdin 读 UTF-8 字节 */
const WINDOWS_POWERSHELL_SCRIPT =
  "$b=[Console]::OpenStandardInput();" +
  "$ms=New-Object IO.MemoryStream;" +
  "$b.CopyTo($ms);" +
  "Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString($ms.ToArray()))";

/**
 * 按平台给出可尝试的剪贴板命令（按优先级）。
 *
 * Linux 同时给出 Wayland / X11 两条路径；不存在的命令会被逐个跳过。
 */
export function clipboardCommands(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ClipboardCommand[] {
  if (platform === "win32") {
    return [
      {
        command: "powershell.exe",
        args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_POWERSHELL_SCRIPT],
      },
      // PowerShell 不可用时的 ASCII 兜底（clip.exe 对 UTF-8 支持因版本而异）
      { command: "clip.exe", args: [] },
    ];
  }

  if (platform === "darwin") {
    return [{ command: "pbcopy", args: [] }];
  }

  if (platform === "linux") {
    const wayland: ClipboardCommand = { command: "wl-copy", args: [] };
    const x11: ClipboardCommand[] = [
      { command: "xclip", args: ["-selection", "clipboard"] },
      { command: "xsel", args: ["--clipboard", "--input"] },
    ];
    // Wayland 会话优先 wl-copy；纯 X11 会话先试 xclip/xsel，少一次失败等待
    return env.WAYLAND_DISPLAY ? [wayland, ...x11] : [...x11, wayland];
  }

  return [];
}

/** 生成 OSC 52 序列（base64 为 UTF-8 编码） */
export function encodeOsc52(text: string): string {
  const base64 = Buffer.from(text, "utf8").toString("base64");
  return `\u001b]52;c;${base64}\u0007`;
}

/** 复制结果 */
export interface CopyResult {
  ok: boolean;
  /** 使用的通道 */
  method: "command" | "osc52" | "none";
  /** 成功时是命令名/osc52；失败时是各通道的错误摘要 */
  detail?: string;
}

/** 执行剪贴板命令的注入点（测试时替换，避免真的 spawn） */
export type ClipboardRunner = (
  command: ClipboardCommand,
  input: string,
  timeoutMs: number,
) => Promise<number>;

/** 可注入的 stdout（只需要 write） */
export interface ClipboardWriter {
  write(chunk: string): unknown;
  isTTY?: boolean;
}

/** copyText 依赖（全部可注入，便于单测） */
export interface CopyDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  stdout?: ClipboardWriter;
  run?: ClipboardRunner;
  /** 单条命令超时，默认 3s */
  timeoutMs?: number;
}

/** 真实执行一条剪贴板命令，把文本写进它的 stdin */
export function runClipboardCommand(
  command: ClipboardCommand,
  input: string,
  timeoutMs: number,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let settled = false;
    const child = spawn(command.command, command.args, {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`${command.command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code ?? 1);
    });

    child.stdin.on("error", () => {
      // 命令提前退出时写 stdin 会 EPIPE，最终以 close 的退出码为准
    });
    child.stdin.end(input, "utf8");
  });
}

/**
 * 把文本写入系统剪贴板。
 *
 * 空文本直接返回失败（避免清空用户剪贴板）；命令全部失败且 stdout 是
 * TTY 时发 OSC 52；仍失败则 `ok=false`，调用方负责提示。
 */
export async function copyText(
  text: string,
  deps: CopyDeps = {},
): Promise<CopyResult> {
  if (text.length === 0) {
    return { ok: false, method: "none", detail: "没有可复制的内容" };
  }

  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const run = deps.run ?? runClipboardCommand;
  const timeoutMs = deps.timeoutMs ?? 3000;
  const failures: string[] = [];

  for (const command of clipboardCommands(platform, env)) {
    try {
      const code = await run(command, text, timeoutMs);
      if (code === 0) {
        return { ok: true, method: "command", detail: command.command };
      }
      failures.push(`${command.command} exit ${code}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push(`${command.command}: ${message}`);
    }
  }

  const payloadLength = Buffer.from(text, "utf8").toString("base64").length;
  const stdout = deps.stdout;
  if (stdout && stdout.isTTY !== false && payloadLength <= OSC52_MAX_PAYLOAD) {
    stdout.write(encodeOsc52(text));
    return { ok: true, method: "osc52", detail: failures.join("; ") || undefined };
  }

  const tooLarge = payloadLength > OSC52_MAX_PAYLOAD;
  const reason = [
    failures.join("; "),
    tooLarge ? "文本超过 OSC 52 上限" : "",
  ]
    .filter((part) => part.length > 0)
    .join("; ");

  return {
    ok: false,
    method: "none",
    detail:
      reason ||
      (tooLarge
        ? "系统剪贴板命令不可用，且文本超过 OSC 52 上限"
        : "没有可用的剪贴板通道"),
  };
}
