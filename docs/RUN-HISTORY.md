# 运行历史与清理（P3-3 契约）

面向：前端（智能体「运行历史」页的清理入口）、运维（调 TTL）。

## 1. 读：运行历史（不变）

`GET /api/agents/:id/runs?kind=&status=&from=&to=&limit=&cursor=` → `{runs, nextCursor?}`

`GET /api/runs/:id`、`GET /api/runs/:id/messages?since=` 语义不变。三个来源（`session` /
`dispatch` / `group`）仍是 `RunIndex` 的只读 UNION。

## 2. 保留策略

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `FENG_RUN_HISTORY_TTL_DAYS` | `30` | 保留天数；`0` / `off` / `forever` = 永久保留 |
| `FENG_RUN_HISTORY_AUTO_CLEAN` | `on` | 自动巡检（启动清一次 + 每 6 小时）；`off` = 只手动 |

`GET /api/agents/:id/runs/retention` → 200

```json
{
  "ttlDays": 30,
  "keepForever": false,
  "autoClean": true,
  "cutoff": "2026-10-30T12:00:00.000Z",
  "serverNow": "2026-11-29T12:00:00.000Z"
}
```

- 未装配清理器时 503 `run_retention_unavailable`（前端把入口置灰）。
- `cutoff = null` 表示永久保留，没有默认清理点。

## 3. 手动清理

`POST /api/agents/:id/runs/cleanup`

```json
{
  "before": "2026-10-01T00:00:00.000Z",
  "dryRun": true,
  "kinds": ["dispatch", "session"]
}
```

| 字段 | 类型 | 缺省 | 说明 |
|---|---|---|---|
| `before` | ISO 字符串 / epoch ms | 按 TTL 算 | 早于它的记录会被清；不能晚于当前时间 |
| `dryRun` | boolean | `false` | 只统计不删（先给用户看会删多少） |
| `kinds` | `("dispatch"|"session"|"group")[]` | `dispatch` + `session` | `group` 要显式传 |

200 响应：

```json
{
  "ok": true,
  "ttlDays": 30,
  "keepForever": false,
  "autoClean": true,
  "serverNow": "2026-11-29T12:00:00.000Z",
  "cutoff": "2026-10-01T00:00:00.000Z",
  "dryRun": true,
  "kinds": ["dispatch", "session"],
  "counts": { "dispatch": 3, "events": 41, "session": 2, "messages": 18, "group": 0 },
  "skipped": { "dispatch": 1, "session": 0 }
}
```

> 清理响应里的 `cutoff` 是**本次实际使用**的清理点（传了 `before` 就是它，否则按 TTL 算）。

错误：

| HTTP | code | 场景 |
|---|---|---|
| 404 | `agent_not_found` | 智能体不存在 |
| 400 | `ttl_disabled` | 已设永久保留且没传 `before`（没有默认清理点） |
| 400 | `bad_request` | `before` 晚于当前时间 / `kinds` 非法 |
| 503 | `run_retention_unavailable` | 服务未装配清理器 |

## 4. 清理口径（安全边界）

- **只删终态派单**：`replied` / `failed` / `cancelled` / `expired`；
  `created/claimed/dispatched/running` 一律不动（租约/重试中）。
- **会话**：`status=running` 跳过；删会话时一并删 `messages`。
- **群消息**：默认不清。群是多个成员的共同历史，删单条会给别人留下断档；要清必须显式
  `kinds:["group"]`，且只清 `from_kind='runtime'` 的发言。
- **按 agent 隔离**：只清该 agent 的记录；老派单没有 `agent_id` 时按绑定 runtime 兼容归属
  （与 `RunIndex` 同口径）。
- **`dryRun` 与真删同口径**：预演数字就是真删数字。
- 清理是后台可重入动作：缺表/缺列/库被锁都降级为跳过，不把服务拖挂。

## 5. 前端接入建议（KG）

1. 运行历史页头部读 `GET .../runs/retention`，展示「保留 30 天 · 自动清理开」；
2. 「清理」按钮先 `dryRun: true` 出确认弹窗（显示 `counts` 与 `skipped`）；
3. 确认后同参再发一次（不带 `dryRun`），成功后刷新列表；
4. `keepForever=true` 时按钮改成「按日期清理」，让用户选 `before`；
5. 503 时入口置灰并提示「运行历史清理未装配」。

## 6. 小队运行树增量（同一轮）

`GET /api/squads/:id/runs` 的节点新增 `origin`：

| 值 | 含义 |
|---|---|
| `leader` | 队长任务（根节点） |
| `member` | 队长派给成员（`parentRunId` 指向队长 run） |
| `pool` | 任务池认领（根节点、无父；P3-3 起进树） |

池任务节点与队长派活共用同一套状态收口：认领即 `running`，终态跟到节点，租约退回则
节点变 `cancelled`。
