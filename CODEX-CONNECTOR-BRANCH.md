# About this branch: `claude/codex-connector`

GitHub user **Lyne111** asked for this work: build the Codex connector for Agent Cowork Platform and upload it as a new branch for review. The code, tests and notes in this branch were written by Claude, an AI assistant, at Lyne111's request. Nothing here is merged, released or turned on by default.

## What changed

- **Codex connector** (`packages/adapters/src/codex-runtime.ts`). Runs an implementer task through `codex app-server --stdio` inside the workbench's isolated Git workspace. It passes Codex's command and file approvals to the workbench (allow / deny / deny and stop), supports stopping a run, and records evidence (Codex version, thread, turn, sandbox, approval policy) and token usage.
- **Safety checks before any task is sent.** It never loosens Codex's own sandbox or approval settings. If Codex reports full disk access, writable folders outside the workspace, or the wrong working folder, the run fails before the task is sent. Unknown answers count as deny, and request types it doesn't support are refused.
- **Still off by default.** `npm start` and the desktop app don't load the connector, so Codex stays `dispatchReady: false`. Only trusted code that injects it (the tests and the new trial command) uses it.
- **Trial command** `npm run trial:codex -- --project <folder>` (`scripts/codex-trial.ts` on this branch; on `claude/opencode-connector` it became `scripts/runtime-trial.ts`, and the command stays the same). Runs one small write-a-file task with real Codex in the terminal, using a temporary data folder, asks you about each approval, stops on Ctrl+C, and saves a verification record.
- **Version warning.** `doctor` and run events now say when the installed Codex or Antigravity version differs from the versions that were checked before.
- **Small refactor.** The runtime interfaces moved from the server scheduler to `packages/protocol`; the server still exports the same types.
- **Docs.** `docs/compatibility.md`, `docs/testing.md` and `CHANGELOG.md` (Unreleased) describe what is done and what still needs checking.

## Tests

- `npm run build` and `npm test` pass on Linux with Node 24.22.1: the 111 existing tests plus 18 new ones (129 total).
- The new tests use a fake `codex app-server`, so they don't need a Codex account or cost anything.
- The connector was also run against real Codex 0.170.0 and 0.177.4 binaries without an account: the session starts, stopping works, and 0.177.4 shows the version warning.

## Not tested yet

- Real Codex doing model work, real approvals, and anything on Windows. The steps are in `docs/compatibility.md` under "用验证模式实测".

---

## 中文说明

本分支由 GitHub 用户 **Lyne111** 提出需求，由 AI 助手 Claude 按其要求编写：为 Agent Cowork Platform 实现 Codex 执行连接器，并以新分支上传供审阅。内容包括 Codex 连接器、发送任务前的权限核对、审批与停止、`npm run trial:codex` 验证模式、工具版本提示，以及相关文档与 18 项新测试。默认不启用：`npm start` 与桌面版不加载该连接器，派单仍保持禁用。真实模型任务与 Windows 实测尚未完成，步骤见 `docs/compatibility.md`。
