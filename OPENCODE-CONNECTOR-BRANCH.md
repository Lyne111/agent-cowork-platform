# About this branch: `claude/opencode-connector`

GitHub user **Lyne111** asked for this work: add OpenCode as a new harness in Agent Cowork Platform and upload it as a new branch for review. The code, tests and notes in this branch were written by Claude, an AI assistant, at Lyne111's request. This branch is built on top of `claude/codex-connector`, so it also contains the Codex connector. Nothing here is merged, released or turned on by default.

## What changed

- **OpenCode connector** (`packages/adapters/src/opencode-runtime.ts`). Runs an implementer task through `opencode acp` (the Agent Client Protocol over stdin/stdout) inside the workbench's isolated Git workspace. It passes OpenCode's permission requests to the workbench (allow / deny / deny and stop), supports stopping a run, and records evidence (OpenCode version, session, agent, stop reason) and token usage.
- **A stricter agent, checked before anything is sent.** By default OpenCode edits files and runs commands without asking. So for each run the connector adds its own agent, `agent-cowork`, through `OPENCODE_CONFIG_CONTENT`, built from your own effective OpenCode rules:
  - edits, commands, web fetch and search, and unknown tools all ask first;
  - leaving the workspace, subagents and plan-mode switches are denied;
  - every deny rule you already have is kept, and read-only tools keep your settings.
  Before starting a session it asks OpenCode itself (`opencode debug agent agent-cowork`) which rules will really apply, and refuses to run if any of them is looser than planned. It also refuses to run if you already set `OPENCODE_CONFIG_CONTENT` or already have an agent with that name. "Allow" always means "allow once": it never picks "always allow".
- **Still off by default.** `npm start` and the desktop app don't load the connector, so OpenCode stays `dispatchReady: false`. Only trusted code that injects it (the tests and the trial command) uses it.
- **OpenCode in the workbench and `doctor`.** OpenCode is now one of the tool choices for a profile, and `doctor` finds it and shows its version, with a warning when it differs from the checked version (1.19.6).
- **Trial command** `npm run trial:opencode -- --project <folder> --command <path to opencode.exe>`. The Codex and OpenCode trial commands now share one script, `scripts/runtime-trial.ts`; `npm run trial:codex` works as before. A new `--command` option lets you point at the real program when your PATH only has an npm `.cmd` script.
- **Small fixes.** Error answers from a tool now keep the tool's own message, and two server tests that could fail under heavy load now wait for their result instead of checking too early.
- **Docs.** `docs/compatibility.md`, `docs/testing.md` and `CHANGELOG.md` (Unreleased) describe what is done and what still needs checking.

## Tests

- `npm run build`, `npm test` and `npm run format:check` pass on Linux with Node 24.22.1: 151 tests in total, 22 of them new for OpenCode.
- The new tests use a fake `opencode`, so they don't need an account or cost anything.
- The connector was also run against the real OpenCode 1.19.6 (installed with npm), without access to any model: the safety setup and check pass, the session starts and switches to the stricter agent, and when OpenCode reports an error the run is recorded as failed. With a user config that denies `rm *` and `git push *`, those stay denied and other commands ask first.

## Not tested yet

- Real OpenCode doing model work, real approvals, real stopping, and anything on Windows. The steps are in `docs/compatibility.md` under "用验证模式实测 OpenCode".

---

## 中文说明

本分支由 GitHub 用户 **Lyne111** 提出需求，由 AI 助手 Claude 按其要求编写：为 Agent Cowork Platform 加入 OpenCode 作为新的执行工具，并以新分支上传供审阅。本分支基于 `claude/codex-connector`，因此也包含 Codex 连接器。

内容包括：通过 `opencode acp` 执行实现者任务的 OpenCode 连接器；每次运行时加入只会更严格的专用代理 `agent-cowork`（编辑与命令每步询问，离开工作区与子代理被拒绝，保留你原有的拒绝规则），并在发送任务前用 OpenCode 自己的输出核对实际生效的权限；审批（“允许”只代表本次）与停止；工作台工具选项与 `doctor` 加入 OpenCode；`npm run trial:opencode` 验证模式（与 Codex 共用 `scripts/runtime-trial.ts`，新增 `--command` 参数）；相关文档与 22 项新测试。

默认不启用：`npm start` 与桌面版不加载该连接器，派单仍保持禁用。真实模型任务、审批、停止与 Windows 实测尚未完成，步骤见 `docs/compatibility.md`。
