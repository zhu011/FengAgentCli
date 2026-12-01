<div align="center">

# ⚡ FengAgentCli

**开源本地 AI Agent 对话平台** — 在终端或浏览器中与 AI 对话，支持工具调用、多 Agent 协作、上下文压缩、对话图溯源与回退重答。

[TypeScript](https://www.typescriptlang.org/) · [Bun](https://bun.sh/) · [Ink TUI](https://github.com/vadimdemedes/ink) · [React](https://react.dev/) · [Hono](https://hono.dev/)

![TypeScript](https://img.shields.io/badge/TypeScript-5.8+-3178C6?logo=typescript&logoColor=white)
![Bun](https://img.shields.io/badge/Bun-1.3+-000000?logo=bun&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-6366f1)
![PRs Welcome](https://img.shields.io/badge/PRs-welcome-a855f7)

📖 [在线文档](https://zhu011.github.io/FengAgentCli/) · 📦 [Releases](https://github.com/zhu011/FengAgentCli/releases) · 🐛 [Issues](https://github.com/zhu011/FengAgentCli/issues)

</div>

> **分支说明**：本 README 对应 `refactor/cordis-graph-architecture` 分支（Cordis 插件化 + 对话图/可回溯 + 事件溯源架构）。
> `main` 分支为经典 Loop 架构，两分支数据与配置完全隔离（本分支数据根 `.fengagent-cordis/`）。

---

## ✨ 特性

| 图标 | 特性 | 说明 |
|:---:|------|------|
| 💬 | **智能对话** | 多轮上下文对话，SSE 流式输出，Markdown 渲染，代码语法高亮 |
| 🕸️ | **对话图（Graph）** | 每轮「提问→回答」沉淀为节点，可溯源、可分支、可回退 |
| ↩️ | **回退重答** | `/rollback` 回退到任意节点重答，旧分支完整保留 |
| 🧩 | **插件化架构** | 模型 / 工具 / 策略 / 存储 / 上下文 / Loop / 图全部为可插拔服务（Cordis） |
| 📜 | **事件溯源** | 会话以 append-only 事件日志为准，可导出 / 导入 / 重建 / 跨机迁移 |
| 🤖 | **多 Agent** | Task 工具派遣子 Agent，独立会话 + 角色定义 |
| 🔧 | **工具调用** | 文件读写、Bash、Glob/Grep、Web 抓取、记忆、Skill |
| 🧪 | **实验沙箱** | 临时文件 / 临时代码在隔离沙箱执行，安全可控 |
| 🌐 | **WebUI** | React + Vite 三套主题，对话图可视化面板，KV Cache 统计 |
| 🧠 | **记忆系统** | MEMORY.md + 分类记忆 + 向量检索 |
| 📊 | **Agent 测评** | `bun run eval` 自动生成工具成功率 / KV Cache 命中率报告 |
| 📡 | **观测与调用链** | trace 全量落盘，WebUI 四层调用链树（会话→消息→LLM 调用→工具调用）+ 图表与模型对比 |
| 👥 | **团队协作** | WebUI 团队页：本机 ACP Agent（kimi / dsh / fengagent…）注册为成员，聊天流派单、任务 7 态台账 |
| 💬 | **多 Agent 群聊** | 团队内多成员讨论，人工「拍板」一键收口定格结论 |
| 🧲 | **插件市场** | Settings「市场」tab：浏览/搜索 4000+ 社区策展插件，一键 npm 安装，A/B/C 三档兼容徽标 |
| 🧩 | **WebUI 插件扩展面** | `fengagent.webui` 协议：插件向前端注册 slot（导航 / 设置 / 会话侧栏），装上即渲染 |
| ⚙️ | **Settings 热切换** | 网页里配 Provider / 模型 / API Key，保存即热切换，无需重启宿主 |
| 🤖 | **智能体实体** | 智能体是一等公民：模板一键创建、runtime 1:1 绑定、概览指标、三类运行历史统一时间线 |
| 🧰 | **技能库** | 四路导入（手动/URL/本地/运行时复制）+ 版本快照回滚 + 挂载到智能体（卸载不删内容） |
| 🛡️ | **小队与审批** | 队长模式/auto 分配、负责人确认（三档授权+上抛+审计）、等待态（裁决后续跑）、任务池认领 |
| 🔐 | **权限面板** | 会话审批卡片 + 全局规则可加可撤（allow/ask/deny），跨会话立即生效 |
| 🔌 | **Multica 运行时** | `fengagent runtime install` 注册为 Multica 运行时，被桌面端调度（ACP 协议） |

## 🚀 快速开始

> 🚀 **新手推荐**：[docs/QUICKSTART.md](docs/QUICKSTART.md) — 从安装到全部功能的快速上手
> （TUI / WebUI / 接入外部 Agent / 团队派单 / 群聊 / 插件市场 / Settings 配置 / Multica 运行时接入）。

**环境要求**：Bun ≥ 1.3.0 + 任一 LLM API Key（Anthropic / OpenAI / OpenAI-Compatible / Google / Bedrock）。

```bash
# 1. 克隆并安装
git clone https://github.com/zhu011/FengAgentCli.git
cd FengAgentCli
bun install

# 2. 配置 API Key（二选一：交互式 / 抄模板）
bun run setup                     # 按提示选 Provider、填 Key，自动写 .env
cp .env.example .env              # 或者：改模板里的四件套（.env 已被 gitignore）
#   FENG_PROVIDER=openai-compatible
#   OPENAI_COMPATIBLE_API_KEY=sk-...
#   OPENAI_COMPATIBLE_BASE_URL=https://api.deepseek.com
#   FENG_MODEL=deepseek-chat        # 主模型 ID：不设会退回默认 claude-sonnet-4-20250514

# 3. 启动
bun run packages/cli/src/entry.ts     # 终端 TUI 对话
bun run serve                         # WebUI：访问 http://127.0.0.1:3000
```

> 💡 也可以用 `/provider` 命令在对话中直接配置，无需改环境变量、无需重启。

### 全局安装（一条命令启动 TUI）⭐

> **不想克隆仓库？** 全局安装后**任意目录**直接运行 `fengagent` 即可进入 TUI，无需进入项目目录。

```bash
bun link && bun link fengagent   # 本仓库本地链接安装（npm 上的 fengagent 尚未发布，npm install -g 会 404）
npm install -g ./fengagent-0.2.0.tgz   # 本地打包安装：先运行 bun run pack 生成 tgz
fengagent                  # 任意目录直接进入 TUI
fengagent acp              # ACP 服务（Multica 运行时）：stdio JSON-RPC
fengagent acp --acp-http   # ACP 服务改走 HTTP + SSE（人工调试 / WebUI）
fengagent runtime install  # 注册为 Multica 本地运行时（并把项目凭据补齐到 ~/.fengagent/config.json）
```

> 不想全局安装也能注册：在仓库里跑 `bun run runtime:install:dev`
> （= `fengagent runtime install --dev`），注册文件会写「当前 bun + 本仓库源码入口」的绝对路径。
> 代价是注册与这个检出目录绑定，移动/删除目录后运行时失效。

> **`fengagent acp` 的两种传输**：默认 **stdio JSON-RPC** —— Multica 桌面守护进程把运行时
> 当子进程拉起，通过 stdin/stdout 跑 ACP（Agent Client Protocol），因此 stdout 是协议专用
> 通道、日志全部走 stderr。`--acp-http` 才监听 HTTP + SSE（端口见 `FENG_ACP_PORT`），
> 供人工调试或 WebUI 使用。
>
> Multica 每次对话都在**全新的空工作目录**里拉起运行时，读不到项目目录下的
> `.fengagent/config.json`。`fengagent runtime install` 会把项目凭据补齐到全局配置
> `~/.fengagent/config.json`（只补缺失项，不覆盖已有值），使凭据在任意工作目录可见。

### 一键 Demo

```bash
bash scripts/demo.sh                    # Linux / macOS
powershell -ExecutionPolicy Bypass -File scripts/demo.ps1   # Windows
```

## 📸 界面预览

| TUI 欢迎页 | TUI 对话流（填充气泡） | TUI 超长消息气泡 |
|:---:|:---:|:---:|
| ![](screenshots/r3-tui-welcome.png) | ![](screenshots/r3-tui-conversation.png) | ![](screenshots/r3-tui-longtext.png) |

| WebUI 欢迎页（深空） | WebUI 对话（深空） | WebUI 对话（日光） |
|:---:|:---:|:---:|
| ![](screenshots/r3-webui-welcome-dark.png) | ![](screenshots/r3-webui-chat-dark.png) | ![](screenshots/r3-webui-chat-light.png) |

| 生成中指示器（计时 + Esc 中断） | 代码块复制按钮 | 侧边栏会话搜索 |
|:---:|:---:|:---:|
| ![](screenshots/r3-webui-generating-dark.png) | ![](screenshots/r3-webui-codeblock-copy.png) | ![](screenshots/r3-webui-search.png) |

| 思考过程流式显示（展开） | 思考面板（折叠） | TUI 思考流式输出 |
|:---:|:---:|:---:|
| ![](screenshots/r4-webui-thinking-streaming.png) | ![](screenshots/r4-webui-thinking-collapsed.png) | ![](screenshots/r4-tui-thinking-streaming.png) |

## 💻 使用指南

### TUI（终端对话）

- **对话**：直接输入问题，`Enter` 发送；`/` 弹出命令补全
- **常用命令**：`/help` 帮助 · `/model` 切换模型 · `/provider` 配置服务商 · `/graph` 对话图 · `/rollback` 回退重答 · `/compact` 压缩上下文 · `/clear` 清屏
- **长对话**：`PgUp/PgDn` 或鼠标滚轮翻阅历史，`Home` 回顶、`End` 回底
- **思考可视化**：推理模型（DeepSeek reasoner / Anthropic thinking）的思考过程**实时流式显示**（`💭` 缩进斜体），不再只有动画宠物空转
- **状态栏**：上下文占用进度条（含百分比与 token 计数）+ 模型 / 会话信息
- **设计语言**：近黑分层背景 + 语义色强调 + 品牌雾蓝，代码块语法高亮

### WebUI（浏览器对话）

- 启动 `bun run serve` 后访问 `http://127.0.0.1:3000`
- 三套主题：深空 / 日光 / 赛博（顶栏 ⚙ 设置下拉，显示当前主题名；Esc / 点击外部关闭）
- 会话标题双击重命名（侧边栏与顶栏均可）；侧边栏顶部支持**会话搜索**；会话行 hover 显示重命名 / 删除
- 发送消息后有「生成中」动画指示器（显示已用时长 + **按 Esc 中断**，Stop 按钮联动）
- **多会话后台并发（互不干扰、消息隔离）**：会话 A 生成中新建 / 切换去会话 B，A 的生成**在后台继续运行**，侧边栏会话行显示运行指示点；切回 A 即可看到最新进度，会话之间消息互不串扰；「按 Esc 中断」只中断当前会话，其它会话后台运行不受影响
- **思考过程可视化**：推理模型的思考内容经 `thinking-delta` SSE 实时推送，以「💭 深度思考」面板流式展示，**点击展开 / 折叠**（流式期间自动展开，折叠后仍显示字数摘要）；历史消息的思考块同样可见
- 欢迎页建议卡片点击**填入输入框**（确认后 Enter 发送），卡片 hover 微动画；空会话有轻量引导
- 助手消息 Markdown 代码块带**复制按钮**（hover / 键盘 focus 可见）
- 右侧面板：权限审批、消息检查器、对话图（分支可视化 / 回退，三套主题自适应）
- 底部状态栏：输入 / 输出 / 缓存命中 / 命中率 / 合计 tokens

### 多 Agent 协作（任务拆解 → 子 Agent 分工 → 汇总）

- 主 Agent 通过 **`task` 工具**派遣子 Agent 执行独立子任务（前台阻塞，返回 `<task_result>` 汇总给主 Agent），天然支持「任务拆解 → 并行/串行派发 → 汇总结果」的协作模式
- 内置子 Agent 角色：`default`（通用）、`coder`（代码编写）、`researcher`（只读研究）；也可在 `.fengagent/agents/*.md` 自定义角色
- **参数容错**：`task` 工具同时接受规范键 `subagent_type` 与模型常见的误拼别名（`subagentType` / `agentType` / `type` / `agent` / `subagent` / `kind` / `name`），避免因参数名不匹配导致「Unknown agent type」反复重试的死循环
- **死循环防护**：Agent Loop 检测到连续 3 轮工具调用全部失败（模型陷入失败重试循环）时，自动抛出明确错误并终止，不再空耗到 maxTurns；同一会话已有任务运行时，重复发送会被拒绝（防双开/重复提交造成调用链错乱）
- **中断恢复**：会话消息在每个 loop 轮次结束即增量持久化——即使服务被杀 / 对话被中断，已完成的轮次也不会丢失，观测/评测回放完整

### 可观测性 / 评测 / 自优化

- **观测**：每次 LLM 调用自动落盘 trace 日志（`<数据根>/logs/llm-trace-{date}.jsonl`，含耗时 / token / 工具调用 / 错误，测试环境自动跳过）。WebUI 顶栏「📡 观测」页：日期切换 + 汇总指标卡 + **调用链树**（会话→消息→LLM 调用→工具调用四层展开，节点含参数 / 返回 / 耗时 / token 明细）+ 指标图表
- **评测**：`bun run eval` 分析 trace 生成报告（`<数据根>/logs/eval-report-{date}.md`，含概览 / 模型对比 / 工具分析等 8–9 块）；支持 `--date= / --all / --file= / --exclude-model=`；WebUI「🧪 评测」页：测试集管理（`<数据根>/testsets/*.json`）、报告浏览与导出，以及**一键生成报告**（「生成报告 / 生成报告 + 自优化」按钮等价再跑一次 eval，报告 date 为生成日、建议 date 为日志日）
- **自优化**：`bun run eval --optimize` 评测后自动诊断；`bun run eval --judge` 跑「测试集→LLM-judge→diagnose→建议报告」全链路评测（自动加载 LLM 配置，测试集见 `<数据根>/testsets/*.json`），输出可执行调优建议（系统提示词 / 工具描述 / 上下文策略，含 LLM-judge 结论驱动规则）至 `<数据根>/optimizations/optimization-{date}.md`，WebUI 评测页可直接浏览
- **RSI（自省卡）**：`bun run eval --judge` 会**真跑** `<数据根>/testsets/*.json` 里的测试集，按 judge 结论把「教训」落成带证据的自省卡（`<数据根>/reflect/reflections.db`）；之后正常对话（TUI / WebUI）系统提示会自动多出「过往教训」一节，`FENG_REFLECT_INJECT=off` 一键关，`FENG_REFLECT_MAX_CARDS/MAX_TOKENS` 控预算 —— 日常操作见 [docs/RSI-USAGE.md](docs/RSI-USAGE.md)
- **每轮对话深链**：聊天页每条消息右侧「查看调用链」「查看评测」按钮，按每轮对话粒度跳转到观测/评测页（deep-link `?sessionId=X&messageId=Y`，用户消息自动解析到其后助手轮次，工具循环多步全部纳入）；会话列表每个会话行也有「查看观测 / 查看评测」入口，跳转后经消息选择器定位任意一轮；旧日志（无 messageId）自动按文本匹配回退
- **中断会话回放**：若会话在 Loop 未收尾时被终止（服务被杀 / 死循环被终止），SQLite/事件日志可能只落了用户消息——消息选择器会**自动从 trace 日志补齐缺失的助手轮次**，保证每一轮调用链/评测仍可回放
- 完整说明见 [docs/EVALUATION.md](docs/EVALUATION.md)（可观测性接入 / 评测手册 / 自优化流程 / LLM-judge 数据结构对齐）

### 配置

完整环境变量与配置说明见 [docs/CONFIGURATION.md](docs/CONFIGURATION.md)，常用：

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `FENG_PROVIDER` | `anthropic` | LLM 提供商 |
| `FENG_MODEL` | `claude-sonnet-4-20250514` | 主模型 ID |
| `FENG_CONTEXT_WINDOW` | `200000` | 上下文窗口（token） |
| `FENG_SERVER_PORT` | `3000` | HTTP 服务端口 |
| `FENG_DATA_DIR` | `.fengagent-cordis` | 数据根（会话 / 事件 / 图 / 日志 / 记忆） |

## 📚 文档

| 文档 | 说明 |
|------|------|
| [快速上手](docs/QUICKSTART.md) | 小白向：从安装到全部功能（含团队 / 群聊 / 插件市场 / Settings / Multica 接入 / 智能体 / 技能库 / 小队 / 权限面板） |
| [操作手册](docs/GUIDE-CORDIS.md) | 从安装到每个功能的可照抄命令 + 预期输出（新手推荐） |
| [架构设计](docs/ARCHITECTURE-CORDIS.md) | Cordis 插件化 + 对话图 + 事件溯源设计 |
| [配置参考](docs/CONFIGURATION.md) | 环境变量、配置文件、权限规则 |
<<<<<<< HEAD
| [开发指南](docs/DEVELOPMENT.md) | 本地开发、测试、构建、打包 |
| [扩展指南](docs/EXTENDING.md) | 添加 Provider / 工具 / 插件 / Agent / Skill |
| [插件与市场](docs/PLUGINS.md) | 插件管理面、`fengagent.webui` 协议、插件市场契约（安装闸门 / 三档判定） |
| [接入外部 Agent](docs/AGENTS-DISPATCH.md) | `runtimes.json` 注册表、派单任务 7 态与事件流 |
| [AI 团队平台规格](docs/AI-TEAM-PLATFORM-SPEC.md) | 智能体 / 技能库 / 小队 / 审批 / 任务池的完整设计（P0-P3） |
| [群聊契约](docs/GROUPS.md) | 多 Agent 群聊模型（群 / 消息 / 流式事件 / 拍板收口） |
| [Settings 服务面](docs/SETTINGS.md) | 模型设置 API、`settings.json`、热切换与 Key 掩码 |
| [dsh 互通契约](docs/DSH-CONTRACT-MAP.md) | dsh ↔ FengAgentCli 服务契约映射（插件双向互通） |
| [DSH 接入 Multica](docs/DSH-MULTICA-INTEGRATION.md) | 把 DSH（dsh-TUI）注册成 Multica 运行时：ACP profile、`command_name` 解析、`MULTICA_TOKEN` 缺口与规避、端到端验收、常见坑 |
| [实验沙箱](docs/SANDBOX.md) | 沙箱安全模型与编程接口 |
| [评测与自优化](docs/EVALUATION.md) | 可观测性接入、评测模块使用手册、自优化流程 |
| [RSI 日常使用指南](docs/RSI-USAGE.md) | 测试集 JSON 结构与路径、`eval --judge` 产卡、对话自动注入、`FENG_REFLECT_*` 开关、观察与边界 |
| [上手审视](docs/ONBOARDING-AUDIT.md) | 零门槛审视：全流程门槛清单 + 简化建议（纯文档/需代码分列） |
| [TUI 复制](docs/TUI-COPY.md) | 复制模式（`Ctrl+Y` / `/copy`）、剪贴板通道与终端原理 |
| [在线文档站](https://zhu011.github.io/FengAgentCli/) | 交互式文档 |

## 🧱 项目结构

```
packages/
├── core/       — 核心类型定义（零运行时依赖）
├── shared/     — 共享工具函数、常量、日志
├── llm/        — LLM 客户端（Anthropic / OpenAI / Bedrock / Google）
├── tools/      — 工具系统 + MCP + 权限 + Hook + 沙箱
├── context/    — 上下文管理（压缩、记忆、系统上下文）
├── agent/      — Agent 运行时（Loop、SessionStore、子 Agent）
├── cordis/     — Cordis 插件化集成层
├── graph/      — 对话图机制（可溯源 / 可回退）
├── events/     — 事件溯源（append-only 日志 + 投影 + 迁移）
├── cli/        — CLI 入口（Ink TUI + print 模式）
├── server/     — HTTP 服务（Hono + SSE）
├── eval/       — Agent 测评模块
└── web-ui/     — Web 前端（React + Vite）
```

## 🛠 开发

```bash
bun install          # 安装依赖
bun run typecheck    # 类型检查
bun test             # 全部测试
bun run dev          # 开发模式（server + web-ui 热更新）
bun run build:web-ui # 构建前端
bun run build:binary # 编译二进制
bun run eval         # Agent 测评
```

## 🤝 贡献

1. Fork 项目并创建特性分支
2. 确保 `bun run typecheck` 和 `bun test` 通过
3. 新功能包含测试用例
4. 提交 PR 时说明变更内容与动机

## 📄 License

[MIT](LICENSE)
