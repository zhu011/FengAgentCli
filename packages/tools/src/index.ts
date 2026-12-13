/**
 * @fengagent/tools — 工具系统
 *
 * 工具注册中心、执行器、权限检查、Hook 系统、输出截断、内置工具、MCP 集成。
 */
export { createToolRegistry } from "./registry.ts";
export type { ToolRegistry } from "./registry.ts";

export { createToolExecutor } from "./executor.ts";
export type {
  ToolExecutor,
  ToolExecutorOptions,
  ExecutionContext,
  ExecutedToolResult,
} from "./executor.ts";

export { createPermissionChecker } from "./permission.ts";
export type { PermissionChecker, PermissionCheckerOptions } from "./permission.ts";

export { createHookRegistry } from "./hooks.ts";
export type {
  HookRegistry,
  HookEvent,
  HookContext,
  HookHandlers,
  PreToolUseHook,
  PostToolUseHook,
  PreCompactHook,
  PostCompactHook,
  PreToolUseResult,
} from "./hooks.ts";

export {
  loadPermissionConfig,
  appendPermissionRule,
  removePermissionRule,
  findMatchingRule,
  PermissionConfigSchema,
  PermissionRuleSchema,
  PERMISSIONS_CONFIG_PATH,
  EMPTY_PERMISSION_CONFIG,
} from "./permission-config.ts";
export type {
  PermissionConfig,
  PermissionRule,
  PermissionAction,
  PermissionRuleMatcher,
  RemovePermissionRuleResult,
} from "./permission-config.ts";

export { truncateOutput, getOutputDir } from "./truncate.ts";
export type { TruncateResult } from "./truncate.ts";

export { fileRead } from "./builtin/file-read.ts";
export { fileWrite } from "./builtin/file-write.ts";
export { fileEdit } from "./builtin/file-edit.ts";
export { bashTool, createBashTool, describeBashTool, resolveShell, isExecutableAvailable } from "./builtin/bash.ts";
export type { ResolvedShell } from "./builtin/bash.ts";
export { sandboxTool, disposeSandbox, disposeAllSandboxes } from "./builtin/sandbox-tool.ts";
export { Sandbox, SandboxEscapeError, SANDBOX_ENV_MARKER } from "./sandbox.ts";
export type {
  SandboxOptions,
  SandboxCommandOptions,
  SandboxCommandResult,
} from "./sandbox.ts";
export { globTool } from "./builtin/glob.ts";
export { grepTool } from "./builtin/grep.ts";
export { taskTool } from "./builtin/task.ts";
export { createDispatchTaskTool } from "./builtin/dispatch-task.ts";
export type {
  DispatchTaskInput,
  DispatchTaskMetadata,
  DispatchTaskOutcome,
  DispatchTaskRequest,
  DispatchTaskHandler,
} from "./builtin/dispatch-task.ts";
export { createDispatchTasksTool } from "./builtin/dispatch-tasks.ts";
export type {
  DispatchTasksInput,
  DispatchTasksMetadata,
  DispatchTasksOutcome,
  DispatchTasksRequest,
  DispatchTasksHandler,
} from "./builtin/dispatch-tasks.ts";
export { createGroupTools } from "./builtin/group-tools.ts";
export type { GroupToolHandler, GroupToolsOptions } from "./builtin/group-tools.ts";
export {
  createEscalateApprovalTool,
  createListApprovalsTool,
  createResolveApprovalTool,
} from "./builtin/approval-tools.ts";
export type {
  ApprovalResolveOutcome,
  ApprovalScopeInput,
  ApprovalSummary,
  ApprovalToolHandlers,
} from "./builtin/approval-tools.ts";
export { memorySave } from "./builtin/memory.ts";
export { memorySearch } from "./builtin/memory.ts";
export { memoryList } from "./builtin/memory.ts";
export { skillTool, createSkillTool, createSkillLoader, skillSourceLabel } from "./builtin/skill.ts";
export type { SkillDefinition, SkillLoader, SkillLoaderOptions, SkillSource } from "./builtin/skill.ts";

// MCP 集成
export {
  McpClient,
  registerMcpTools,
  adaptMcpTool,
  adaptMcpTools,
  loadMcpConfig,
  fromAcpMcpServers,
  mcpToolName,
  sanitize,
  StdioServerConfigSchema,
  SseServerConfigSchema,
  ServerConfigSchema,
  McpServersConfigSchema,
  MCP_SERVERS_CONFIG_PATH,
  DEFAULT_MCP_TIMEOUT,
} from "./mcp/index.ts";
export type {
  McpServerStatus,
  McpServerConnection,
  McpRegistrationResult,
  StdioServerConfig,
  SseServerConfig,
  ServerConfig,
  McpServersConfig,
} from "./mcp/index.ts";

import { createToolRegistry } from "./registry.ts";
import { fileRead } from "./builtin/file-read.ts";
import { fileWrite } from "./builtin/file-write.ts";
import { fileEdit } from "./builtin/file-edit.ts";
import { bashTool } from "./builtin/bash.ts";
import { sandboxTool } from "./builtin/sandbox-tool.ts";
import { globTool } from "./builtin/glob.ts";
import { grepTool } from "./builtin/grep.ts";
import { taskTool } from "./builtin/task.ts";
import { memorySave } from "./builtin/memory.ts";
import { memorySearch } from "./builtin/memory.ts";
import { memoryList } from "./builtin/memory.ts";
import { skillTool } from "./builtin/skill.ts";

export function registerBuiltinTools(registry: ReturnType<typeof createToolRegistry>): void {
  registry.register(fileRead);
  registry.register(fileWrite);
  registry.register(fileEdit);
  registry.register(bashTool);
  registry.register(sandboxTool);
  registry.register(globTool);
  registry.register(grepTool);
  registry.register(taskTool);
  registry.register(memorySave);
  registry.register(memorySearch);
  registry.register(memoryList);
  registry.register(skillTool);
}
