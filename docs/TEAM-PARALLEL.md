# 团队并行（P3-3 方案；P3-3a 已落地）

状态：**设计稿**。本文件只写增补面与取舍，代码未动；评审后再定实现范围。
关联：`docs/AI-TEAM-PLATFORM-SPEC.md` §5.2.2 / §5.4.7、`docs/RUN-HISTORY.md`。

## 1. 现状（P2 已交付）

- 队长用 `dispatch_task {squadId, leaderTaskId, memberId, content}` 派一条活给一个成员，
  **建完即返回**（不 await 成员跑完），成员终态后服务端再派一轮队长任务把回报交回去
  （`maybeWakeLeader`）。
- 同一成员同时只能有一条在飞任务（per-agent 串行围栏，`agent_busy`）。
- 运行树已经是「队长 → 成员」两层的父子结构，池任务认领是第三种根节点（P3-3 已进树）。

**缺的**：队长一次只能派一个成员，多成员要连调 N 次；没有「这批一起派、等齐了再汇报」的
批次概念；失败/超时/部分成功没有统一的汇合语义；记录治理（按批次看进度、审计、清理）
没有落到读模型。

## 2. 目标与非目标

**目标（本期方案覆盖）**

1. 队长**一次调用**把 N 条（或一条广播给 N 人）派出去（fan-out）；
2. 批次级**汇合**：全部/任一/配额到齐后再唤醒队长，汇报里带每人的结构化结果；
3. 批次进度在运行树/界面上可见（x/N、失败名单、汇合状态）；
4. 失败语义明确：不因为一个成员失败就把整批判死，也不无限重试；
5. 记录治理：批次是一等记录（可查、可审计、可按 TTL 清理），不靠扫子任务猜。

**非目标（明确不做）**

- 任意 DAG / 跨小队编排（那是工作流引擎，不是小队）；
- 队长自主「边跑边追加派活」的流式编排（先做静态批次）；
- 跨数据根的小队（沿用「小队不跨数据根」边界）。

## 3. 协议增补面

### 3.1 工具入参（队长侧）

新增 `dispatch_tasks`（批量），保留 `dispatch_task`（单条，兼容 P2）：

```jsonc
{
  "squadId": "sq_x",
  "leaderTaskId": "sqt_leader",
  // 二选一：明确名单 / 全队广播
  "assignments": [
    { "memberId": "coder", "content": "实现 A" },
    { "memberId": "writer", "content": "写 A 的文档" }
  ],
  // 或：{ "content": "都看一下这个设计", "members": ["coder","writer"] }（同一正文广播）
  "join": { "mode": "all" },          // all | any | quorum
  "quorum": 2,                          // mode=quorum 时必填
  "onMemberFailure": "report",         // report（默认，不重试）| retry（换人一次）| skip
  "batchTitle": "A 功能并行开发"        // 可选，默认取第一条正文首行
}
```

返回（建完即返回，不阻塞队长）：

```jsonc
{
  "batchId": "sqtb_...",
  "dispatched": [{ "memberId": "coder", "taskId": "sqt_...", "runId": "run_..." }],
  "rejected": [{ "memberId": "writer", "code": "agent_busy", "message": "..." }],
  "status": "running"
}
```

**为什么是「建完即返回 + 拒绝名单」**：per-agent 串行围栏已经存在，批次里有人正忙是常态，
不该整批失败。被拒的成员返回 `rejected`（队长可改派或等下一轮），批次照样成立。

### 3.2 汇合语义

| `join.mode` | 何时唤醒队长 | 汇报内容 |
|---|---|---|
| `all`（默认） | 全部子任务终态 | 每人 `{memberId, status, result/error}` 全量 |
| `any` | 任一成功（`completed`） | 首个成功结果 + 其余状态摘要 |
| `quorum` | 成功数 ≥ `quorum` | 成功名单 + 未完成名单（不取消剩余任务） |

汇合只触发**一轮**队长唤醒（用批次签名去重，沿用 `wakeState` 的防自激做法）。
`any` / `quorum` 达到后，剩余任务**继续跑**（结果仍进批次记录），不做隐式取消 —— 取消是
破坏性动作，交给显式接口。

### 3.3 失败与重试

- `onMemberFailure=report`（默认）：失败只进汇报，批次状态为 `partial`，队长决定下一步；
- `retry`：失败成员按 `maxReassignments`（沿用 P2 上限）换一个同队空闲成员重派一次，
  新 run 的 `parentRunId` 指向批次根 run（转派链可见）；
- `skip`：失败视为已完成（不再等），批次可提前汇合；
- 批次本身**没有全局超时**：成员任务各自的 `promptTimeoutMs` 仍然生效；批次级「等太久」
  由队长在下一轮决定，避免后台定时器猜语义。

## 4. 数据模型增补（建议）

新增 `squad_batch`（与 `squad_task` 同库）：

| 列 | 说明 |
|---|---|
| `id TEXT PRIMARY KEY` | `sqtb_...` |
| `squad_id TEXT NOT NULL` | 所属小队 |
| `leader_task_id TEXT NOT NULL` | 发起批次的队长任务 |
| `parent_run_id TEXT` | 批次根 run（运行树按它分组） |
| `title TEXT` | 批次标题 |
| `join_mode TEXT NOT NULL DEFAULT 'all'` | all / any / quorum |
| `quorum INTEGER` | quorum 阈值 |
| `status TEXT NOT NULL` | `running` / `completed` / `partial` / `failed` / `cancelled` |
| `created_at` / `finished_at` | 时间 |

`squad_task` 加一列 `batch_id TEXT`（可空；老任务/池任务为空）。运行树查询按
`batch_id` 分组即可，不需要新的树表。

**为什么不塞进 `squad_task.parent_id`**：`parent_id` 已经是「子任务 → 队长任务」的层级，
批次是**横切**概念（一个队长任务下可以有多批），混用会让「父子」与「同批」两种语义打架。

## 5. 汇合与记录治理

- **批次根 run**：批次建一条 `squad_run`（`origin` 建议扩为 `"batch"`），成员的 run
  `parentRunId` 指向它；运行树天然变成「队长 → 批次 → 成员」三层。
- **进度读模型**：`GET /api/squads/:id/batches/:batchId` → `{batch, members:[{taskId, runId,
  memberId, status, startedAt, endedAt, resultPreview}], progress:{done,total,failed}}`。
  前端不需要自己数子任务。
- **审计**：批次创建、每个成员终态、汇合唤醒、批次取消都记 `squad_event`（新增轻量事件
  表或复用 `agent_task_events` 的等价物）；谁派的、派给谁、什么时候汇合可追溯。
- **清理**：批次记录随小队任务一起按 `FENG_RUN_HISTORY_TTL_DAYS` 清理（终态批次才清），
  与 `docs/RUN-HISTORY.md` 同一口径；队长任务的 run 不因批次清理而消失。
- **取消**：`POST /api/squads/:id/batches/:batchId/cancel` → 取消未终态成员任务（走
  `agentTaskService.cancel`），批次状态 `cancelled`，已完成的成员结果保留。

## 6. 并发与保护

- per-agent 串行围栏不变（一个成员同时一条在飞任务）——批次并行度天然被成员数限制；
- 批次级并发上限 `FENG_SQUAD_BATCH_MAX`（建议默认 8）：超出部分留在 `pending` 排队，
  由汇合跟踪器在成员空闲时补派（复用 auto 协调器的补派逻辑）；
- 批次创建是幂等动作：同一 `leaderTaskId + batchTitle` 在短时间内重复调用返回同一批次
  （防止队长重试造成双派）。

## 7. 分期建议

| 期 | 内容 | 验收 |
|---|---|---|
| P3-3a | `dispatch_tasks` 批量建任务 + 批次记录 + `all` 汇合（**已落地**：`squad_batch` 表、`GET /batches/:id`、`POST .../cancel`、并发上限 `FENG_SQUAD_BATCH_MAX`、批次 TTL 同运行历史；单测 `squad-batch.test.ts` 8 例 + e2e `smoke:batch` 10 例） | 一次调用 3 人，3 条子任务/运行树三层，全终态后队长收到一份汇总 |
| P3-3b | `any` / `quorum` + 失败策略（report/retry/skip） | 部分失败不判死整批；重试产生转派链 |
| P3-3c | 批次读模型 + 取消接口 + 前端分组/进度 | 运行树按批次分组，x/N 进度与失败名单可见 |

## 8. 待 owner / leader 拍板

1. 批次是否要「广播同一正文给全队」这一形态（还是只做明确名单）？
2. `any`/`quorum` 达到后，剩余任务是否允许自动取消（本方案默认不取消）？
3. 批次级并发上限默认值（建议 8）与是否可配；
4. 批次记录的保留期是否与运行历史同一 TTL（本方案默认同一 TTL）。
