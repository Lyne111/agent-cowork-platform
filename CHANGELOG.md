# Changelog

本文档记录 Agent Cowork Platform 的公开版本变更与真实能力边界。

## [Unreleased]

### 新增（分支 `claude/codex-connector`，尚未发布）
- **Codex 执行连接器**（`packages/adapters/src/codex-runtime.ts`）：通过 `codex app-server --stdio` 执行实现者任务，转发命令与文件审批，支持停止，并在发送任务前拒绝过宽的沙箱或工作目录。**派单能力不变**：`npm start` 与桌面版不注入它，Codex 仍为 `dispatchReady: false`，详见 [docs/compatibility.md](docs/compatibility.md)。
- `npm run trial:codex`：在终端里用真实 Codex 跑一次最小写文件任务，用于 Windows 实测并保存验证记录。
- 工具版本提示：本机 CLI 版本与已记录的验证版本不同时，`doctor` 与运行事件会说明之前的验证结果不能直接沿用。
- `RuntimeAdapter` 等运行时接口移到 `packages/protocol`，服务端仍导出同名类型。

### 新增（分支 `claude/opencode-connector`，基于上面的 Codex 分支，尚未发布）
- **OpenCode 执行连接器**（`packages/adapters/src/opencode-runtime.ts`）：通过 `opencode acp` 执行实现者任务。运行时加入一个只会更严格的专用代理 `agent-cowork`（编辑与命令每步询问，离开工作区与子代理被拒绝，保留用户原有拒绝规则），并在发送任务前用 OpenCode 自己的输出核对实际生效的权限。转发审批（从不选“始终允许”），支持停止。**派单能力不变**：OpenCode 为 `dispatchReady: false`，详见 [docs/compatibility.md](docs/compatibility.md)。
- 工作台的工具选项与 `doctor` 探测加入 OpenCode。
- `npm run trial:opencode`：在终端里用真实 OpenCode 跑一次最小写文件任务。两个验证命令合并为 `scripts/runtime-trial.ts`，并新增 `--command` 参数用于指定原生程序路径。

## [0.2.1] - 2026-12-03

整理与加固版本：合并 v0.2.0 之后的界面改进分支与后端修复分支，并修复交叉审查发现的问题。**不改变派单能力**：Codex、Antigravity、DeepSeek Harness 仍为 `dispatchReady: false`。

### 安全
- **可信启动入口配对**：用户会话改由可信启动入口建立。浏览器首次打开时输入终端显示的一次性 8 位配对码（5 分钟有效、5 次失败锁定、成功即作废）；桌面端由主进程为工作台窗口自动配对。凭据保存在当前标签页的 `sessionStorage` 并通过请求头提交，事件流与成果下载改为带鉴权的 fetch；服务重启后旧会话失效。普通本机进程无法调用审批与验收等用户专属接口。
- 测试失败截图遮罩配对码，会话凭据比较只输出是否相等。

### 可靠性修复
- **全局停止**只作用于有未结束执行的任务，不再冻结新建或待验收任务；停止意图的覆盖范围持久化，重复点击不会停掉恢复后才应派发的复核。`/api/state` 新增 `stopAll` 计数，`POST /api/control/stop-all` 返回 `{ groups, affectedRuns }`。
- 同一执行的最后一个审批或提问答复后，执行从“等待用户”恢复为运行中。
- **成果登记与复核入队**在同一事务内完成，启动时补齐中断的复核；同一回执中的执行退出与复核意见原子保存，写入失败时仍保留已确认的退出证据、用量与命令终态。
- 复核准备期间失去派单能力或服务开始关闭时，不再投递；关闭流程处理准备中的执行。
- 新增 `POST /api/tasks/:id/continue-artifact`：用于 v0.2.0 旧库中因复核缺少结论而错误冻结的任务，保留原证据、恢复同伴原执行、允许跳过缺意见者，不自动重发；仍缺人工决定时任务保持阻塞并说明原因。
- 尚未发送的排队复核可单独跳过；`/api/state` 新增 `queueBlocks` 说明排队执行暂不能领取的原因。
- 启动恢复清理旧库中待核实执行名下已失效的提问与审批。
- 评论、角色、规则写入支持可选 `requestId` 幂等；所有错误返回 `{ error, code }` 与正确状态码；缺失静态资源与未定义写路由返回 404/405，而非首页。
- `/api/state` 新增 `lastEventSeq`；项目、角色、规则、暂停等全局变更也会推送事件流通知。

### 界面修复
- 快照按事件序号串行应用，不会被较旧的响应覆盖；首次加载失败自动退避重试，重连后补读快照，其他窗口的暂停状态会同步。
- 写入成功但刷新失败时不再重复写入；结果未知的写入保留原编号供“重试上次提交”，横幅显示提交时冻结的任务短编号、项目与成果版次。
- 跳过复核绑定打开时的任务版本与成果，成果变化后需重新确认；验收遇到版本冲突时提供“查看最新成果”。
- 待处理事项可直接定位到具体审批、提问、待核实执行或待验收成果。
- 无可派单工具时，解除暂停的提示为“已解除暂停，AI 派单仍未启用”；停止全部显示服务端计数，并区分已停止与待确认结束的执行。
- 编辑跨项目角色规则时保留“适用所有项目”；列表长名称不再覆盖相邻列；导航、弹窗与筛选补充无障碍名称和状态。

### 已知问题
- 同项目、同名、同成果版次且任务编号前 8 位相同的两笔待重试验收，横幅仍无法区分（概率极低）。
- 验收与继续成果弹窗内不显示项目名，需回看任务详情。
- 数据库空间不足期间，任务可能暂显“执行中”或缺少诊断说明，释放空间并重启后自动纠正。
- 本机 `dsh` 为 npm `.cmd` 启动脚本，安全探测器不经 `cmd.exe` 执行，因此显示“版本未知”。
- 原生 CLI 会自动更新（本机 Antigravity 已由 1.5.18 升至 1.5.23），既有兼容性实测仅适用于记录的版本。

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
