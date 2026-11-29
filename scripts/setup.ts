#!/usr/bin/env bun
/**
 * `bun run setup` — 新用户零门槛配置入口。
 *
 * 实现放在 `packages/cli/src/setup.ts`（受 tsconfig 覆盖、可单测），这里只做进程接线：
 * 跑一遍引导，按结果设置退出码。参数 `--force` 跳过「.env 已存在」的覆盖确认。
 */
import { runSetupFromTerminal } from "@fengagent/cli/setup";

const code = await runSetupFromTerminal(process.argv.slice(2));
process.exit(code);
