# 配置参考

## 配置优先级

从低到高（高优先级覆盖低优先级）：

1. **内置默认值**（代码中的 `DEFAULT_CONFIG`）
2. **全局配置**：`~/.fengagent/config.json`
3. **项目配置**：`./.fengagent/config.json`
4. **显式配置**：`FENG_CONFIG_FILE` 指向的文件（不依赖工作目录）
5. **环境变量**：`FENG_*` 系列变量
6. **命令行参数**：`--model`、`--port` 等

## 模型配置

| 环境变量 | 配置键 | 默认值 | 说明 |
|----------|--------|--------|------|
| `FENG_MODEL` | `model` | `claude-sonnet-4-20250514` | 主模型 ID |
| `FENG_SMALL_MODEL` | `smallModel` | `claude-haiku-3` | 小模型（压缩/摘要用） |
| `FENG_PROVIDER` | `provider` | `anthropic` | LLM 提供商 |
| `FENG_MAX_TOKENS` | `maxTokens` | `8192` | 单次生成最大 token 数 |
| `FENG_TEMPERATURE` | `temperature` | `1.0` | 生成温度（0-2） |
| `FENG_FALLBACK_MODEL` | `fallbackModel` | — | 主模型失败时的回退模型 |

## API 密钥

| 环境变量 | 说明 |
|----------|------|
| `ANTHROPIC_API_KEY` | Anthropic API 密钥 |
| `OPENAI_API_KEY` | OpenAI API 密钥 |
| `OPENAI_COMPATIBLE_API_KEY` | OpenAI 兼容 API 密钥 |
| `OPENAI_COMPATIBLE_BASE_URL` | OpenAI 兼容 API 地址 |
| `OPENAI_COMPATIBLE_MODEL` | OpenAI 兼容模型 ID |
| `GOOGLE_API_KEY` | Google Gemini API 密钥 |
| `AWS_BEDROCK_REGION` | AWS Bedrock 区域 |
| `AWS_ACCESS_KEY_ID` | AWS 密钥 ID |
| `AWS_SECRET_ACCESS_KEY` | AWS 密钥 |

## 上下文配置

| 环境变量 | 配置键 | 默认值 | 说明 |
|----------|--------|--------|------|
| `FENG_CONTEXT_WINDOW` | `contextWindow` | `200000` | 上下文窗口大小（token） |
| `FENG_COMPACT_THRESHOLD` | `compactThreshold` | `0.85` | 压缩触发阈值（占窗口比例） |
| `FENG_COMPACT_KEEP_TOKENS` | `compactKeepTokens` | `8000` | 压缩后保留的近期 token 数 |
| `FENG_COMPACT_BUFFER` | `compactBuffer` | `20000` | 压缩缓冲区大小 |
| `FENG_DISABLE_COMPACT` | `disableCompact` | `false` | 禁用自动压缩 |
| `FENG_TOOL_OUTPUT_MAX_CHARS` | `toolOutputMaxChars` | `2000` | 工具输出最大字符数 |

## RSI 自省与自改进配置（P0 自省卡 / P1 验证闸）

| 环境变量 | 默认值 | 说明 |
|----------|--------|------|
| `FENG_REFLECT_INJECT` | `on` | 自省注入开关；`off` 一键关闭（自省卡与 `prompt-overlay.md` 两段都不注入） |
| `FENG_REFLECT_MAX_CARDS` | `5` | 单次注入卡片条数上限（硬预算） |
| `FENG_REFLECT_MAX_TOKENS` | `600` | 单次注入 token 上限（硬预算） |
| `FENG_REFLECT_TTL_MS` | `1209600000`（14 天） | 自省卡存活期，到期不再注入并可清理。**已接线**：三处装配点（server 运行态 / ACP 模式 / eval 产卡跳）都经 `resolveReflectStoreOptions()` 把该值传给 `ReflectionStore`，改这个变量即改变新卡的过期时间（见 `docs/RSI-USAGE.md` §6.4） |

数据落点（默认 `<数据根>/reflect/`）：`reflections.db`（卡片 + 事件流）、
`prompt-overlay.md`（验证闸采纳后写回的唯一落点）、`experiments/`、`experiments.jsonl`
（实验台账，拒绝也留痕）。详见 `docs/EVALUATION.md` 第 4 节；日常操作见 `docs/RSI-USAGE.md`。

## 运行历史保留（P3-3）

| 环境变量 | 默认值 | 说明 |
|----------|--------|------|
| `FENG_RUN_HISTORY_TTL_DAYS` | `30` | 智能体运行历史保留天数；`0` / `off` / `forever` = 永久保留 |
| `FENG_RUN_HISTORY_AUTO_CLEAN` | `on` | 自动清理巡检开关（启动一次 + 每 6 小时）；`off` 只保留手动清理 API |

清理口径：默认只清**终态派单 + 非 running 会话**，群消息需显式 `kinds:["group"]` 才清。
手动入口 `POST /api/agents/:id/runs/cleanup`（`dryRun` 可预演），契约见 `docs/RUN-HISTORY.md`。

## 服务配置

| 环境变量 | 配置键 | 默认值 | 说明 |
|----------|--------|--------|------|
| `FENG_SERVER_PORT` | `serverPort` | `3000` | HTTP 服务端口 |
| `FENG_SERVER_HOST` | `serverHost` | `127.0.0.1` | HTTP 服务监听地址 |
| `FENG_CORS_ORIGIN` | `corsOrigin` | `*` | CORS 允许来源 |
| `FENG_WEB_UI_PORT` | — | `5180` | Vite dev server 端口（仅 dev 模式） |

## 工具与权限配置

| 环境变量 | 配置键 | 默认值 | 说明 |
|----------|--------|--------|------|
| `FENG_AUTO_APPROVE_TOOLS` | `autoApproveTools` | `false` | 自动批准所有工具执行 |
| `FENG_ALLOWED_TOOLS` | `allowedTools` | `*` | 允许的工具列表（逗号分隔） |
| `FENG_DENIED_TOOLS` | `deniedTools` | — | 禁止的工具列表（逗号分隔） |
| `FENG_BASH_TIMEOUT` | `bashTimeout` | `120000` | `bash` 工具命令超时（毫秒）。该工具在 Windows 上由 PowerShell 执行（`pwsh` → `powershell.exe` → `cmd.exe` 次序解析），其它平台由 `$SHELL` 执行，详见 `docs/MODULES.md` 的「`bash` 工具的解释器」 |
| `FENG_MAX_TOOL_CONCURRENCY` | `maxToolConcurrency` | `10` | 工具最大并行数 |
| `FENG_MAX_TURNS` | `maxTurns` | `50` | 单次对话最大轮次 |

### 死循环防护（Agent Loop）

模型陷入重复调用时空耗 token 与时间，下面几个阈值决定何时强制终止本轮对话。
它们只作用于**单轮对话内**的计数，可通过环境变量按场景收紧或放宽。

| 环境变量 | 默认值 | 说明 |
|----------|--------|------|
| `FENG_MAX_IDENTICAL_TOOL_RESULTS` | `3` | 同一「工具 + 入参 + 结果」重复出现的次数上限。逐字节相同的调用不携带新信息，达到上限即终止（覆盖「反复读同一个被截断的文件」） |
| `FENG_MAX_NO_PROGRESS_STEPS` | `5` | 连续「无进展」步数上限。一步有进展 = 至少产生一个首次出现且非错误的结果 |
| `FENG_MAX_SAME_TARGET_READS` | `6` | 同一路径被只读工具重复读取的次数上限（期间没有成功的变更类调用）。覆盖「反复读同一文件的不同片段」 |
| `FENG_MAX_WALL_CLOCK_MS` | `600000` | 单轮对话 wall-clock 上限（毫秒），`<= 0` 关闭。兜底防止对话无限期挂起 |

此外还有两条与阈值无关的规则：

- **不可恢复的错误立即结算**：工具需要人工审批但当前运行**既没有审批通道、也不在
  预授权宿主上**时，模型改参或重试都过不去，循环直接结束并给出原因，而不是把这一轮
  喂回模型空转。（哪些宿主算预授权见下节。）
- **连续 3 轮工具全部失败即终止**：应对「模型陷入失败重试循环」的经典形态。

### 工具审批在各宿主上的行为

工具请求审批（`ask`：bash 等自带 `checkPermissions` 的工具、破坏性工具、配置里的
`ask` 规则）时，按宿主能力分三种处理：

| 宿主 | 审批通道 | 行为 |
|------|----------|------|
| CLI TUI | 终端审批弹窗（五键） | 允许 / 改参后允许（编辑入参 JSON）/ 本会话总允许 / 永久允许（写 `permissions.json`）/ 拒绝，见 [MCP-PERMISSIONS.md](./MCP-PERMISSIONS.md) |
| WebUI（HTTP/SSE） | 右上角检查器面板 | 审批卡片，入参 JSON 可编辑 |
| Multica（`fengagent acp`，stdio） | ACP `session/request_permission` | 审批请求转发给守护进程，再由守护进程透出/决策；守护进程不支持或超时时按“宿主未表态”放行 |
| 子 Agent（task 工具） | 无 | 不静默提权：无回调即拒绝 |

ACP 路径的细节：`fengagent acp` 在 `session/prompt` 期间会把审批作为
`session/request_permission` 请求发给宿主，宿主回 `optionId`（`allow-once` /
`approve_once` / `reject-once`，`outcome: cancelled` 视为拒绝）。宿主不支持该方法、
返回未知选项或超时（默认 120s）时，按**宿主未表态**放行并在工具结果上打
`metadata.permissionPreAuthorized = true` 留痕 —— 这条兜底保证「用户驱动 + 工作目录
隔离」的宿主里 bash 等工具始终可用（此前无回调会被判不可恢复并直接终止整轮对话）。

## 高级配置

| 环境变量 | 配置键 | 默认值 | 说明 |
|----------|--------|--------|------|
| `FENG_CONFIG_FILE` | — | — | 显式指定配置文件路径（最高文件层，不依赖工作目录）；用于宿主在空工作目录里拉起运行时的场景 |
| `FENG_DATA_DIR` | `dataDir` | `.fengagent-cordis`（相对 workdir） | 数据存储目录（refactor/cordis 分支默认数据根；`~/.fengagent` 为 main 遗留数据根，仅作导入源/只读回退） |
| `FENG_MAIN_DATA_DIR` | — | — | 显式指定 main 遗留数据根（导入源）。探测顺序：`FENG_MAIN_DATA_DIR` → `<workdir>/.fengagent` → `~/.fengagent` → `<workdir>/data`，首个含 `sessions.db`/`graph.jsonl` 者胜 |
| `FENG_LOG_LEVEL` | `logLevel` | `info` | 日志级别（debug/info/warn/error） |
| `FENG_LOG_DIR` | — | `<dataRoot>/logs` | 日志目录 |
| `FENG_MCP_SERVERS` | — | — | MCP 服务器配置（JSON 格式） |
| `FENG_MARKET_CATALOG_URL` | — | jsDelivr 镜像 → 源站 | 插件市场目录源覆盖（首个源，e2e 也用它注入本地 fixture） |
| `FENG_NPM_REGISTRY` | — | `https://registry.npmjs.org` | 市场安装/分档探测的 npm registry（国内可换镜像） |
| `FENG_MARKET_PROBE` | — | `1` | 市场列表分档探测（按 registry `/latest` 元数据确认 A/B/C；`0` 关闭 → 目录里无协议字段时全部按 B hint） |
| `FENG_PLUGIN_BOOT` | — | 开 | 设为 `0`（也认 `false`/`off`/`no`）跳过启动期 host 插件装载；用于排障或临时「只装不跑」 |

**配置读取优先级（全链）**：`FENG_CONFIG_FILE`（显式路径，最高文件层）> `.fengagent-cordis/config.json`（分支级，`/model` `/provider` 只写这里）>
项目 `.fengagent/config.json` > 全局 `~/.fengagent/config.json`（其后是环境变量 → CLI 参数）。

## 多工作目录下的凭据可见性

Provider 凭据默认从**当前工作目录**向上的配置层解析。某些宿主（如 Multica）
每次对话都会在一个**全新的空工作目录**里拉起 `fengagent acp`，此时 cwd 下
没有 `.fengagent/config.json`，凭据必须在工作目录之外可见，否则进程会在启动
阶段因缺少 API Key 退出（宿主侧表现为「运行时初始化失败」）。

三种做法（任选其一）：

1. **补齐全局配置**（推荐）：在已配置好的项目目录执行

   ```bash
   fengagent runtime install
   ```

   它会把项目级 Provider 凭据**补齐**到 `~/.fengagent/config.json`（只补缺失项，
   不覆盖已有值），使任意工作目录都能解析到凭据；加 `--no-global-config` 可跳过。

   > 同一条命令的**启动命令**默认写绝对路径（编译二进制 > 全局命令的真实路径 >
   > node/bun 解释器 + 源码入口），因为 Multica 守护进程用它自己的 PATH spawn
   > 运行时，`~/.bun/bin` / npm 全局 bin 通常不在其中。裸名 `fengagent` 只做兜底
   > 并打印警告；注册前还会在「干净 PATH」（只有系统目录）下校验可执行性。
   > 接入前置：`multica setup` / `multica login` → `multica daemon restart` →
   > `multica runtime list`。

2. **显式指定配置文件**：设置 `FENG_CONFIG_FILE=/path/to/config.json`。

3. **由宿主注入环境变量**：如 `OPENAI_COMPATIBLE_API_KEY` /
   `OPENAI_COMPATIBLE_BASE_URL`（宿主的运行时/智能体自定义环境变量）。

如果凭据仍然解析不到，`fengagent acp` 不再让进程静默退出，而是把「查了哪些位置 +
怎么修」写进 stderr，并让建立会话的请求返回同一条可执行原因，宿主可以直接透出。

## 配置文件格式

### 全局配置（`~/.fengagent/config.json` — main 遗留，本分支仅只读回退）

```jsonc
{
  "model": "claude-sonnet-4-20250514",
  "smallModel": "claude-haiku-3",
  "provider": "anthropic",
  "maxTokens": 8192,
  "temperature": 1.0,
  "contextWindow": 200000,
  "compactThreshold": 0.85,
  "compactKeepTokens": 8000,
  "disableCompact": false,
  "autoApproveTools": false,
  "allowedTools": "*",
  "bashTimeout": 120000,
  "maxTurns": 50,
  "logLevel": "info"
}
```

### 项目配置（`./.fengagent/config.json` — main 遗留，本分支仅只读回退；写入层为 `.fengagent-cordis/config.json`）

```jsonc
{
  "model": "claude-sonnet-4-20250514",
  "allowedTools": "file-read,file-write,file-edit,bash,glob,grep"
}
```

### 权限规则（`./.fengagent/permissions.json`）

```json
{
  "rules": [
    { "tool": "bash", "action": "ask", "reason": "Shell commands require approval" },
    { "tool": "file-write", "action": "ask" },
    { "tool": "file-edit", "action": "ask" },
    { "tool": "task", "action": "ask" },
    { "tool": "*", "action": "allow" }
  ],
  "cache": true
}
```

权限 action 值：
- `allow` — 自动批准
- `deny` — 自动拒绝
- `ask` — 询问用户（CLI 弹框 / WebUI SSE 推送）

> WebUI 检查器的「全局权限规则」可以直接撤销这里的规则，撤销后立即生效（恢复每次询问），
> 不必再手改文件或重启。见 [MCP-PERMISSIONS.md](./MCP-PERMISSIONS.md)。

### MCP Server 配置（`./.fengagent/mcp-servers.json`）

> ⚠️ **顶层是「服务器名 → 配置」的平铺结构**，不要包 `"servers": {}` 层——
> 多包一层会解析失败、一个 MCP 工具都不注册。小白向说明见
> [MCP-PERMISSIONS.md](./MCP-PERMISSIONS.md)。

```json
{
  "filesystem": {
    "type": "stdio",
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/dir"],
    "env": {},
    "timeout": 30000,
    "enabled": true
  },
  "github": {
    "type": "stdio",
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-github"],
    "env": {
      "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_..."
    }
  }
}
```

或通过环境变量（同样平铺，按服务器名与文件浅合并覆盖）：

```bash
export FENG_MCP_SERVERS='{"filesystem":{"command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","/tmp"]}}'
```

### Agent 定义（`./.fengagent/agents/*.md`）

```markdown
---
name: code-reviewer
description: 代码审查专家
model: claude-sonnet-4-20250514
tools:
  - file-read
  - grep
  - glob
max_turns: 20
---

你是一个代码审查专家。你的职责：
1. 阅读代码并识别潜在 bug
2. 检查代码风格和最佳实践
3. 提出改进建议
```

### 插件（Cordis 插件模型）

本分支的插件是 **Cordis 插件**（函数 / 类 / 对象三种形态），通过 `ctx.plugin(plugin, config)` 装载；
插件声明 `inject` 依赖的服务，依赖就绪后才 start（声明式装配、顺序无关）。内置插件
`feng.model / feng.tools / feng.strategy / feng.context / feng.storage / feng.loop /
feng.graph / feng.events / feng.rebuild` 分别挂到 `ctx.*` 服务（见 [EXTENDING.md](./EXTENDING.md)）。

用户插件以模块路径装载：

```typescript
// 示例：.fengagent/plugins/my-plugin.ts
import type { Context } from "@fengagent/cordis";

export default function myPlugin(ctx: Context, config: { greeting?: string }) {
  // 依赖注入：声明需要 ctx.tools / ctx.graph，就绪后才执行
  ctx.inject(["tools", "graph"], () => {
    // 注册自定义工具到 ctx.tools；同时接入对话图 ctx.graph
    ctx.tools.register({ /* ToolDefinition */ });
  });
}
```

```typescript
// 装配：createRuntime({ plugins: [{ id: "./.fengagent/plugins/my-plugin.ts", config: { greeting: "hi" } }] })
```

> 兼容：旧的 `.fengagent/plugins/<name>/index.ts`（导出 `FengPlugin` 类）加载器
> （`packages/agent/src/plugin-loader.ts`）仍可用（经适配器薄包裹），但**推荐走 Cordis 插件**。

### Skills（团队级共享 + 本目录覆盖）

技能按三层合并，**同名高优先级覆盖低优先级**：

| 层 | 位置 | 可写 | 说明 |
|---|---|---|---|
| `builtin` | 代码内置 4 个（code-review / debug / refactor / test） | 否 | 可覆盖、可停用、不可删改 |
| `team` | `~/.fengagent-cordis/skills/*.md`（`FENG_TEAM_HOME` 可改根） | 是 | **团队级共享**：同机同用户、跨 workdir 一套 |
| `project` | `<workdir>/.fengagent/skills/*.md`（旧目录，只读兼容）+ `<数据根>/skills/*.md` | 是（手工） | 本目录覆盖，优先级最高 |

停用名单在 `<team>/skills.json`（`{ "version": 1, "disabled": ["name"] }`），对三层都生效：
停用后 `skill` 工具（list/load）与 TUI `/skill` 都不再列出/加载它。

```markdown
---
name: code-review
description: 代码审查技能
trigger: review|审查|code review
---

你正在进行代码审查。请关注：
- 边界条件处理
- 错误处理完整性
- 类型安全
- 性能问题
```

WebUI 的团队页「技能库」走 `/api/skills` 管理这套技能：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/skills?merge=1` | 三层合并视图（`source` / `shadowed` / `layers[].overriddenBy` / `errors`） |
| GET | `/api/skills` | 只回团队层 |
| GET | `/api/skills/:name` | 详情（含 prompt 正文） |
| POST | `/api/skills` | 新建团队技能（团队层重名 409） |
| PATCH/PUT | `/api/skills/:name` | 改 `description/trigger/prompt/enabled`（名称锁定；改内置=创建团队级同名覆盖） |
| DELETE | `/api/skills/:name` | 删团队技能；内置/本目录 409（用「恢复默认」） |
| POST | `/api/skills/:name/reset` | 恢复默认（移除团队覆盖 + 解除停用） |

错误体统一 `{ "error": { "message": "...", "code": "bad_request|not_found|conflict|not_editable|internal" } }`。

## 命令行参数

| 参数 | 说明 |
|------|------|
| `--model <id>` | 指定模型 |
| `--port <n>` | 指定服务端口 |
| `--session <id>` | 恢复已有会话 |
| `--version` | 显示版本信息 |
| `serve` | WebUI 服务模式 |
| `--print "问题"` | 非交互模式（stdin → stdout） |
| `acp` | ACP 服务模式（Multica 运行时集成）：**stdio JSON-RPC**，stdout 专用协议、日志走 stderr |
| `--acp-http` | 与 `acp` 同用：改走 HTTP + SSE（人工调试 / WebUI），端口见 `FENG_ACP_PORT` |
| `runtime install` | 注册为 Multica 本地运行时，并把项目凭据补齐到全局配置 |
| `runtime uninstall` | 移除 Multica 本地运行时注册 |
| `--no-global-config` | 与 `runtime install` 同用：跳过凭据补齐 |
| `--dev` | 与 `runtime install` 同用：不要求全局安装，注册当前源码入口（`bun run <repo>/packages/cli/src/entry.ts acp`）；注册与该检出目录绑定 |

## TUI 命令：`/provider`（配置 Provider）

在 CLI 交互模式（`bun run packages/cli/src/entry.ts`）中，用 `/provider` 查看或切换 LLM Provider，
无需修改环境变量、无需重启：

| 命令 | 说明 |
|------|------|
| `/provider show` | 显示当前 provider / baseUrl / model；apiKey 只显示前 4 位 + `****` |
| `/provider set <type>` | 配置 Provider。type ∈ `anthropic` / `openai` / `openai-compatible` / `google` |
| `/provider set <type> --api-key X --base-url Y --model Z` | 参数直接传值；缺省项会逐项提示输入 |

### 行为说明

- **持久化路径**：写入分支级 `./.fengagent-cordis/config.json`（与现有配置 deepMerge 合并，保留其他键；
  main 的 `.fengagent/config.json` 只读回退，不被覆盖）；下次启动 `loadConfig` 自动读取。
- **立即生效**：配置后自动调用 `createClientFromEnv` 重建 LLM Client，并通过
  `ReloadableLLMClient.setClient` 热替换到当前 Agent（`packages/llm/src/reloadable.ts`），
  无需重建 Agent；下一条消息即走新 Provider。
- **示例（DeepSeek）**：
  ```bash
  /provider set openai-compatible \
    --api-key sk-xxx \
    --base-url https://api.deepseek.com \
    --model deepseek-v4-pro
  ```
- **安全约定**：apiKey 全程不回显明文（输入时回显 `*`，展示时 `前4位****`），
  不写入运行日志 / llm-trace。

对应配置键：`provider`、`anthropicApiKey/BaseUrl`、`openaiApiKey/BaseUrl`、
`openaiCompatibleApiKey/BaseUrl/Model`、`googleApiKey/BaseUrl`、`model`。

## TUI 命令：`/model`（切换模型）

`/model` 查看 / 切换当前 Provider 的模型，持久化并立即生效（复用 `/provider` 的
`config + ReloadableLLMClient` 热替换链路）：

| 命令 | 说明 |
|------|------|
| `/model list` | 列出当前 Provider 实际可用/已配置的模型。openai-compatible 会尝试拉取 `{baseUrl}/models` 真实目录（3s 超时），失败或未配置时回退到常见模型目录并标注当前模型 |
| `/model <id>` | 切换模型：写入 `config.model`（openai-compatible 同时写 `openaiCompatibleModel`）→ 持久化到 `./.fengagent-cordis/config.json` → `reloadProvider` 重建并热替换 LLM Client → 更新当前会话 `session.model` |

### 生效链路

1. **持久化**：`writeConfigFile({ model, openaiCompatibleModel? })` 写入分支级 `./.fengagent-cordis/config.json`；
2. **热替换**：`reloadProvider`（`packages/cli/src/create-agent.ts`）重建 LLM Client 并 `setClient` 原子替换；
3. **会话同步**：App 层把 `newModel` 写回 `session.model`；Agent Loop
   （`packages/agent/src/loop.ts`）每次 LLM 请求都以 `session.model` 作为 `request.model`，
   因此后续对话真实走新模型（所有 Provider 的 client 均优先使用 `request.model`）。

> 提示：`/model list` 在 openai-compatible 下返回的是服务端真实模型目录（如 DeepSeek 的
> `deepseek-chat` / `deepseek-reasoner`），非硬编码列表。

## 测评模块（`bun run eval`）

读取 LLM Trace 日志（`<数据根>/logs/llm-trace-{date}.jsonl`）分析工具成功率 / 任务完成率 /
错误率 / Token 用量 / KV Cache 命中率 / 模型对比，报告输出 `<数据根>/logs/eval-report-{date}.md`：

| 命令 | 说明 |
|------|------|
| `bun run eval` | 分析今天的日志 |
| `bun run eval --date=2026-08-16` | 分析指定日期 |
| `bun run eval --all` | 分析全部日志 |
| `bun run eval --file=<路径>` | 分析指定文件 |
| `bun run eval --exclude-model=test-model,custom-model` | 排除某些模型（如测试 mock） |
| `bun run eval --optimize` | 分析 + 自优化诊断（建议落盘 `<数据根>/optimizations/optimization-{日志日期}.md`） |
| `bun run eval --judge` | 全链路评测：测试集 → analyze → LLM-judge → diagnose → 建议报告 |

> 两处 `{date}` 含义不同：`eval-report-{date}.md` 的 date 是**生成日**（跑 eval 的当天），
> `optimization-{date}.md` 的 date 是**被分析日志的日期**（`--all` 时逐日志各落一份）。
> 观测 / 调用链章节与调试入口见 [EVALUATION.md](./EVALUATION.md)（WebUI 观测页 / 评测页与命令行同源）。

## 事件溯源 CLI（`scripts/events-migrate.ts`）

把 `packages/events` 的导出 / 导入 / 重建 / 对账能力暴露为命令行（数据根默认
`<workdir>/.fengagent-cordis`，可用 `FENG_DATA_DIR` 覆盖）：

| 命令 | 说明 |
|------|------|
| `bun run scripts/events-migrate.ts list` | 列出有事件日志的会话 |
| `bun run scripts/events-migrate.ts verify [--session <id>]` | 事件链校验 + 双写对账（投影 === 读模型） |
| `bun run scripts/events-migrate.ts export [--dir <目录>] [--session <id>]` | 整库/单会话导出可移植事件文件 |
| `bun run scripts/events-migrate.ts import <目录>` | 导入可移植事件文件（幂等去重，只写事件日志） |
| `bun run scripts/events-migrate.ts rebuild [--prune]` | 以事件为准重建读模型（SQLite 降级为读模型） |

完整的小白操作步骤与预期输出见 [GUIDE-CORDIS.md](./GUIDE-CORDIS.md) 第 14 节。
