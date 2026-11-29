# 智能体级 MCP（P3-2）

> 状态：已落地（refactor）。配置 CRUD + 派单注入 + 降级 + 单测/端到端用例。
>
> 面向：后端（API/注入）、前端（agent 配置页「MCP」区）、验收。

## 1. 数据模型：`agents/<id>/mcp.json`

MCP server **定义**跟着 agent 目录走（与 `agent.md` / `config.json` 同一口径：目录即真相、可 git、可手改、删目录即下线），不新开表、不需要迁移。

```json
{
  "version": 1,
  "servers": {
    "github": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_TOKEN": "ghp_xxx" },
      "timeout": 30000,
      "enabled": true,
      "description": "GitHub 仓库/Issue/PR"
    },
    "docs": {
      "type": "sse",
      "url": "https://mcp.example.com/sse",
      "headers": { "Authorization": "Bearer xxx" },
      "enabled": true
    }
  }
}
```

- **server 名**：`^[a-z0-9][a-z0-9._-]{0,63}$`。名字会进工具名 `mcp__<server>__<tool>`，所以不合法字符一律拒（400）。
- **`enabled`**：停用的 server 留在文件里但不注入；`config.json.mcp` 只同步启用中的名字（兼容视图，与 `config.skills` 同构）。
- **凭据**：`env` / `headers` 是敏感材料，文件按 `0600` 写；所有读接口只回 **key**（`envKeys` / `headerKeys`），不回值。补丁里 `****` 表示「沿用旧值」。

## 2. API（`/api/agents/:id/mcp`）

错误体与其它接口一致：`{error:{message,code}}`；code：`invalid_config`(400) / `conflict`(409) / `not_found`(404) / `agent_not_found`(404)。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/agents/:id/mcp` | 列表：`[{name,type,enabled,target,args,envKeys,headerKeys,timeout,description,mounted,updatedAt}]` |
| POST | `/api/agents/:id/mcp` | 新增。body `{name, config:{...}}` 或扁平 `{name, type, command, args, env}`；重名 409 |
| PUT | `/api/agents/:id/mcp` | 全量替换。body `{servers:{name:config}}`（也接受裸映射） |
| PATCH | `/api/agents/:id/mcp/:name` | 改配置 / 启停（`{enabled:false}`）；`****` 保留旧敏感值；传输类型不可改 |
| DELETE | `/api/agents/:id/mcp/:name` | 删除定义 |
| POST | `/api/agents/:id/mcp/:name/probe` | 真连一次：`{name,status:"connected"\|"error",toolCount,tools:[...],error?}`（前端「测试连接」/状态灯用） |

`GET` 的 `mounted` 来自 `config.json.mcp`；新增/启用会把它同步进名单，停用/删除会摘掉 —— 旧详情页与派单读同一字段，不会出现「界面显示挂了、派单没注入」。

## 3. 派单注入

触发条件：`{agent}` 派单（按 runtime 直派没有 agent 配置可依，不注入）。配置来源：该 agent `mcp.json` 中 `enabled !== false` 的 server。

| 目标协议 | 注入通道 | 说明 |
|---|---|---|
| `acp`（dsh / kimi / fengagent / …） | `session/new`、`session/resume` 的 `mcpServers` 字段 | 协议原生字段。**fengagent 自己的 ACP 桥已消费**（会话级连上 MCP server，工具进该会话的 Agent 工具表，会话结束断开）；dsh 会忽略该字段（它不接受非空 `mcpServers`），此时会话照常建立、只是没有 MCP 工具 |
| `claude-stream-json` | `claude -p ... --mcp-config <json>` | Claude Code 原生能力，`mcpServers` 映射直接内联，不落盘 |
| 其它 / 未知协议 | —— | 产出 `unsupported_mcp` 警告事件 |

### 命名空间防冲突

工具名统一 `mcp__<server>__<tool>`。两个 server 名清洗后可能相同（`a.b` 与 `a_b` 都变 `a_b`），注入前统一分配别名：先到先得，后来者 `a_b-2`、`a_b-3`。别名同时用于 ACP 载荷、`--mcp-config` 与事件文案，目标侧看到的名字唯一。

### 降级（不是新的派单失败原因）

以下情况都只记一条 `task/mcp` 事件，任务照常派发/跑完：

- 未配置 MCP（静默，无事件）；
- `mcp.json` 读失败 / 格式坏（`mcp_config_error`）；
- 目标协议不支持（`unsupported_mcp`）；
- 某个 MCP server 连不上（由目标 runtime 自行降级；fengagent ACP 桥会记 `MCP 降级` 日志，工具表里就没有它）。

`task/mcp` 事件示例：`注入 MCP server: github, docs（协议 acp）`。

## 4. 验证

```bash
bun test packages/agent/src/__tests__/mcp-store.test.ts          # 仓 + 注入计划（11）
bun test packages/server/src/__tests__/agent-mcp-api.test.ts     # CRUD + 真连探测（6）
bun test packages/server/src/__tests__/agent-mcp-dispatch.test.ts # 真注入端到端（4）
```

端到端用例不是 stub：派单 → fake ACP runtime 收到 `mcpServers` → 用 MCP SDK 真连 `fake-mcp-server.ts` → 回显 `mcp_tools=fake-mcp:echo`；坏 server 同时存在时派单仍 `replied`。

## 5. 前端落点（KG）

agent 配置页「MCP」区：

- 列表：名字 / 传输（stdio·sse）/ 目标（command 或 url）/ 启用开关 / `mounted` 徽标；
- 增删改：stdio 填 command+args+env（值只显示 `****`，保存时原样回传表示不改）；sse 填 url+headers；
- 状态：`POST .../probe` 手动测，显示 `connected · N tools` 或错误原因；派单时是否注入看任务时间线的 `task/mcp` 事件。
