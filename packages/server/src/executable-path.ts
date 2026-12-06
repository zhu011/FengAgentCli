/**
 * @fengagent/server — PATH 上的可执行文件解析（Windows 按 PATHEXT 补后缀）。
 *
 * 单独成模块的原因：**注册表校验**（`ensureExecutable` / `probe` 的前置检查）与
 * **本机发现**（`agent-discovery.ts` 的 PATH 枚举）必须用同一套解析规则 ——
 * 否则会出现「列表里发现了 claude，注册后却拉起不到」这种前后不一致。
 *
 * 只做 `statSync` 存在性检查，**从不 spawn**：列表接口可以放心调用。
 */

import { statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

/** 解析选项（测试可覆盖 PATH / PATHEXT / 平台） */
export interface ResolveExecutableOptions {
  /** 覆盖 `PATH`（默认 `process.env.PATH`） */
  path?: string;
  /** 覆盖 `PATHEXT`（默认 `process.env.PATHEXT`；仅 Windows 生效） */
  pathext?: string;
  /** 覆盖平台判断（默认 `process.platform`） */
  platform?: NodeJS.Platform;
}

/**
 * 解析命令 → 可执行文件的真实路径。
 *
 * Windows 上裸命令按 `PATHEXT`（`.COM;.EXE;.BAT;.CMD`）补后缀，所以 `claude`
 * 解析到的是 `...\claude.cmd`（npm 全局安装的真实形状），而不是 PATH 里那份
 * 无后缀 shim；有同名 `.exe` 时优先 `.exe`（如 `kimi.exe` / `dsh-acp.exe`）。
 *
 * @param command - 命令名或路径
 * @param options - PATH / PATHEXT / 平台覆盖（测试用）
 * @returns 绝对路径；找不到返回 `null`
 */
export function resolveExecutable(
  command: string,
  options: ResolveExecutableOptions = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const pathValue = options.path ?? process.env.PATH ?? "";
  const exts =
    platform === "win32"
      ? (options.pathext ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .filter((ext) => ext !== "")
      : [""];
  const withExts = (path: string): string[] => {
    if (platform !== "win32") return [path];
    const lower = path.toLowerCase();
    if (exts.some((ext) => lower.endsWith(ext.toLowerCase()))) return [path];
    // PATH 里找到的是无后缀 shim 时，Windows 实际要的是 .cmd/.exe 那份
    return exts.map((ext) => `${path}${ext.toLowerCase()}`);
  };

  const candidates: string[] = [];
  if (isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    candidates.push(...withExts(command));
  } else {
    for (const dir of pathValue.split(delimiter)) {
      if (dir.trim() === "") continue;
      candidates.push(...withExts(join(dir, command)));
    }
  }
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // 不存在就试下一个
    }
  }
  return null;
}
