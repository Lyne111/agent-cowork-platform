# 测试与发布验证记录

本页记录开发分支的验证范围、重现命令和 v0.1.0 的跨平台基线。

## 后端修复分支验证

- 在 Linux、Node.js 24.22.3 上运行 `npm run build` 和 `npm test`。核心和调度测试使用临时 SQLite 数据库、真实 Git worktree 和注入的测试运行时，覆盖全局停止、混合审批与提问、复核交接和会话权限。原生 AI 工具的执行仍需按各自版本单独验证。
- 从 `main@30ece31`（v0.2.0）生成一份 SQLite 数据库，保留已登记成果和两名指定复核者中的第一条执行。关闭数据库并复制后，以新服务连续启动两次，核对原复核 ID、补齐的复核 ID 和成果哈希均保持稳定。
- 在 Chromium 156 中验证首次配对、同标签刷新、事件流重连、规则导出、成果预览与下载。另用同一标签页跨服务重启验证重新配对。在交互终端下实测 `npm start` 与 `npm run dev` 首次发码和回车换码。
- 桌面测试使用 Electron 45.5.0，打开工作台、暂停派单并刷新，然后关闭应用、占用首选端口并重开，验证备用端口自动配对且暂停状态已保存。在 Linux 虚拟显示器和 GitHub 托管的 Windows 环境运行。[分支 CI 记录](https://github.com/Lyne111/agent-cowork-platform/actions?query=branch%3Agpt-backend-20261129)

## Codex 连接器分支验证

- 在 Linux、Node.js 24.22.1 上运行 `npm run build` 和 `npm test`。新增 18 项测试使用模拟 `codex app-server`（`tests/adapters/fixtures/fake-codex-app-server.mjs`），覆盖连接器本身与经由服务端接口的审批、成果和停止流程，不调用付费模型。
- 另用真实 `codex-cli 0.170.0`、`0.177.4` 二进制确认会话建立与停止，结果记录在 [compatibility.md](compatibility.md)。真实写任务与 Windows 行为需按该页“用验证模式实测”完成。

## OpenCode 连接器分支验证

- 在 Linux、Node.js 24.22.1 上运行 `npm run build` 和 `npm test`。新增 22 项测试使用模拟 OpenCode（`tests/adapters/fixtures/fake-opencode.mjs`），覆盖权限收紧与核对、连接器本身以及经由服务端接口的审批、成果和停止流程，不调用付费模型。
- 另用真实 `opencode-ai 1.19.6` 运行 `npm run trial:opencode`，确认权限准备、会话建立和出错时如实记为失败，结果记录在 [compatibility.md](compatibility.md)。真实写任务、审批、停止与 Windows 行为需按该页“用验证模式实测 OpenCode”完成。

## 环境与验证状态总览

| 环境 / 检查项 | 当前状态 | 证据范围与说明 |
| --- | --- | --- |
| Linux (Node 24.22.1) 开发基线 | 已通过（历史记录） | `npm run build`、`npm test`（43 项）、`npm run test:browser`、Codex stdio 握手 |
| Windows 本机初始基线 (Node 24.22.3) | 已修复并复验通过 | 初次实测暴露 `workspace.test.ts:66`（8.3 短路径 vs `realpath`）及 `package.py` 缺 Python 阻塞，均已在 v0.1.0 修复 |
| Windows v0.1.0 首版发布验收 (Node 24.22.3 + Git 2.56.1.windows.1) | **已全部通过（6/6 门禁签字）** | `npm.cmd run build`、`npm.cmd test`（**54/54 通过，0 失败，0 跳过**：`transport` 12、`core` 14、`server` 13、`workspace` 15）、`npm.cmd run test:browser`（Chrome 无错）、`doctor` 含 `codex 0.170.0`/`agy 1.5.18` 只读握手与 `dsh` 未安装诊断（`--require-ready` 返回 2）、`npm.cmd run package`（60 文件 ZIP + SHA256 一致）及含中文空格目录 `install.cmd` 冷启动与二次重启（`/`、`/api/session`、`/api/state` 均返回 200） |

## 测试覆盖说明

核心/集成测试使用真实 SQLite（WAL）和临时 Git 仓库；协议对端与执行者使用明确标记的测试夹具，不访问付费模型。夹具会实际写文件，服务实际创建 worktree、捕获成果、核验哈希、运行两次夹具复核并接受用户验收；该结果只证明内部编排可靠，不能记为三家真实协作 A02 通过。

已覆盖能力边界：
- 发送结果不明时不重投、重复及冲突请求幂等去重、停用角色与暂停派单、迟到事件隔离。
- 固定成果不可变与 SHA-256 防篡改、旧验收页面失效、原生问题回调去重、停止请求无响应保持 `stopping`。
- `unverified` 状态服务重启恢复保护与人工核对（`POST /api/runs/:id/reconcile`）、SSE 断线补读、第二服务实例文件锁拒绝。
- Windows 8.3 短路径 / 大小写碰撞、`core.autocrlf=true`、只读目录/文件清理、NTFS junction 防护等专项回归（共 54 项单元/集成测试全部通过）。

## 重现步骤

Windows PowerShell 中请使用 `npm.cmd`：

```powershell
node scripts/check-prerequisites.mjs
npm.cmd ci
npm.cmd run build
npm.cmd test
npm.cmd run doctor -- --json
npm.cmd run test:browser
npm.cmd run package
```

浏览器端到端验证说明：`scripts/browser-smoke.ts` 会自动探测 Windows 本机 Chrome / Edge 与 Linux Chromium（也可通过 `CHROMIUM_PATH` 环境变量覆盖，或执行 `npx playwright install chromium`）。验证过程会创建并清理含中文与空格的临时项目与数据库；截图写入被 Git 忽略的 `artifacts/` 目录。

打包校验说明：`npm.cmd run package` 执行零依赖的 `scripts/package.mjs`，产出 `artifacts/agent-cowork-platform-v0.1.0.zip` 与 `artifacts/agent-cowork-platform-v0.1.0.zip.sha256`。

## 尚未完成的发布后演进条件（不纳入 v0.1.0 真实派单）

- **A01、A02**：三家原生运行器与真实协作尚未接入生产派单；安装或协议握手成功不能替代实际任务验证。
- **A08—A10、A12**：内部停止、审批、恢复及权限检查已测试，原生客户端的权限范围、子执行终止、真实只读复核和恢复仍需在锁定版本上逐家验证。
- **Harness `ask_user` 桥接与审批映射**：需在拥有独立可测 `dsh` CLI 与锁定版本后完成实测。
- **A19 / A20 增强**：更完整的上下文超限接力与可配置时长/用量提醒阈值留待后续版本。

生产派单保持禁用（`dispatchReady: false`），并且没有通过界面、环境变量或配置文件绕过该限制的开关。
