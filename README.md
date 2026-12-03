# Agent Cowork Platform

本机运行的多 AI 协作工作台，面向单人代码与文档任务。项目方案见 [docs/PROJECT_V0.1.md](docs/PROJECT_V0.1.md)。

当前版本为 **v0.2.1**（Windows Electron 桌面客户端 + 本地多 AI 协作工作台核心与 CLI 诊断版）：提供 Windows 桌面安装包与绿色免安装版、本地任务管理、角色与规则版本、SQLite 持久化、可靠派单核心、独立 Git worktree 工作区与固定成果快照、待核实执行人工核对入口，以及三种工具的本机安装与只读协议诊断。

**诚实边界声明**：三家原生 CLI 的完整兼容验收（含真实写文件、目录隔离、只读复核、审批与子进程终止）尚未在全平台全部完成，**当前 v0.2.1 发行入口不启用原生 agent 自动派单**（`dispatchReady` 保持 `false`）。界面会如实显示能力状态，不将模拟夹具当成真实工具。完整状态见 [兼容性记录](docs/compatibility.md)、[测试记录](docs/testing.md) 与 [CHANGELOG.md](CHANGELOG.md)。

## 在 Windows 上使用

### 方式一：下载 Windows 桌面版（推荐）

每次正式 Release 均提供 Windows x64 Electron 桌面客户端（内置工作台前端与本地服务，**无需额外安装 Node.js**；如需管理本地 Git 项目工作区，仍需本机安装 Git for Windows）：

1. 前往仓库 GitHub Releases 页面，下载以下任一产物及校验文件 `SHA256SUMS.txt`：
   - **安装版**：`Agent-Cowork-Platform-0.2.1-win-x64-Setup.exe` — 双击运行安装向导（支持自定义安装路径，自动创建桌面与开始菜单快捷方式）。
   - **绿色免安装版**：`Agent-Cowork-Platform-0.2.1-win-x64-Portable.zip` — 解压至**本地磁盘目录**（不支持从 `\\server\share` UNC 网络路径直接运行）后双击 `Agent Cowork Platform.exe` 启动。
2. 在 PowerShell 中核对 SHA-256 哈希与 `SHA256SUMS.txt` 一致后再运行：
   ```powershell
   Get-Content .\SHA256SUMS.txt
   Get-FileHash .\Agent-Cowork-Platform-0.2.1-win-x64-Setup.exe -Algorithm SHA256
   Get-FileHash .\Agent-Cowork-Platform-0.2.1-win-x64-Portable.zip -Algorithm SHA256
   ```
3. 桌面客户端默认将运行数据（SQLite、任务工作区、成果快照等）保存在 `%APPDATA%\Agent Cowork Platform\workbench-data`（可通过环境变量 `AGENT_COWORK_DATA_DIR` 覆盖）。在桌面窗口中添加项目时，可使用输入框旁的“选择文件夹”原生目录选择按钮。

### 方式二：从源码运行（开发与命令行启动）

1. 安装 **Node.js 24 LTS**（要求 `>=24.22.1 <25`，见 `.node-version`）和 **Git for Windows**，然后重新打开终端：
   ```powershell
   winget install --id OpenJS.NodeJS.24 -e --accept-package-agreements --accept-source-agreements
   ```
   > 注意：`winget` 中的 `OpenJS.NodeJS.LTS` 已指向 Node 26，不满足本仓库 `>=24.22.1 <25` 引擎要求，请明确安装 `OpenJS.NodeJS.24`。
2. 克隆本仓库，或下载源码存档并解压到**本地磁盘目录**（不支持从 `\\server\share` UNC 网络路径直接运行）。目录中应包含 `package.json` 与 `package-lock.json`。
3. 双击目录内的 **`install.cmd`**。它会检查 Node/Git、安装依赖（如 `node_modules` 与 `apps/web/dist/index.html` 已存在则跳过重复 `npm ci`，需要强制重装可传 `--reinstall`）、构建前端、运行工具诊断并启动服务；出错时保留窗口供查看。

也可以在项目根目录打开 PowerShell 手动执行（**Windows 默认 `ExecutionPolicy` 下直接输入 `npm` 会调用 `npm.ps1` 并被拦截，请使用 `npm.cmd`**）：

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd run doctor
npm.cmd start
```

如需运行 `start.ps1`（默认受 PowerShell 执行策略限制），请显式传入绕过策略参数：

```powershell
powershell -ExecutionPolicy Bypass -File .\start.ps1
```

服务默认监听 `http://127.0.0.1:3210`。在浏览器中打开终端显示的本机地址，输入同一终端给出的 8 位一次性配对码。码在 5 分钟后或连续输错 5 次后失效，在启动终端按回车即可换码。刷新同一标签页会恢复会话，服务重启后需要重新配对。桌面客户端会在工作台窗口中自动完成配对。

非交互启动器可用 Node 的 `child_process.fork` 启动 `apps/server/src/main.ts`，传入 `--pairing-ipc`，并设置 `execArgv: ['--import', 'tsx']` 及 IPC 通道。监听父进程专有通道上的 `{ type: 'pairing-code', code }` 后，将码展示给本机用户。需更新时发送 `{ type: 'request-pairing-code' }`。配对码应留在启动器界面中，避免写入日志、URL 或子进程环境。

`doctor` 会报告当前机器的工具安装、版本和未验证能力。创建和管理项目、角色、规则与任务可以独立进行。各工具沿用自己的登录方式。

## 桌面客户端开发与本地构建

- **开发联调**：运行 `npm.cmd run desktop:dev`，构建并启动桌面窗口与内嵌本地服务。
- **构建桌面安装版、绿色版与校验文件**：运行 `npm.cmd run desktop:dist`，构建产物输出到 `release/`（含 `Agent-Cowork-Platform-0.2.1-win-x64-Setup.exe`、`Agent-Cowork-Platform-0.2.1-win-x64-Portable.zip`、`SHA256SUMS.txt` 与 `win-unpacked/`，均不纳入源码 ZIP）。也可单独运行 `npm.cmd run desktop:checksums` 重新生成 `release/SHA256SUMS.txt`。
- **创建桌面快捷方式**：构建完成后，可执行以下脚本在当前用户桌面生成快捷方式：
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\create-desktop-shortcut.ps1
  ```
- **能力边界重申**：桌面客户端仅封装本地工作台运行环境与原生目录选择体验；**三家原生 CLI（Codex、Antigravity、DeepSeek Harness）的真实派单仍需完成兼容性验证**，当前 `dispatchReady` 保持 `false`，不提供绕过验证的开关。

## 文件放在哪里

- 源代码、项目文档、启动脚本：自行选择的本地项目目录。
- 默认运行数据：源码启动默认位于启动目录内的 `.local-data`（桌面客户端默认为 `%APPDATA%\Agent Cowork Platform\workbench-data`），包含 SQLite、任务工作区、成果快照等；此目录已被 Git 忽略，源码包也不包含它。
- 你交给 AI 处理的 Git 项目：由界面选择路径（支持自动去除 Windows 文件管理器“复制文件地址”附带的首尾引号，桌面端支持“选择文件夹”弹窗）。要求已有提交并且工作区干净；工具不会覆盖未提交文件。

运行数据不能位于被处理项目的目录内。可以通过环境变量将数据目录设置到 Windows 当前用户的应用数据目录，再启动：

```powershell
$env:AGENT_COWORK_DATA_DIR = Join-Path $env:LOCALAPPDATA 'AgentCowork'
npm.cmd start
```

不要在服务运行时仅复制 SQLite 主文件作备份。首版可先停止服务，再完整复制运行数据目录；任务工作区是 Git worktree，迁移它们还涉及原始 Git 仓库。保留原目录与仓库，在迁移后的机器上重新核对路径与执行状态。

## 开发、检查与打包

在 Windows PowerShell 中请将下述 `npm` 替换为 `npm.cmd`：

```text
npm ci
npm run dev
npm run build
npm test
npm run doctor -- --json
npm run test:browser
npm run package
npm run desktop:dist
```

- `dev` 自动构建前端并监听文件变化，同时监听服务端代码；前端更新后刷新浏览器。
- `npm test` 使用临时 SQLite 数据库、临时 Git 仓库与显式协议夹具，不调用付费模型。
- `npm run test:browser` 自动探测本机 Chrome / Edge / Chromium（或通过 `CHROMIUM_PATH` 指定）执行真实浏览器端到端冒烟验证。
- 在 Windows 上先运行 `npm run desktop:build`，再运行 `npm run test:desktop-session`，可验证 Electron 在首选端口和备用端口上的自动配对、刷新和重开。
- `npm run package` 使用零外部依赖的 `scripts/package.mjs`（无需 Python），生成 `artifacts/agent-cowork-platform-v0.2.1.zip` 与 `.zip.sha256` 及 `DELIVERY-MANIFEST.json`（自动排除 `release`、`apps/desktop/dist`、`*.exe`、`*.asar`、`*.blockmap` 等桌面构建产物，同时保留前端产物 `apps/web/dist/index.html`）。Windows 可用以下方式校验压缩包哈希：
  ```powershell
  (Get-FileHash .\artifacts\agent-cowork-platform-v0.2.1.zip -Algorithm SHA256).Hash
  ```

源码按 `apps/web`、`apps/server`、`packages/core`、`packages/protocol`、`packages/adapters` 和 `packages/workspace` 划分。故障恢复与状态限制由服务端验证，网页不直接控制原生工具。

## 当前功能与限制

- 可以添加本地 Git 项目、创建任务、保存角色与规则版本、查看待处理事项及事件、控制暂停派单，并在服务意外中断产生 `unverified` 执行记录时进行人工核对确认。
- 核心支持稳定请求去重、流程和工作区占用、停止待核实、固定成果复核及指定版本验收；这些执行流程通过注入测试运行时验证。
- 真实 Codex、Antigravity、DeepSeek Harness 的目录限制、只读复核、审批、停止及恢复，必须在具体工具版本与系统上验证后才能接到派单入口。当前仅有安装与只读协议初始化诊断，不提供绕过验证的开关。
- 不自动合并、推送或部署，不接管原有桌面聊天，不宣称实现模型费用硬封顶。

## 贡献者

- [Lyne111](https://github.com/Lyne111)：项目作者与维护者。
- Antigravity（Google）：协助修订初始代码、修复一系列问题，并在审查通过后发布基于 Electron 的 Windows 版本（v0.2.0）。
- Claude（Anthropic）：v0.2.0 之后的界面改进，包括如实显示派单状态、可读性与对比度、看板与列表视图、深色模式，以及前端代码整理。

许可证：Apache-2.0。贡献约定见 [CONTRIBUTING.md](CONTRIBUTING.md)。
