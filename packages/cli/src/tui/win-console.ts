/**
 * @fengagent/cli — Windows 控制台 UTF-8 适配
 *
 * Windows 中文系统默认控制台代码页为 936（GBK）。Ink TUI 以 UTF-8 向 stdout
 * 输出，若控制台输出代码页不是 65001，ConPTY 会把 UTF-8 字节按 GBK 解码，
 * 导致中文/emoji 乱码。启动时把控制台输入/输出代码页切到 65001 即可修复。
 *
 * 仅影响控制台显示，不改变任何文件读写编码。
 */

import { dlopen } from "bun:ffi";

/** 是否已尝试过（避免重复 dlopen） */
let attempted = false;

/**
 * 确保 Windows 控制台使用 UTF-8 代码页（65001）。
 *
 * 通过 bun:ffi 调用 kernel32 的 SetConsoleOutputCP / SetConsoleCP。
 * 非 Windows 平台直接返回；失败静默忽略（不影响主流程）。
 */
export function ensureWindowsConsoleUtf8(): void {
  if (process.platform !== "win32" || attempted) return;
  attempted = true;
  try {
    const kernel32 = dlopen("kernel32.dll", {
      SetConsoleOutputCP: { args: ["u32"], returns: "bool" },
      SetConsoleCP: { args: ["u32"], returns: "bool" },
    });
    kernel32.symbols.SetConsoleOutputCP(65001);
    kernel32.symbols.SetConsoleCP(65001);
  } catch {
    // 非关键路径：失败仅影响 Windows 控制台中文回显，不影响主流程
  }
}

/** ENABLE_EXTENDED_FLAGS：没有它，QuickEdit 位会被控制台忽略 */
const ENABLE_EXTENDED_FLAGS = 0x0080;
/** ENABLE_QUICK_EDIT_MODE：允许鼠标拖选、右键复制 */
const ENABLE_QUICK_EDIT_MODE = 0x0040;
/** STD_INPUT_HANDLE */
const STD_INPUT_HANDLE = -10;

/**
 * 打开/关闭 Windows 控制台的 QuickEdit（鼠标拖选）。
 *
 * Node/Bun 的 raw mode 会改写控制台输入模式，通常会关掉 QuickEdit；表现
 * 就是 TUI 里鼠标拖选没有反白、右键也不出复制菜单。进入复制模式时把
 * QuickEdit 打开，让终端恢复「拖选 → 右键复制」；退出复制模式时再关掉，
 * 避免普通 TUI 操作时误触鼠标把界面冻住。
 *
 * 仅 Windows + TTY 生效，失败静默返回 false（不影响键盘复制模式）。
 *
 * @param enabled - true 打开拖选，false 恢复 raw TUI 行为
 * @returns 是否成功修改控制台模式
 */
export function setWindowsQuickEdit(enabled: boolean): boolean {
  if (process.platform !== "win32" || !process.stdin.isTTY) return false;
  try {
    const kernel32 = dlopen("kernel32.dll", {
      GetStdHandle: { args: ["i32"], returns: "ptr" },
      GetConsoleMode: { args: ["ptr", "ptr"], returns: "bool" },
      SetConsoleMode: { args: ["ptr", "u32"], returns: "bool" },
    });
    const handle = kernel32.symbols.GetStdHandle(STD_INPUT_HANDLE);
    const modeBuf = new Uint32Array(1);
    if (!kernel32.symbols.GetConsoleMode(handle, modeBuf)) return false;
    let mode = modeBuf[0] ?? 0;
    mode |= ENABLE_EXTENDED_FLAGS;
    mode = enabled
      ? mode | ENABLE_QUICK_EDIT_MODE
      : mode & ~ENABLE_QUICK_EDIT_MODE;
    return Boolean(kernel32.symbols.SetConsoleMode(handle, mode));
  } catch {
    return false;
  }
}
