# DSH（dsh-TUI）接入 Multica 作为运行时

> 本文讲**另一件事**：把 **DSH / dsh-TUI** 注册成 Multica 的运行时，让 Multica 的智能体能绑定它、给它派单。
> 把 **FengAgentCli 自己**注册成 Multica 运行时（`runtime:install`）请见 [QUICKSTART §11](./QUICKSTART.md)；两者机制同源（都是 ACP over stdio + `command_name` 解析），差别在 profile 与凭据注入。
>
> 文中结论都来自本机实测（Windows + Multica daemon 0.7.x + dsh 0.1.0-rc.6 / dsh-acp 0.2.1-rc.2）。凡标「实测」的，都是能当场复现的；标「上游」的是 multica 源码/issue 的结论，暂时改不了。

## 0. 一页看懂

```
Multica daemon ──spawn(command_name 在 PATH 上解析)──► dsh-acp  acp
                                                          │
                            dsh --profile <p> ────────────┘
                                 │
                                 └─ 加载 profile：dsh-base bundle + @deepseek-ai/dsh-acp 插件
                                                         │
                              ACP(JSON-RPC, NDJSON over stdio) ◄──► daemon
                                                         │
                                          initialize → session/new → session/prompt …
```

三件事必须同时成立，缺一不可：

1. **DSH 侧能提供 ACP**——光装 `dsh` 不行，要有一个**声明了 `@deepseek-ai/dsh-acp` 的 profile**（见 §1）。
2. **Multica 侧能解析到命令**——服务端 runtime profile 的 `command_name` 必须在本机 PATH 上解析到**对的那个**可执行文件（见 §2）。
3. **凭据注入**——每轮任务 daemon 要注入 task-scoped `MULTICA_TOKEN`；这一块目前**官方通路还没打通**，是本篇最长的坑（见 §3）。

## 1. 前置：DSH 安装、版本与 ACP 入口

### 1.1 安装与版本

DSH（DeepSeek Harness）是一个插件化 harness，`dsh` 只是启动器：它按 `$DSH_HOME/profiles/<name>/` 里的 profile 组合出一棵插件树，再跑其中的 "app"。

```bash
npm i -g @deepseek-ai/dsh        # 或项目指定的分发方式
dsh --version                    # 本机：0.1.0-rc.6
```

`dsh --version` 报的是**启动器**版本，不是 ACP 桥的版本——真正决定协议能力的是 profile 里 `@deepseek-ai/dsh-acp` 的版本（§5 的第一号坑就出在这）。

### 1.2 `dsh` 本身不是 ACP server

`dsh` 是交互式 TUI / web 的启动器（`dsh --profile tui`、`dsh web`），**不是**一个 stdio JSON-RPC 服务。要当 Multica 运行时，得让它跑 ACP app。本机 `~/.dsh/profiles` 里能看出这个分工：

| profile | 依赖 | 用途 |
|---|---|---|
| `dsh-tui` | `@deepseek-harness-tui/dsh-tui` 0.6.1 + `dsh-base` | 交互式 TUI（人用） |
| `dsh-acp` | `@deepseek-ai/dsh-acp` **0.1.0-rc.6** | ACP server，**无 `session/resume`** |
| `dsh-acp-r` | `@deepseek-ai/dsh-acp` **0.2.1-rc.2** | ACP server，**有 `session/resume`** |
| `multica` | 无（`dependencies: {}`） | 官方 Multica bridge 的占位 profile，见 §3.1 |

所以「DSH 接入 Multica」实际用的是 **`dsh-acp` 这一支**，不是 `dsh-tui`。Multica 里显示名写成 `DSH (dsh-TUI)` 只是产品称呼。

### 1.3 ACP profile 怎么写

一个能当运行时的 DSH profile ＝ 一个目录，两个文件：

`~/.dsh/profiles/dsh-acp-r/package.json`

```json
{
  "name": "dsh-profile-dsh-acp-r",
  "private": true,
  "dependencies": { "@deepseek-ai/dsh-acp": "0.2.1-rc.2" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base"] } }
}
```

`~/.dsh/profiles/dsh-acp-r/cordis.patch.yml`

```yaml
# 覆盖默认模型（按需）
- id: agent-default-model
  config:
    provider: deepseek-official
    model: deepseek-v4-flash

# 插入 ACP server —— 就是它让进程常驻并对外提供 ACP
- insert:
    - id: acp
      name: '@deepseek-ai/dsh-acp'
      config:
        provider: deepseek-official
        model: deepseek-v4-flash
```

`cordis.yml` 保持空数组 `[]` 即可（树由 bundles + patch 层组合，别在那里手写）。

### 1.4 启动命令（ACP 入口）

```bash
dsh --profile dsh-acp-r acp
```

- `--profile <name>` 由 **dsh 启动器**消费；
- 其后的 `acp` 原样传给 profile 里的 app（即 ACP 插件），是本机约定；
- 也可以做一层 **trampoline 可执行文件**（本机的 `dsh-acp-r.exe`：`bun build --compile` 打的小壳，spawn `node .../@deepseek-ai/dsh/lib/bin.js --profile dsh-acp-r`，stdio 直通），好处是 Multica 侧只认一个 `.exe`。

> 上游 multica 源码里 daemon 对官方 DSH 驱动的是 `dsh --profile multica --stdio`。`--stdio` 同样是「传给 app 的参数」，不是 `dsh` 的一等 flag（0.1.0-rc.6 的 `dsh --help` 不列它），属于 bridge 包自己的约定。

### 1.5 先手动握手，再接 Multica

别跳过这步。直接对二进制说一句 `initialize`，能拿到 `agentInfo` 就说明 ACP 侧没问题，后面出问题一定在 Multica 侧：

```bash
# 一行 NDJSON 请求打进 stdin
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}' \
  | dsh-acp-r.exe acp
```

期望：**第一行 stdout** 就是一条 JSON-RPC 响应，`result.agentInfo` 存在，且能力里带 `sessionCapabilities.resume`。

```json
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"dsh-acp","version":"0.2.1-rc.2"},"agentCapabilities":{"loadSession":true,"sessionCapabilities":{"resume":{}}}}}
```

顺手验一下 resume 是**真存在**还是**只是参数不对**（两者的报错码不同，§5.1）：

```bash
echo '{"jsonrpc":"2.0","id":2,"method":"session/resume","params":{"sessionId":"x"}}' | dsh-acp-r.exe acp
# 0.2.1-rc.2 未打补丁：-32602 Invalid params（方法在，缺 cwd）
# 0.1.0-rc.6        ：-32601 Method not found（方法根本没有）
```

## 2. Multica 侧注册：让 daemon 发现并拉起 DSH

### 2.1 注册分两层，先分清

| 层 | 存在哪 | 管什么 |
|---|---|---|
| **服务端 runtime profile** | Multica 服务端（workspace 级） | `command_name` / `display_name` / `protocol_family` / `fixed_args` / 可见性 |
| **本机 daemon 解析** | 本机 `~/.multica/config.json` + PATH | 真正 spawn 哪个可执行文件 |

**只改一层不够**，这正是很多人卡住的地方：服务端写着 `dsh-acp`，本机 PATH 上解析到的却是另一个版本。

### 2.2 看服务端 profile

```bash
multica runtime profile list --output json
```

本机实际返回（节选，DSH 那条）：

```json
{
  "id": "cc1801f8-1f7c-4bf6-8081-d2b860e8df71",
  "command_name": "dsh-acp",
  "display_name": "DSH (dsh-TUI)",
  "protocol_family": "hermes",
  "runtime_type": "hermes",
  "fixed_args": [],
  "enabled": true,
  "visibility": "workspace"
}
```

字段就这几个要点：

- **`command_name`**：daemon **按它在 PATH 上解析**可执行文件，名字必须和 PATH 上的命令一致（本机是 `dsh-acp`）。
- **`fixed_args`**：固定追加参数，本机为空——`acp` 由 `protocol_family=hermes` 这一支自行追加。
- **`protocol_family` / `runtime_type`**：都是 `hermes`，即 ACP over stdio 家族。
- **`visibility`**：`workspace` 表示整个工作区可见可绑定；想让所有人都能用就别设成私有。

### 2.3 把本机解析钉到指定二进制：`set-path`

```bash
multica runtime profile set-path cc1801f8-1f7c-4bf6-8081-d2b860e8df71 \
  --path "C:\Users\<you>\.local\bin\dsh-acp-r.exe"

multica daemon restart        # 必做，daemon 启动时才读
```

它写进本机 `~/.multica/config.json`：

```json
{
  "server_url": "https://api.multica.ai",
  "workspace_id": "37bd52b3-114d-450a-ac77-85ba6cf71b5c",
  "profile_command_overrides": {
    "cc1801f8-1f7c-4bf6-8081-d2b860e8df71": "C:\\Users\\17261\\.local\\bin\\dsh-acp-r.exe"
  }
}
```

> **`set-path` 是按机器生效的**（本地 config），不会改服务端 profile；换台电脑要重设一次。

### 2.4 另一种：本地注册文件 `~/.multica/runtimes/<name>.json`

daemon 还会扫本地注册目录（和 FengAgentCli 的 `runtime install` 用的是同一套），一个能跑的实例：

```json
{
  "provider": "fengagent",
  "displayName": "FengAgentCli",
  "launchHeader": "fengagent acp",
  "protocol": "acp",
  "command": "fengagent",
  "args": ["acp"],
  "version": "0.2.0",
  "capabilities": ["text", "tools", "streaming", "multi-agent", "mcp"],
  "description": "开源本地 AI Agent CLI 工具",
  "workdir": "D:\\AgentCode\\FengAgentCli"
}
```

DSH 照抄结构，把 `provider` 改 `dsh`、`command` 改 `dsh-acp-r.exe`（或 `dsh`）、`args` 改 `["--profile","dsh-acp-r","acp"]` 即可。要点：

- **`launchHeader`** 是给人看的启动说明（`fengagent acp`），不影响 spawn；
- **`command` 优先用 PATH 上的名字**，回退到绝对路径——写绝对路径可移植性差，但能避开「解析到错版本」（§5.2）；
- **`workdir`** 很关键：Multica 每轮都在**全新空目录** `task-<id>/workdir` 里拉起运行时，cwd 下没有任何配置。运行时若依赖 cwd 找凭据/配置，必须靠 `workdir` 或全局配置兜住。
- 注册完同样 **`multica daemon restart`**。

### 2.5 三条路线怎么选

| 路线 | 适用 | 代价 |
|---|---|---|
| `runtime profile set-path` | 已存在的 workspace profile，只想改本机路径 | 按机器；daemon 升级后 spawn 解析可能仍绕过它（§5.2） |
| 顶替 PATH 上的同名 exe | 想让「注册/探测」和「spawn」**都**落到新栈 | 侵入性强，务必备份旧文件 |
| `~/.multica/runtimes/*.json` | 新运行时、或不想动 PATH | 与本地目录/bun 位置绑定 |

## 3. 凭据与 `MULTICA_TOKEN`（这块最坑，写实）

### 3.1 正确接入后，token 该由谁注入

**该由 Multica daemon 注入给子进程**，不是你自己写进 `.env`：

- 每轮任务 daemon 手上有一个 **task-scoped、短期、`mat_` 前缀**的 token，代表「这条任务」而不是「这个人」；
- 它 spawn 运行时进程时把 `MULTICA_TOKEN`（以及 `MULTICA_TASK_ID` / `MULTICA_AGENT_ID` / `MULTICA_DAEMON_PORT` 等）放进子进程环境；
- 运行时里的 `multica` CLI 看到这些，就以**任务身份**读写 issue / 发评论。

**官方通路**是 `@multica-ai/dsh-runtime` 这个 bridge 包：daemon 驱动 `dsh --profile multica --stdio`，bridge 负责把 token 接进 DSH 会话。

### 3.2 当前缺失的根因（三层，都要知道）

**① 上游包还没发布。** multica 源码 `server/internal/daemon/dsh_profile.go` 的注释原文大意是「Multica 自己的 DSH bridge 还没发布到 npm（multica#6936）」。本机 `~/.dsh/profiles/multica/package.json` 就是证据——`dependencies` 是空的，也没有任何 acp 插件插入：

```json
{ "name": "dsh-profile-multica", "private": true,
  "dependencies": {},
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base"] } } }
```

于是 **`dsh --profile multica` 起不来 ACP**，官方入口此路不通。我们一直在用的 `dsh-acp` / `dsh-acp-r` 就是绕这个缺口的产物，而**自定义 profile 拿不到 bridge 的 token 注入**。

**② CLI 在 0.7.2 收紧了边界。** 只要它认为自己在「agent 执行上下文」里，就**只认 `mat_` 任务 token**，普通用户 token 直接拒绝：

```
agent execution context requires MULTICA_TOKEN to be a task-scoped mat_ token
```

它判断「在不在 agent 上下文」有**两个独立信号**，任一亮起就触发：

1. 环境变量里有 `MULTICA_TASK_ID` / `MULTICA_AGENT_ID` / `MULTICA_DAEMON_PORT` 等（daemon 注入的）；
2. 从 cwd **逐级向上**找到 `.multica/daemon_task_context.json`（daemon 在任务工作目录里写的）：

```json
{ "managed_by": "multica-daemon-task",
  "agent_id": "ef81dfc3-...", "issue_id": "01a159d0-..." }
```

**③ daemon 对自定义 profile 只注入端口，不注入 token。** 实测在 DSH 会话的 shell 里能看到 `MULTICA_DAEMON_PORT`、`MULTICA_TASK_ID`，**唯独没有 `MULTICA_TOKEN`**——于是 CLI 认为「你在任务里」，又不给你任务 token，硬失败。

### 3.3 现象

任何 `multica` 命令（`issue get` / `comment add` / `repo checkout`）都会 exit 1：

```
agent execution context requires MULTICA_TOKEN to be a task-scoped mat_ token;
detected a daemon task marker at <workdir>\.multica\daemon_task_context.json
— if you are not running inside an agent task this is likely a leftover, remove it and retry
```

注意最后一句话：CLI 自己都提示「这不像是任务，就把 marker 删掉重试」——那就是官方给的规避方向。

### 3.4 规避（本次实测可复现）

要让 CLI 正常工作，必须**同时**掐掉 §3.2 ② 的两个信号，并换成用户 token：

```powershell
# ① 清掉 daemon 注入的任务标记变量
'MULTICA_TASK_ID','MULTICA_AGENT_ID','MULTICA_AGENT_NAME','MULTICA_TASK_SLOT',
'MULTICA_TASK_WORKSPACES_ROOT','MULTICA_TASK_CONFIG_ROOT',
'MULTICA_DAEMON_PORT','MULTICA_WORKSPACE_ID' |
  ForEach-Object { Remove-Item "Env:$_" -ErrorAction SilentlyContinue }

# ② 换成用户级 token（在 ~/.multica/config.json 的 token 字段里，前缀 mul_）
$env:MULTICA_TOKEN = "<你的 mul_ token>"

# ③ 关键：cd 出任务工作目录，别让 CLI 向上找到 daemon_task_context.json
cd C:\Users\<you>
multica issue get <issue-id> --output json
```

只做 ①③ 会报 token 不是 `mat_`；只做 ② 会被 marker 拦下；**三个一起做才通**（实测先只清变量 → 报 marker；只 cd 出去 → 报 token 类型；两者都做 → exit 0）。

> **这是「躲开」，不是「修好」。** 三点必须说清：
> - 发出去的评论**作者是 token 所属的人**（显示成 member），不是 agent 身份，团队靠 `author_type` 判断时会误读；
> - `mul_` token 是**用户级长期凭据**，只能放本机配置/环境变量，**绝不能写进仓库或 `.env.example`**；
> - 它不恢复「被派单时自动拿到任务身份」这个语义——真要做到，得等 §3.5。

### 3.5 永久修的两条路

1. **等上游**：`@multica-ai/dsh-runtime` 发布（multica#6936），之后用官方 `dsh --profile multica --stdio`，token 由 daemon 注入，本节的 workaround 全部可以删掉。这是正解，但不受我们控制。
2. **自建 bridge**：multica 源码支持把 bridge 指向本地目录 / tarball（`MULTICA_DSH_PROFILE_BUNDLE` 一类的环境变量）。等于自己实现 multica 的 dsh↔stdio 桥，工作量以天计，且要跟服务端协议走——除非真要长期自持，否则不建议。

### 3.6 `set-path` 改写不生效：spawn 走的是 PATH（0.7.0 实测）

这是另一类「明明 set-path 了却没生效」，和 token 无关但同样常见：

- `multica runtime list` 显示版本已是 `0.2.1-rc.2`（**注册/探测**走了 `profile_command_overrides`）；
- 但任务真正 spawn 时，daemon 按 `command_name=dsh-acp` **重新在 PATH 上解析**，落在 `~/.local/bin/dsh-acp.exe`（**旧 trampoline → 全局 dsh 0.1.0-rc.6**），完全绕过 override；
- 症状就是 `session/resume: Method not found (-32601)`——明明新二进制支持 resume。

**规避**：让 PATH 上那个同名 exe 本身就是新栈（备份旧的再覆盖）：

```powershell
Rename-Item "$env:USERPROFILE\.local\bin\dsh-acp.exe" "dsh-acp.exe.bak-0.1.0rc6"
Copy-Item   "$env:USERPROFILE\.local\bin\dsh-acp-r.exe" "$env:USERPROFILE\.local\bin\dsh-acp.exe"
multica daemon restart
```

daemon 侧对应日志（`~/.multica/daemon.log`），排障时直接 grep 这两个关键字：

```
INF custom runtime profile: using per-machine command path override ... command_path=...\dsh-acp-r.exe
INF registering custom runtime profile ... protocol_family=hermes command_path=...\dsh-acp.exe
WRN custom runtime profile: command path override not executable; falling back to PATH component=daemon ... override_path=...\dsh-acp-r.exe command_name=dsh-acp
```

第一行说明 override 生效；**第三行**说明 override 被判定不可执行、**回落 PATH**——这时 `set-path` 等于没设（常见于路径写错、文件没执行权限、或 exe 被占用）。

另外 0.7.0 起 daemon 多了一层一等 provider 解析，日志会打印：

```
INF adopted resolved agent executable component=daemon provider=dsh command=dsh
    new_path=C:\...\node_global\dsh.cmd version=0.1.0-rc.6 reason="resolved stable entry point for launch"
```

看到 `provider=dsh` 被 adopted 成 `dsh.cmd`，说明它也在按 PATH 认 `dsh`——**升级 daemon 后要重新确认这一行落到哪个版本**。

## 4. 端到端验证：注册 → 绑定 → 派单 → 真跑一单

按顺序做，每步都有明确判据，卡住时就知道停在哪一层。

### 步骤 0：ACP 自测（不涉及 Multica）

见 §1.5。判据：`initialize` 第一行就回 `agentInfo`，且带 `sessionCapabilities.resume`。**不过就别往下走**。

### 步骤 1：daemon 认到 profile

```bash
multica daemon restart
multica runtime list --output json
```

判据：
- `runtime list` 里 DSH 这条的版本是**你期望的** `0.2.1-rc.2`；
- `~/.multica/daemon.log` 里有 `registering custom runtime profile ... command_path=` 指向**正确**的 exe，且**没有** `override not executable; falling back to PATH` 警告。

### 步骤 2：确认 spawn 路径（最容易漏）

`runtime list` 对不代表 spawn 对（§3.6）。做法：在 Multica 里给这个运行时派一条**极短**任务（例如「只回复 ok」），同时盯 daemon 日志里该任务的 spawn 记录，确认命令行里的 exe 是新栈。

判据：任务日志里出现的 `command_path` / 进程命令行含 `dsh-acp-r`（或你准备好的新 exe），不含 `0.1.0-rc.6`。

### 步骤 3：建智能体并绑定运行时

在 Multica 里：**智能体 → 新建/编辑 → 运行时** 选 `DSH (dsh-TUI)`，保存。

判据：智能体详情页的运行时显示为 DSH，且「概览」里不再提示运行时不可用。一个智能体只绑一个运行时——别在多条 profile 之间反复切，容易和 PATH 解析叠加出「探测 A、spawn B」。

### 步骤 4：派单，真跑一单（最小验收）

给这个智能体派一条**有可验证产物**的最小任务，而不是寒暄。推荐：

> 在 `/tmp` 下建 `hello.txt`，内容写 `dsh-ok`，然后把文件内容读出来贴到回复里。

判据（四条全中才算通）：
1. 任务进入 `running`，不是立刻 `failed`；
2. 回复里**真有** `dsh-ok`（证明工具调用真的执行了，不是模型编的）；
3. 文件确实存在（去机器上看一眼）；
4. daemon 日志里这一轮**没有** `session/resume` / `Method not found` 报错。

### 步骤 5：验 resume（第二轮）

**在同一个会话里**追问一句（「再把内容改成 `dsh-ok-2`」）。

判据：第二轮能接上一轮的上下文，且日志里走的是 `session/resume` 而不是新开 `session/new`；返回值若是 `-32602 Invalid params`，说明 resume 方法在、但**没传 `cwd`**——resume 要带全参 `{sessionId, cwd, mcpServers: []}`。

> 旧会话（升级前创建的 `sessionId`）第一轮失败一次属预期，新建会话即可。

### 步骤 6（可选）：确认 token 语义

在这个 DSH 会话里让智能体执行 `multica issue get <某个 issue> --output json`：

- 若成功、且评论作者是 **agent 身份** → bridge 与 token 注入已通（§3.5 已修）；
- 若报 `task-scoped mat_ token` → 仍是 §3.2 的缺口，按 §3.4 规避，或维持「绕开 CLI」的工作方式。

## 5. 常见坑速查

### 5.1 `-32601` vs `-32602`：先分清是「没方法」还是「参数不对」

| 报错 | 含义 | 处理 |
|---|---|---|
| `session/resume: Method not found (-32601)` | 对端**根本没有** resume（多半跑的是 `dsh-acp` 0.1.0-rc.6） | 换 `@deepseek-ai/dsh-acp` 0.2.1-rc.2 的 profile，并确认 spawn 真落到它（§3.6） |
| `session/resume: Invalid params (-32602)` | 方法在，**参数不全** | resume 带全参 `{sessionId, cwd, mcpServers: []}`，`cwd` 不能省 |

`-32601` 出现在 0.7.0 daemon 上时，**九成是 spawn 落到了旧 exe**，不是 set-path 没写。

### 5.2 注册对、spawn 错（最费时间的一类）

三个信号，按序查：
1. `runtime list` 版本对不对（→ 注册面）；
2. daemon.log 有没有 `falling back to PATH`（→ override 没生效）；
3. 任务日志里实际命令行是哪个 exe（→ spawn 面）。

三者可以**互相不一致**，这是设计使然：探测走 override、spawn 走 `command_name`。

### 5.3 stdio 协议：stdout 只能有 JSON-RPC

- 一行一帧（NDJSON），**stdout 不许混任何日志/进度条/彩色输出**；多打一行 `console.log` 就会让对端解析失败；
- 日志一律走 **stderr**；
- 进程必须常驻（ACP server 不退出），退出即被判任务失败；
- 冷启动慢的话握手超时要放宽（本机经验：握手 120s 容 dsh 冷启，prompt 10min）。

### 5.4 schannel / SSL：Windows 上 git 连不上 github:443

Windows 原生 schannel 后端在部分网络下会握手失败 / connection reset。**用 openssl 后端绕过**（不改全局配置）：

```bash
git -c http.sslBackend=openssl fetch
git -c http.sslBackend=openssl push
git -c http.sslBackend=openssl ls-remote
```

网络间歇抖动是常态，push 建议**退避重试**并事后用 `ls-remote` 复核远端 tip，别以「命令没报错」当推送成功。

### 5.5 沙箱 spawn：`EPERM: uv_spawn`

在受限文件沙箱里（本机 DSH workspace-write），spawn **工作目录之外**的可执行文件、且要 piped stdio 时会被拒：

```
EPERM: operation not permitted, uv_spawn 'C:\Users\...\.local\bin\dsh-acp-r.exe'
[sandbox: file access denied under workspace-write mode]
```

含义：**这不是 DSH 或 Multica 的 bug**，是沙箱边界。处理：在允许的目录内运行，或对该条命令单独放行（升级权限重试一次），不要把「沙箱拒绝」误判成「运行时注册失败」。

### 5.6 Windows 路径显示

终端里 `C:\Users\17261\.local\bin\...` 有时显示成 `C:\Users\17261.local\bin\...`（反斜杠被吞）。**别照着显示出来的字符串去改配置**，以 `~/.multica/config.json` 里的实际内容为准。

### 5.7 别把 `dsh-tui` 当 ACP server

`dsh --profile dsh-tui` 是给人用的交互式界面，没有 ACP 服务端。要当运行时必须用 `dsh-acp` 那一支（§1.2）。

## 6. 相关文件与命令

| 用途 | 位置 / 命令 |
|---|---|
| DSH profile 目录 | `~/.dsh/profiles/<name>/`（`package.json` + `cordis.patch.yml`） |
| ACP 插件包 | `@deepseek-ai/dsh-acp`（**认版本**：0.2.1-rc.2 才有 resume） |
| 官方 bridge（缺） | `@multica-ai/dsh-runtime` — 未发布，multica#6936 |
| 服务端 runtime profile | `multica runtime profile list --output json` |
| 本机路径钉定 | `multica runtime profile set-path <profile-id> --path <exe>` |
| 本机配置 | `~/.multica/config.json`（`profile_command_overrides`、`token`） |
| 本地注册文件 | `~/.multica/runtimes/<name>.json` |
| daemon 日志 | `~/.multica/daemon.log`（grep `custom runtime profile`、`adopted resolved`） |
| 任务标记 | `<workdir>/.multica/daemon_task_context.json`（§3.2 ②） |
| 重启 daemon | `multica daemon restart` |

## 7. 现状小结（诚实版）

- **能让 Multica 拉起 DSH、能派单、能真跑任务**——已经成立，这就是本篇 §1–§2、§4 的路。
- **能让 DSH 在任务里以 task 身份用 `multica` CLI**——**还不成立**，卡在上游 `@multica-ai/dsh-runtime` 未发布（multica#6936）。§3.4 是绕过，不是修复。
- 因此当 DSH 作为运行时干活时，推荐的工作方式仍是：**用本机 git / bun 干活，结果在最终输出里回报**；需要发评论 / 推代码时由有凭据的一侧代做。等 §3.5 的上游通路打通，再把这一段删掉。

---

相关阅读：[快速上手 §11（FengAgentCli 注册为 Multica 运行时）](./QUICKSTART.md)、[接入外部 Agent（`runtimes.json` 与派单 7 态）](./AGENTS-DISPATCH.md)、[dsh 互通契约](./DSH-CONTRACT-MAP.md)、[配置参考](./CONFIGURATION.md)。
