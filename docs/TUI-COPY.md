# TUI 复制功能（copy-mode）设计与原理

> 适用分支：`agent/dsh/age-35`（基线 `9224915`）
> 目标：在 Ink TUI 里选中并复制「输入框文字 / 回复文字 / 整屏对话」。

## 1. 先说结论

本轮没有去赌「终端原生拖选」在每台机器上都可用，而是实现了一套**内置复制模式**：

- `Ctrl+Y` 进入复制模式 → 对话被投影成纯文本快照，键盘移动光标/选区；
- `y` / `Enter` 复制选中内容（无选区时复制当前行）到系统剪贴板；
- `Esc` / `q` / `Ctrl+C` 退出，恢复滚轮与正常 TUI；
- 另提供 `/copy [last|all|input]` 作为最简兜底（默认复制最后一条回复）。

复制模式进入时会**关闭终端鼠标上报**（`?1000l ?1002l ?1003l ?1006l`），并在
Windows 上**恢复控制台 QuickEdit**（鼠标拖选/右键复制），所以即使用户更习惯
终端原生拖选，也不会被 TUI 抢走鼠标；退出时恢复进入前的状态。

## 2. 为什么 Ink / TUI 下「选中 → 右键复制」会失效

要分四层看，不能只归因于 raw mode：

### 2.1 raw mode 本身不抢鼠标，但它改变了输入语义

Ink 挂载时会对 stdin 调 `setRawMode(true)`（`ink` 的 `useStdin` 内部），
FengAgentCli 在 `packages/cli/src/commands.ts` 的 `setStdinRawMode()` /
`pauseStdin()` 里也会临时切换 raw/cooked 给 `/provider set` 的交互输入用。

raw mode 影响的是**键盘输入**：终端不再做行编辑、不再把 `Ctrl+C` 变成
SIGINT、粘贴变成逐字符输入。它本身不会让终端失去鼠标选区能力。

### 2.2 真正抢走鼠标的是「鼠标上报」（DECSET 1000/1002/1003/1006）

终端只有在应用主动打开鼠标上报后，才会把鼠标按下/拖动/滚轮作为转义序列
发给应用。打开后：

- 终端自己的「拖选 → 复制」被应用接管；
- Windows Terminal / iTerm2 等需要按住 `Shift` 才能强制本地选择；
- 右键菜单可能直接不出现（取决于终端）。

上一轮滚轮功能如果用 `ESC[?1000h` + `ESC[?1006h` 接管滚轮，就会触发这个问题。

> **本分支现状**：`git grep '1000h\|1006h\|1002h\|1003h'` 在
> `packages/cli` 下没有命中，也就是说当前基线**还没有**鼠标上报代码。
> 滚轮补丁若在别的分支，合并后复制模式里的
> `suspendMouseReporting()` 会自动把它关掉、退出时恢复，不需要改滚轮代码。

### 2.3 Windows 控制台的 QuickEdit 会被 raw mode 关掉

Windows conhost 的「快速编辑模式」（`ENABLE_QUICK_EDIT_MODE`）是鼠标拖选
的前提。Node/Bun 进入 raw mode 时会改写控制台输入模式，通常会清掉这一位；
表现就是 TUI 里拖选没有反白、右键没有复制菜单。

`packages/cli/src/tui/win-console.ts` 里新增 `setWindowsQuickEdit(enabled)`：
通过 `kernel32` 的 `GetConsoleMode` / `SetConsoleMode` 置位/清位
`ENABLE_QUICK_EDIT_MODE`（同时保证 `ENABLE_EXTENDED_FLAGS`）。只在进入复制
模式时打开、退出时关闭，避免普通 TUI 操作误触鼠标把界面冻住。

### 2.4 Ink 的持续重绘会把选区刷掉

即使鼠标能选，Ink 的 spinner（`ThinkingPet` / `SpinnerGlyph`，约 240ms 一帧）
和流式输出会不断重写屏幕；conhost 在选区期间会冻结输出，Windows Terminal
则可能因为重绘让选区错位。复制模式因此**冻结快照**，覆盖层里没有任何动画。

### 2.5 为什么不能直接读「终端里已经选中的文字」

终端选区是模拟器内部的私有状态，没有标准协议让前台程序读出来。程序只能：

1. 让终端自己复制（依赖 QuickEdit / Shift 拖选 / 右键菜单）；或
2. 自己维护一份文本缓冲区，自己实现选区，再主动写系统剪贴板。

本实现选 2，同时用 1 作为补充（复制模式关闭鼠标上报 + 打开 QuickEdit）。

## 3. 写入系统剪贴板的两条通道

Node/Bun 没有跨平台剪贴板 API，`packages/cli/src/tui/clipboard.ts` 提供：

### 3.1 系统命令（优先，支持大文本与中文）

| 平台 | 命令 | 说明 |
| --- | --- | --- |
| Windows | `powershell.exe ... Set-Clipboard` | 从 stdin 读 UTF-8 **原始字节**再解码，绕开控制台代码页 936 对中文的破坏 |
| Windows 兜底 | `clip.exe` | PowerShell 不可用时使用（UTF-8 支持因版本而异） |
| macOS | `pbcopy` | 系统自带 |
| Linux | `wl-copy` / `xclip -selection clipboard` / `xsel --clipboard --input` | Wayland 优先 `wl-copy`，X11 优先 `xclip` |

命令通过 `spawn(..., { stdio: ["pipe","ignore","ignore"] })` 启动，文本写入
stdin，3 秒超时；某条命令不存在/退出码非 0 就试下一条。

### 3.2 OSC 52（兜底，SSH/tmux 也能用）

`ESC ] 52 ; c ; <UTF-8 文本的 base64> BEL`

终端收到后直接写系统剪贴板，不依赖本地命令。限制：

- 终端要支持 OSC 52（Windows Terminal、iTerm2、kitty、WezTerm、foot 等）；
- tmux 需要 `set -g set-clipboard on`；
- 载荷有长度上限，本实现超过 100,000 个 base64 字符就不再发 OSC 52，
  避免把终端写卡；此时只依赖系统命令。

顺序是「先系统命令，失败再 OSC 52」：本地 Windows 上 PowerShell 最可靠；
远程/精简环境没有这些命令时自动落到 OSC 52。

## 4. 交互

| 场景 | 按键 | 行为 |
| --- | --- | --- |
| 正常 TUI | `Ctrl+Y` | 进入复制模式（快照当前对话 + 输入框） |
| 复制模式 | `↑↓←→` / `PgUp` / `PgDn` / `Home` / `End` | 移动光标 |
| 复制模式 | `g` / `G` | 跳到首行 / 末行 |
| 复制模式 | `v` | 设置/取消选区起点 |
| 复制模式 | `Ctrl+A` | 全选 |
| 复制模式 | `y` / `Enter` | 复制选区；无选区复制当前行 |
| 复制模式 | `Esc` / `q` / `Ctrl+C` | 退出，恢复鼠标上报与 QuickEdit |
| 任意时刻 | `/copy` | 复制最后一条助手回复 |
| 任意时刻 | `/copy all` | 复制整屏对话（含输入框） |
| 任意时刻 | `/copy input` | 复制输入框当前文字 |

复制成功会在系统消息区提示字符数与通道（`系统命令 powershell.exe` /
`OSC 52`）；失败会提示具体原因。

## 5. 涉及文件与关键函数

### 新增

- `packages/cli/src/tui/copy-mode.ts`
  - `buildCopyLines()`：把文本按显示宽度软换行，标记逻辑行/最后一段；
  - `moveCursor()`：光标移动（支持跨行、CJK/emoji 码点、翻页）；
  - `extractSelection()`：抽取选区，软换行不插 `\n`、逻辑行才插 `\n`；
  - `ensureVisible()`：滚动跟随光标；
  - `selectAllCursor()` / `lineText()` / `clampCursor()`。
- `packages/cli/src/tui/transcript.ts`
  - `buildTranscriptText()`：把 `Message` / 工具调用 / 系统消息 / 输入框
    投影成无 ANSI 的纯文本（保留 Markdown 与代码块原样）；
  - `lastAssistantText()`：最后一条助手回复（流式文本优先）。
- `packages/cli/src/tui/clipboard.ts`
  - `clipboardCommands()`：按平台给出候选命令；
  - `encodeOsc52()`：OSC 52 序列；
  - `copyText()`：系统命令 → OSC 52 的兜底编排；
  - `runClipboardCommand()`：真实执行命令并写 stdin。
- `packages/cli/src/tui/mouse-reporting.ts`
  - `setMouseReporting()`：打开/关闭 `?1000h/?1006h`；
  - `suspendMouseReporting()`：进入复制模式时挂起，返回恢复函数。
- `packages/cli/src/tui/copy-overlay.tsx`
  - `CopyOverlay`：复制模式覆盖层（行号、光标、选区反白、滚动、提示）；
  - `copyContentHeight()` / `copyGutterWidth()`：布局计算。

### 修改

- `packages/cli/src/tui/app.tsx`
  - `enterCopyMode()`：冻结快照、挂起鼠标上报、打开 QuickEdit；
  - `exitCopyMode()`：恢复终端状态；
  - `handleCopyModeKey()`：复制模式键位；
  - `copySelectionAndExit()`：抽取选区并写剪贴板；
  - `copyAndReport()`：统一的复制结果提示；
  - `useInput()`：`Ctrl+Y` 入口；复制模式优先拦截按键；
  - 渲染层：复制模式用 `CopyOverlay` 替换正常 TUI；
  - `/copy` 命令分支：`/copy last|all|input`。
- `packages/cli/src/tui/input.tsx`
  - `InputProps.onChange`：把输入框当前文字同步给 App（复制模式/`/copy input`）；
  - `InputProps.initialValue`：复制模式卸载输入框后，退出时恢复未发送的草稿。
- `packages/cli/src/tui/win-console.ts`
  - `setWindowsQuickEdit()`：恢复/关闭 Windows 控制台鼠标拖选。
- `packages/cli/src/tui/status-bar.tsx`
  - 底部提示增加 `Ctrl+Y 复制`。
- `packages/cli/src/commands.ts`
  - `COMMANDS` 增加 `copy`；
  - `CommandResult.copyRequest`；
  - `handleCopyCommand()`：解析 `last/all/input`。

### 测试

- `packages/cli/src/__tests__/copy-mode.test.ts`
- `packages/cli/src/__tests__/transcript.test.ts`
- `packages/cli/src/__tests__/clipboard.test.ts`
- `packages/cli/src/__tests__/copy-overlay.test.tsx`
- `packages/cli/src/__tests__/copy-command.test.ts`
- `packages/cli/src/__tests__/app-copy-mode.test.tsx`（App 级：Ctrl+Y / 选区 / 退出 / 草稿恢复）
- 更新 `input-autocomplete.test.tsx` 的命令数量/元数据断言。

## 6. 方案取舍

| 方案 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- |
| A. 纯原生选择（只关鼠标上报） | 代码最少，复制走终端 | 依赖终端/平台；Windows raw mode 下 QuickEdit 仍可能不可用；Ink 重绘会刷掉选区；无法复制「输入框里还没发送的文字」 | 作为补充，不单独作为主方案 |
| B. 内置复制模式（本实现） | 跨终端一致；可键盘操作；可复制输入框；可精确控制选区；可单测 | 多一层 UI；需要自己写剪贴板；长文本要处理换行 | **采用** |
| C. 只做 `/copy last` | 最简 | 不能选部分文字，不能复制输入框 | 作为兜底命令保留 |

选择 B 的关键原因：复制是「精确文本」需求，抓屏/拖选都会受 ANSI、边框、
换行、终端差异影响；从数据模型投影纯文本才能保证复制内容与回复一致。

## 7. 真实终端判定步骤（owner 本地实测）

准备：在 Windows Terminal（或 conhost）里启动 TUI，先发一条包含中文、
Markdown 代码块和多行文本的回复。

1. **进入复制模式**：按 `Ctrl+Y`，顶部应出现 `📋 复制模式`，对话变成带行号
   的纯文本，底部显示 `行 N/M`。
2. **移动**：`↑↓←→`、`PgUp/PgDn`、`Home/End`、`g/G`，光标行应高亮，
   视口跟随，不出现花屏/残留。
3. **选区**：移到起始位置按 `v`，再移动；选中片段应有反白背景，底部变为
   `已选择`。
4. **复制**：按 `y`；退出复制模式后系统消息区应显示
   `已复制 N 字符到剪贴板（系统命令 powershell.exe）`。
5. **粘贴验证**：在记事本/微信/终端里 `Ctrl+V`，内容应与选区完全一致：
   - 中文不乱码；
   - 代码块缩进保留；
   - 软换行处**不会**多出换行（只有原文的逻辑换行才有）。
6. **输入框**：在输入框打一段未发送的文字（例如 `测试输入框复制`），按
   `Ctrl+Y`，`G` 跳到底部，应能看到 `输入框:` 段；选中后复制粘贴验证。
7. **无选区**：只按 `Ctrl+Y` 再按 `y`，应复制光标所在行。
8. **退出恢复**：按 `Esc`，应回到正常 TUI；滚轮/方向键/输入都正常；
   若之前有滚轮鼠标上报，退出后应恢复（可观察滚轮是否还能滚动）。
9. **OSC 52 兜底**（可选）：在 SSH/tmux 里把 `powershell/pbcopy` 之类命令
   屏蔽（或 Linux 容器里不装 xclip），复制后应提示 `OSC 52`；tmux 需
   `set -g set-clipboard on`。Windows Terminal 可直接粘贴验证。
10. **原生拖选**（可选）：复制模式里直接用鼠标拖选（Windows 可试不按 Shift），
    右键/`Ctrl+Shift+C` 应能复制；退出复制模式后普通 TUI 仍不被鼠标干扰。

## 8. 门禁与验证命令

```bash
bun run typecheck
bun test packages/cli
bun test
```

本分支实测（Windows，Bun 1.3.14）：

- `tsc --noEmit`：通过；
- `bun test packages/cli`：194 pass / 0 fail（含 App 级复制模式集成测试）；
- `bun test` 全仓：680 pass / 2 fail —— 两个失败在基线就存在，且都属当前
  agent 沙箱/本机环境限制，与本次改动无关：
  - `packages/tools > bash tool > executes a simple command`：沙箱禁止
    `child_process` 管道（`spawn EPERM`）；
  - `上下文管理器 > invalidateSystemPrompt: 清除缓存后重新加载`：本机
    cwd/缓存相关，基线同样偶发失败。
  在普通终端/CI 上应全部通过。

合入 `refactor/cordis-graph-architecture` 后复测（可 spawn 环境，Windows，
Bun 1.3.14）：

- `tsc --noEmit`：通过（0 错）；
- `bun test packages/cli`：**328 pass / 0 fail**（App 级复制测试已适配主线
  App：mock agent 补 `getWorkdir`；退出断言从旧状态栏 `Session:` 改为新
  Header + 输入框占位）；
- `bun test` 全仓：**2132 pass / 0 fail**（基线 2075 + 复制相关 57 例）；
- §9 的合并注意事项已按第 1 条落地：`chat-view.tsx` 滚轮上报改走
  `setMouseReporting()`（原裸序列），复制模式挂起/恢复与滚轮互不打架。

## 9. 与滚轮补丁合并时的注意事项

如果滚轮功能在别处已经加了 `ESC[?1000h` / `ESC[?1006h`：

1. 打开鼠标上报时调用 `setMouseReporting(stdout, true)`（不要直接写裸序列），
   让 `mouseReportingEnabled` 状态准确；
2. 复制模式进入时 `suspendMouseReporting()` 会自动发
   `?1000l ?1002l ?1003l ?1006l`，退出时按进入前状态恢复；
3. 不要在 `CopyOverlay` 渲染期间重新打开鼠标上报，否则原生拖选会再次失效。

## 10. 已知边界

- OSC 52 是否生效取决于终端配置；不支持的终端会提示复制失败（此时系统命令
  通道通常仍可用）。
- 复制模式是**快照**：进入后新到的流式 token 不会出现在本次复制缓冲区，
  退出再进即可拿到最新内容。
- 进入复制模式会卸载输入框，退出时用 `Input.initialValue` 恢复未发送的
  草稿（光标会回到末尾）。
- 超长文本（base64 > 100k）只走系统命令；若系统命令也不可用会明确失败。
- Windows `clip.exe` 兜底对中文的支持因系统版本而异；优先走 PowerShell。
- `setWindowsQuickEdit` 只改 `ENABLE_QUICK_EDIT_MODE` 位，失败时静默降级，
  不影响键盘复制模式。
