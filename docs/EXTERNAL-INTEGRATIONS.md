# 外部平台集成 —— 方案（待 owner 勾选）

> 状态：**方案，未实现**。P3-2 的另一半。目标是把「集成外部平台」从一句需求收敛成可勾选的清单。
>
> 前置事实：智能体级 MCP 配置已落地（见 `docs/MCP-INTEGRATION.md`），所以「预置 MCP server + 凭据引用」这条最便宜的接入路径已经可用。

## 1. 三种接入形态

| 形态 | 是什么 | 成本 | 适合 |
|---|---|---|---|
| **A. MCP 预置** | 把一个现成 MCP server 作为「集成模板」写进 agent 的 `mcp.json`（command/args + 凭据引用），运行时连上就有工具 | 低（复用 P3-2，1 个模板 ≈ 半天） | GitHub、Notion、Linear、数据库等「有现成 MCP server」的平台 |
| **B. 原生连接器** | 平台 SDK/REST + OAuth/token + 事件 webhook 进 FengAgent（工具 + 触发器） | 中高（每平台 2–5 天） | Slack / 飞书 / 钉钉这类「要双向（收消息 + 发消息）」的平台 |
| **C. 通用 Webhook 桥** | 一个入站 `/api/integrations/:id/webhook`（签名校验 + 事件落库）+ 一个出站 HTTP 工具 | 低中（1–2 天） | 任何「只想被通知 / 只想推一条消息」的场景 |

**推荐：A 先交付（立即可用），B 按 owner 勾选补 1–2 个，C 作为兜底。**

## 2. 候选平台清单

| 平台 | 典型用途 | 认证方式 | 事件（入站） | 建议形态 | 粗略工作量 |
|---|---|---|---|---|---|
| **GitHub** | 读代码/Issue/PR、评论、建 PR | PAT（fine-grained）或 GitHub App（OAuth） | Webhook（push / PR / issue_comment，HMAC-SHA256） | **A**（官方/社区 MCP server 成熟） | 0.5–1 天 |
| **Slack** | 收发频道消息、把任务结果推到频道 | OAuth（Bot Token，scope 最小化） | Events API（`url_verification` + 签名） | **B**（先只做「发消息」= 0.5 天，收消息再加） | 1–3 天 |
| **飞书 / Lark** | 群机器人通知、审批、文档 | 自建应用 tenant_access_token（App ID/Secret） | 事件订阅（Encrypt Key + Verification Token） | **B**（机器人发消息最简） | 1–2 天 |
| **钉钉** | 群机器人通知 | 自定义机器人 Webhook（加签） | 回调（AES 加密） | **C**（出站机器人即可） | 0.5 天 |
| **企业微信** | 群机器人通知 | Webhook key | 回调（AES） | **C** | 0.5 天 |
| **Linear / Jira** | Issue 同步、状态回写 | API Token / OAuth | Webhook | **A**（Linear 有 MCP；Jira 走 C） | 1–2 天 |
| **Notion** | 读写文档/知识库 | Integration Token | ——（轮询/按需） | **A** | 0.5 天 |
| **通用 Webhook** | 任意系统通知 FengAgent / FengAgent 推任意 HTTP | 自定义 Header/签名 | `POST /api/integrations/:id/webhook` | **C** | 1–2 天 |

## 3. 凭据模型（三种都复用同一套）

- **只存引用，不落明文**：`integrations.json` / `mcp.json` 里写 `secret://<name>`，真实值在 `<dataRoot>/secrets.env`（已存在，0600），API 只回 `****` 与 `hasValue`。
- **token**：用户粘贴 PAT → 存 secret → 引用；适合 GitHub / Notion / Linear。
- **oauth**：workspace 级连接（`/api/integrations/oauth/:provider/start|callback`），存 `access_token` + `refresh_token` + `expires_at`，刷新由服务端做；agent 只拿到「已连接」这个事实。
- **webhook 入站**：每个集成一个随机 `path secret`；校验签名（HMAC / 平台算法）→ 落 `integration_event` 表 → 触发方式二选一：唤醒指定 agent（建一条 agent task）或写进群/会话。
- **审计**：谁在什么时候改了凭据、哪个 run 用了哪个集成，都进现有 activity/event 流；凭据值永不进日志（沿用 redact）。

## 4. 代码落点

| 层 | 落点 | 说明 |
|---|---|---|
| 数据 | `agents/<id>/mcp.json`（A）、`<dataRoot>/integrations.json`（B/C） | 沿用「目录/文件即真相」，不新开表 |
| API | `GET/PUT /api/agents/:id/integrations`、`POST /api/integrations/:id/webhook`、`GET /api/integrations/oauth/:provider/start` | 错误体沿用 `{error:{message,code}}` |
| 运行时 | A：走已落地的 MCP 注入（`planMcpInjection`）；B/C：新增 `packages/tools/src/builtin/integrations.ts`（发消息/建 issue 等工具） | 工具名带 `integration__<provider>__<action>` 命名空间 |
| 触发 | webhook → `AgentTaskService.submit({agent, content})` 或群消息 | 复用 7 态任务仓与事件流，不新造执行通道 |
| UI | agent 配置页「集成」区（与「MCP」区并列）：平台卡片 + 连接/断开 + 状态 | KG 接 |

## 5. 安全与降级

- 未配置/凭据失效 → 集成工具调用返回可读错误，**不影响**其它工具与派单（与 MCP 同一降级口径）。
- URL 类集成做域名白名单 + 禁止内网地址（SSRF），webhook 入站限流。
- OAuth scope 最小化，断开连接即吊销并删 secret。
- 所有出站请求走统一 `fetch` 包装（超时 / 重试 / 脱敏日志）。

## 6. 请 owner 勾选

1. **首批平台**（建议 ≤2 个）：☐ GitHub　☐ Slack　☐ 飞书　☐ 钉钉/企微　☐ Linear/Jira　☐ Notion　☐ 通用 Webhook
2. **方向**：☐ 只要「FengAgent 往外推」（通知/评论，最快）　☐ 还要「外部事件进来触发 agent」（webhook 唤醒）
3. **凭据归属**：☐ 每个 agent 各自配　☐ workspace 级共享连接（推荐，OAuth 只连一次）
4. **验收形态**：☐ 配置页能连上并显示状态　☐ 派单时工具真的可用（真调用一次）　☐ 外部事件能触发一次 run

勾选后按「平台 × 方向」拆子任务实现；未勾选的平台不做预置模板，保留通用 Webhook 兜底。
