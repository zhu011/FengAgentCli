# 零门槛上手审视（ONBOARDING-AUDIT）

> 站在「纯新用户、新电脑、零前置知识」视角走一遍 [QUICKSTART.md](./QUICKSTART.md) 全流程，
> 记录每一处门槛 + 简化建议。**本文是审视报告，不含已实施的改动**——需要代码配合的
> 简化项以「建议」形式列出，由后续迭代决定是否落地。
>
> 审视日期：2026-11-29 · 审视人：KG开发（按 opencode二弟 派单）

## 结论（一句话）

**核心路径（安装 → 对话 → 团队）门槛低、可照抄；三处真实门槛集中在 LLM 凭据、
全局安装（Multica 接入前置）、以及「先懂 runtimes.json 才能接外部 Agent」。**

## 门槛清单（按流程顺序）

### ① 环境准备

| # | 门槛 | 影响 | 建议 |
|---|---|---|---|
| 1 | **装 Bun**（≥1.3） | 新电脑没有；国内网络偶尔慢 | 已有一行命令（Win/Mac 分开）✅；可加「装不上换 npm 镜像」提示（QUICKSTART §2 已提） |
| 2 | **LLM API Key** | 没有任何一个 Provider 的 Key 就无法对话 | 文档已写「没配也能先跑起来，TUI `/provider` 或 WebUI 设置里配」✅；但**首次启动到能用之间隔着一次重启/重发**——TUI 里 `/provider` 配完能直接用，WebUI Settings 热切换也能 ✅ |
| 3 | Provider 环境变量组合（`FENG_PROVIDER` + `OPENAI_COMPATIBLE_API_KEY` + `OPENAI_COMPATIBLE_BASE_URL` + `FENG_MODEL` 四件套） | 新手容易漏 BASE_URL 或 MODEL | 建议 A：`.env.example` 文件（复制改值即可，`cp .env.example .env` 一条命令）；建议 B：`bun run setup` 交互式引导（问 Provider → 问 Key → 写 .env） |

### ② 安装并跑起来

| # | 门槛 | 影响 | 建议 |
|---|---|---|---|
| 4 | `bun install` 国内网络慢 | 阻塞 | QUICKSTART 已给 npmmirror 命令 ✅ |
| 5 | **分支认知**（README 有说明但容易被忽略） | 新手 clone 默认 main，看不到新功能 | README 已有「分支说明」块 ✅；建议 clone 命令直接带 `-b refactor/cordis-graph-architecture`（省一步切分支） |
| 6 | TUI 与 WebUI 两个入口、两个命令 | 小白困惑「我该用哪个」 | QUICKSTART §2 已分 3a/3b ✅；建议明确一句「推荐 WebUI（功能全）」 |

### ③ 接入外部 Agent（§4）

| # | 门槛 | 影响 | 建议 |
|---|---|---|---|
| 7 | **手编辑 `runtimes.json`** | 最大门槛之一：新手要先知道数据根在哪、JSON 格式、协议类型（ACP vs claude-stream-json） | **WebUI 成员库已支持 UI 添加 runtime**（探测验证 + 失败原因展示）✅——但 QUICKSTART §4 仍教手编辑文件！**建议：文档改为 UI 优先**（「成员库 → 添加 runtime」表单），手编辑降级为高级选项 |
| 8 | 目标 Agent 自己的凭据 | 新手不知道 kimi/dsh 的 Key 配哪 | 文档已提（runtimes.json 的 env 或自己的配置文件）✅；建议 UI 添加表单的「凭据」字段旁给一句 tooltip |

### ④ 团队/群聊/智能体/技能库/小队（§5-§14）

| # | 门槛 | 影响 | 建议 |
|---|---|---|---|
| 9 | 建小队前要先建智能体、智能体要先有 runtime | 三步前置链，新手容易在小队页发现「没有成员可选」 | 建议：小队建队表单里给一句「还没有智能体？先去创建」+ 跳转链接（UI 小改） |
| 10 | auto 模式、任务池、审批是 opt-in / 后置功能 | 不影响主流程 ✅ | 无需处理（默认路径不经过） |
| 11 | 技能库 URL 导入的域名白名单 | 用户想导非白名单域名的 skill 会被拒 | 这是**安全设计**（SSRF 防护），文档已说明 ✅；建议错误信息里给出「如何扩白名单」的指引 |

### ⑤ Multica 运行时接入（§11）

| # | 门槛 | 影响 | 建议 |
|---|---|---|---|
| 12 | **必须全局安装**（`bun run pack && npm install -g`） | 中等门槛：新手对 npm pack/install -g 不熟；且 `npm install -g fengagent` 会 404（未发布） | 建议 A：`fengagent runtime install --dev` 模式（注册文件写 bun 源码绝对路径，跳过全局安装——**代码改动**）；建议 B：文档更醒目标注「npm 上还没有发布，必须本地打包」 |
| 13 | 凭据自动补齐（注册时把项目配置提升到全局） | 用户不理解为什么动了 `~/.fengagent/config.json` | 文档已解释 ✅（QUICKSTART §11 + CONFIGURATION） |
| 14 | `package.json` 的 `runtime:install` 脚本指向不存在的 `scripts/install-multica-runtime.ts` | **实际损坏**：`bun run runtime:install` 会报错 | 建议：删除该 script 或改为调用 CLI（`fengagent runtime install`）——**一行代码改动** |

### ⑥ 权限面板（§15）

| # | 门槛 | 影响 | 建议 |
|---|---|---|---|
| 15 | 权限规则的三档语义（allow/ask/deny） | 概念小门槛 | UI 下拉已带说明文案 ✅ |

## 汇总：可立即做（纯文档）vs 需代码配合

**纯文档（已在本轮完成）**：
- QUICKSTART 补全 §11-§15（Multica 接入 + 智能体 + 技能库 + 小队 + 权限面板）；
- §4 外部 Agent 接入改为 UI 优先（下一轮可改）；
- README 特性表 + 文档索引补新功能。

**需代码配合（建议清单，按性价比排序）**：
1. **修 `runtime:install` 损坏脚本**（一行：改 `fengagent runtime install`）；
2. **`.env.example`**（一个文件：四件套注释模板）；
3. **`bun run setup` 交互引导**（问 Provider/Key 写 .env，约 50 行）；
4. **小队建队表单的「先建智能体」跳转**（UI 小改）；
5. **`fengagent runtime install --dev`**（免全局安装注册，中等改动）；
6. URL 导入错误信息附白名单扩法（错误文案小改）。

以上 1-3 是「一条命令/一个文件」级别的简化；4-6 是体验优化。
