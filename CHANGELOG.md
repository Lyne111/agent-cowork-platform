# Changelog

本文档记录 Agent Cowork Platform 的公开版本变更与真实能力边界。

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
