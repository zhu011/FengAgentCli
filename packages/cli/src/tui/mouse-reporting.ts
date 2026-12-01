/**
 * @fengagent/cli — 鼠标上报开关
 *
 * 终端只有在应用打开了 DECSET 鼠标上报（`?1000h` / `?1002h` / `?1003h`
 * 加 `?1006h` SGR 编码）之后，才会把鼠标事件作为转义序列发给应用；一旦
 * 打开，终端自己的「拖选 → 复制」就被应用抢走了（Windows Terminal 等
 * 需要按住 Shift 才能绕过）。
 *
 * 滚轮滚动若使用鼠标上报，就必须在进入复制模式时临时关掉，退出时恢复。
 * 本模块把这对序列集中到一处，避免散落在各个组件里。
 */

/** 打开 xterm 鼠标上报（按钮事件 + SGR 坐标） */
export const MOUSE_REPORTING_ON = "\u001b[?1000h\u001b[?1006h";

/** 关闭 1000/1002/1003/1006 四种鼠标模式（含拖拽/移动上报） */
export const MOUSE_REPORTING_OFF =
  "\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l";

/** 可写的 stdout（只需要 write/isTTY） */
export interface MouseWriter {
  write(chunk: string): unknown;
  isTTY?: boolean;
}

/** 当前是否处于「应用打开鼠标上报」状态 */
let mouseReportingEnabled = false;

/** 读取鼠标上报状态（供测试与复制模式判断） */
export function isMouseReportingEnabled(): boolean {
  return mouseReportingEnabled;
}

/**
 * 显式打开/关闭鼠标上报。
 *
 * 只应在 TTY 上写转义序列；管道输出里写会把转义序列混进结果。
 */
export function setMouseReporting(
  stdout: MouseWriter | undefined,
  enabled: boolean,
): void {
  if (!stdout || stdout.isTTY === false) {
    mouseReportingEnabled = enabled;
    return;
  }
  stdout.write(enabled ? MOUSE_REPORTING_ON : MOUSE_REPORTING_OFF);
  mouseReportingEnabled = enabled;
}

/**
 * 临时挂起鼠标上报，返回恢复函数。
 *
 * 复制模式进入时调用；退出时执行返回的函数。若原本没有开启，退出时不会
 * 误开。这样无论滚轮功能是否合入，复制模式都不会被鼠标事件抢走。
 */
export function suspendMouseReporting(
  stdout: MouseWriter | undefined,
): () => void {
  const wasEnabled = mouseReportingEnabled;
  if (stdout && stdout.isTTY !== false) {
    stdout.write(MOUSE_REPORTING_OFF);
  }
  mouseReportingEnabled = false;

  return () => {
    if (!wasEnabled) return;
    if (stdout && stdout.isTTY !== false) {
      stdout.write(MOUSE_REPORTING_ON);
    }
    mouseReportingEnabled = true;
  };
}
