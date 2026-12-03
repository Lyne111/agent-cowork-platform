# Changelog

本文档记录 Agent Cowork Platform 的公开版本变更与真实能力边界。

## [Unreleased]

### 界面改进
- **如实说明派单状态**：当没有任何工具通过派单验证时（v0.2.0 中三种工具均为 `dispatchReady: false`），任务看板与项目页顶部显示“AI 自动派单在此版本尚未启用”提示；页头状态显示“派单入口未启用”而非“派单未暂停”。暂停/恢复派单开关保留，它仍是有效的服务端安全开关。禁用的按钮会说明原因。
- **可读性**：正文不小于 13–14px，12px 仅用于标签、计数与时间；所有文字颜色在各背景上的对比度不低于 4.5:1；禁用按钮改为明确的灰色样式，不再整体半透明。
- **更紧凑的页头**：移除英文小标题、看板标语与四个统计卡片；任务看板标题显示任务数，“新建任务”按钮移入页头，任务在页面中的起始位置上移约 150px。
- **真正的看板与列表视图**：看板按状态分列（待分配、执行中、被阻塞、待验收、已完成），已取消任务可在列表中查看；列表视图每行一个任务。所选视图会记住。手机上看板列可左右滑动，状态筛选横向滚动。
- **深色模式**：跟随系统设置；Electron 窗口背景色也随系统明暗切换。
- **细节**：长路径中间省略并可一键复制完整路径；所有可交互元素有清晰的键盘焦点框；操作提示移到右下角（手机上位于底部导航之上），不再遮挡内容。

### 开发
- 新增 Prettier（`npm run format` / `npm run format:check`，范围为 `apps/web`），并在 CI 中检查格式。
- 前端样式拆分到 `apps/web/src/styles/` 下的多个文件，颜色与字号统一为 `tokens.css` 中的设计变量；看板拆分到 `Board.tsx`。
- `npm run test:browser` 额外检查派单提示、看板列与列表视图。

## [0.2.0] - 2026-11-28

首个提供正式 Windows Electron 桌面安装版与绿色免安装版发布产物的版本。

### 新增与改进
- **版本统一升至 `0.2.0`**：同步更新 `package.json`、`package-lock.json`、Web 侧边栏版本展示（`v0.2.0`）与适配器协议握手 `CLIENT_INFO.version`。
- **Electron 桌面客户端打包与引导**：新增桌面端运行与打包流程（`npm.cmd run desktop:dev`、`npm.cmd run desktop:dist`），支持通过 `scripts/create-desktop-shortcut.ps1` 生成桌面快捷方式；桌面端默认将数据持久化到 `%APPDATA%\Agent Cowork Platform\workbench-data`。
- **规范 Windows Electron Release 产物与校验**：更新 `electron-builder.yml` 同时生成安装版（`Agent-Cowork-Platform-${version}-win-x64-Setup.exe`）、绿色版（`Agent-Cowork-Platform-${version}-win-x64-Portable.zip`）与未打包目录（`release/win-unpacked`）；新增 `scripts/desktop-checksums.mjs`（`npm run desktop:checksums`）生成标准 `release/SHA256SUMS.txt` 并串接入 `desktop:dist`。
- **Windows 桌面版自动 Release 工作流**：重写 `.github/workflows/release.yml`，在 `verify`（Ubuntu + Windows 矩阵检查）通过后由 `windows-latest` `publish` 任务自动构建安装版、绿色版与 `SHA256SUMS.txt`，生成简体中文发布说明并幂等上传/创建 GitHub Release。
- **前端桌面原生目录选择桥接**：新增 `apps/web/src/env.d.ts` 声明 `window.agentCoworkDesktop` Preload 契约；在 `ProjectForm` 检测到 `window.agentCoworkDesktop?.selectDirectory` 时展示“选择文件夹”按钮，支持回填路径（取消返回 `null` 保持原值、异常给出友好提示）并继续执行引号剥离逻辑；纯浏览器环境保持隐藏。
- **源码打包排除规则更新 (`scripts/package.mjs`)**：排除 `release`、`apps/desktop/dist`、`*.exe`、`*.asar`、`*.blockmap`，确保源码交付 ZIP 干净且完整包含 `apps/web/dist/index.html`。

### 能力边界
- 桌面客户端与自动 Release 机制不改变原生 CLI 派单门禁：Codex、Antigravity 与 DeepSeek Harness 的真实派单仍需逐项完成兼容性验证（`dispatchReady: false`）。

## [0.1.0] - 2026-11-28

首个面向 Windows 与 Linux 本机运行的公开基础版本（本地多 AI 协作工作台核心 + CLI 安装/协议诊断版）。

### 新增与改进
- **零依赖标准 ZIP 打包 (`scripts/package.mjs`)**：移除对外部 `python3` 的依赖（此前在无 Python 的 Windows 环境触发 Store 占位符失败），改为纯 Node.js 生成 `artifacts/agent-cowork-platform-v0.1.0.zip`、`.zip.sha256` 及带版本/Commit/构建时间/文件大小的 `DELIVERY-MANIFEST.json`。
- **Windows 路径与清理可靠性**：修复 Windows 8.3 短路径（如 `ADMINI~1`）与 `realpath()` 长路径、大小写差异导致的 `WORKSPACE_OVERLAP` 漏检；补充 `.gitattributes` 规范换行符；修复只读快照与临时 `.git` 目录在 Windows 清理时的 `EPERM` 问题。
- **待核实执行 (`unverified`) 人工核对闭环**：新增 `POST /api/runs/:id/reconcile` 端点与前端操作区，允许用户在核实原生工具已结束运行后记录停止/失败结果并解除任务冻结。
- **浏览器冒烟与本机引导优化**：`scripts/browser-smoke.ts` 自动探测 Windows Chrome/Edge 与 Linux Chromium；优化 `install.cmd`、`start.ps1`、`scripts/dev.mjs` 与端口占用提示。
- **CI 与自动发布工作流**：完善 `.github/workflows/ci.yml`（覆盖 `ubuntu-latest` 与 `windows-latest`），新增 `.github/workflows/release.yml` 支持 `v*` Tag 自动校验、打包与发布。

### 已知限制（如实声明）
- **原生 CLI 生产派单保持禁用 (`dispatchReady: false`)**：Codex、Antigravity 与 DeepSeek Harness 的真实任务交付、目录越界拦截、只读复核、审批及后代进程停止尚未完成逐项 Windows 实测（且本机缺少独立 `dsh` CLI），当前不开放原生派单，不提供绕过开关。
- **Windows PowerShell 默认策略**：在默认 `ExecutionPolicy` 为 `Restricted`/`Undefined` 的 Windows 环境，需使用 `npm.cmd`、`install.cmd` 或 `powershell -ExecutionPolicy Bypass -File .\start.ps1`。
