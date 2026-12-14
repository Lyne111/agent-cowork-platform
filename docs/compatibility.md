# v0.1.0 接入兼容性与验证记录

最后更新：2026-11-28。本记录严格区分已完成检查、模拟传输测试以及仍待逐家实测验证的能力。

## 当前实现范围

已实现安全的 CLI 安装/版本探测（含 Windows `PATHEXT` 与 `.cmd`/`.exe` 区分）、能力状态模型、JSON-RPC 标准输入输出传输及只读协议初始化助手。已处理消息分片、进度与最终响应分离、原生请求关联、重复/过期回答、超时/断线的不明投递语义。进程以可执行文件与参数数组启动，不拼接 Shell 命令，不打印凭据或原始 CLI 日志。

**生产执行适配器尚未完成，三家真实派单均保持禁用（`dispatchReady: false`）。** 安装 CLI、成功握手或勾选设置不能解除这个限制。后续需要实现并验证真实会话、审批、任务交付、目录限制、停止/恢复与各家的提问通道，再提交对应适配器实现和能力证据。不能把当前限制仅归因于缺少登录信息，也不能将测试夹具接入当成真实工具就绪。

## 实测矩阵

| 工具 / 平台 | 版本与启动方式 | 已确认 | 未确认或阻塞 |
| --- | --- | --- | --- |
| Codex / Linux | `codex-cli 0.167.0-alpha.4`；`codex app-server --stdio` | 版本命令；生成 TypeScript 协议；在可写状态目录完成 `initialize → initialized` | 未创建线程或执行模型任务；审批、文件产出、停止、恢复、权限执行和用量均未验证 |
| Codex / Windows | `codex-cli 0.170.0`（原生 `.exe`）；`app-server --stdio` | `doctor` 成功探测原生 `.exe` 与版本号；`--codex-handshake` 完成只读 `initialize → initialized`（`windows/windows`）；`--help` 确认存在 `app-server`、`exec`、`review` 子命令 | 真实会话、写任务、目录限制、审批、停止、恢复与用量均未完成 Windows 实测 |
| Antigravity / Windows | `agy.exe 1.5.18`（原生 `.exe`）；`acp --stdio` | `doctor` 成功探测原生 `.exe` 与版本号；`--agy-handshake` 完成只读 ACP `initialize`（`Antigravity ACP Server 1.5.18`，协议 v1）；`--help` 确认存在 `acp` 子命令及 `stream-json` 参数 | 真实会话、ACP 权限限制、只读复核、停止与登录能力均未完成 Windows 实测 |
| DeepSeek Harness / Windows | 预期命令 `dsh`（`dsh --profile acp`） | 探测器如实报告本机未安装（`installed: false`，退出码保持诊断语义） | 本机 PATH 与常见安装目录无 `dsh` CLI（仅见桌面端更新器/运行时目录），无法执行 CLI 实测 |
| OpenCode / Linux | `opencode-ai 1.19.6`（npm 安装的原生二进制）；`opencode acp`（ACP v1） | `initialize`、`session/new`、切换到工作台专用代理、模型选择被拒绝时的错误码；在含用户自定义拒绝规则的配置下核对专用代理实际生效的权限；任务发送后服务端报错时记为失败（2026-12-14） | 环境无法访问模型服务，未完成真实写任务、审批往返和停止；Windows 行为未实测 |
| v0.1.0 首版发布门禁 | Windows + Node.js v24.22.3 + Git 2.56.1.windows.1 | `check-prerequisites`、`typecheck`、`build`、54/54 单元测试、`test:browser`、`doctor`（含 Codex/Antigravity 只读握手与 `--require-ready` 退出码 2）、零依赖打包与含中文空格目录 `install.cmd` 冷启动/二次重启全部通过 | 三家原生生产派单仍保持禁用（`dispatchReady: false`），不将握手与夹具验证记为真实工具就绪 |

`npm run doctor`（Windows PowerShell 中用 `npm.cmd run doctor`）每次根据本机重新探测，只将安装和版本检查标为已验证；不会把本页历史记录自动应用到另一台机器。`--codex-handshake`（以及若支持时的 `--agy-handshake`）仅作只读协议初始化探测，仍不会调用模型、创建线程、改变审批策略或访问已有会话。初始化会使用原生工具自己的正常配置及状态目录。

## 已核对的 Codex 协议

来源：在 Linux 环境执行 `codex app-server generate-ts --out <临时目录>` 生成的类型。不能据此直接宣布稳定 Windows 兼容。

| 原生操作 | 当前类型中确认的形状 | 使用边界 |
| --- | --- | --- |
| `initialize` | `clientInfo: { name, title, version }`；`capabilities: { experimentalApi, requestAttestation }` | 本项目传 `false`，随后发送 `initialized` 通知 |
| `thread/start` | 可选 `cwd`、`model`、权限等；结果含线程和生效配置 | 只创建工作台专用线程；不能放宽既有生效权限 |
| `turn/start` | `threadId`、`input`；文本项含 `type: "text"`、`text`、`text_elements: []` | 接受响应与最终结束通知分别处理 |
| `turn/interrupt` | `threadId`、`turnId`；返回空对象 | 返回仅表示收到中断请求；仍需结束证据 |
| `thread/read` / `thread/resume` | 关联明确的 `threadId` | 只查询工作台登记的线程；不扫描历史会话 |
| `turn/completed` | `threadId`、`turn`；状态可为 completed/interrupted/failed/inProgress | 必须校验绑定和轮次，不能把所有状态都当成功 |
| 命令/文件审批 | 不同的 `item/*/requestApproval` 请求 | 保留类型、请求编号和有效期，不统一自动批准 |
| `item/tool/requestUserInput` | 问题列表；回答为按 questionId 索引的 answers | 当前生成类型标有实验性质；需真实验证后启用 |

`item/permissions/requestApproval` 与普通命令审批结构不同；未知 server request 返回明确错误。JSON-RPC 请求 id 用于本连接关联，不能视作跨重启的幂等编号。

## Codex 执行连接器（分支 `claude/codex-connector`，待 Windows 实测）

`packages/adapters/src/codex-runtime.ts` 实现了 `RuntimeAdapter` 的 Codex 版本，通过 `codex app-server --stdio` 执行实现者任务。**它不改变派单开关：`npm start` 与桌面版都不注入它，三家仍为 `dispatchReady: false`。** 只有可信代码通过 `buildServer({ runtimes: { codex } })` 注入时才会使用，目前只有自动测试和 `npm run trial:codex` 验证模式这样做。

| 环节 | 行为 |
| --- | --- |
| 启动 | 以原生可执行文件启动（拒绝 `.cmd/.bat`），工作目录为工作台的隔离 Git 工作区；找不到 CLI 时执行记为失败，且未发送任何任务 |
| 版本 | 从 `initialize` 的 `userAgent` 读取 CLI 版本；与已记录的验证版本不同时在运行事件中提示，`doctor` 也会提示 |
| 线程 | `thread/start` 只传 `cwd`（和可选 `model`），不放宽 Codex 自己的沙箱与审批设置 |
| 权限核对 | 发送任务前核对 Codex 回报的生效设置：工作目录必须是隔离工作区；`danger-full-access`、可写目录超出工作区或未知沙箱一律拒绝执行 |
| 审批 | 命令审批与文件审批转为工作台审批（允许 / 拒绝 / 拒绝并停止本轮），未知回答按拒绝处理；其他原生请求（权限扩展、提问等）明确拒绝 |
| 停止 | 发送一次 `turn/interrupt`，收到 Codex 的 `interrupted` 结束通知后才记为已停止 |
| 结果与证据 | 按原生终态映射成功/失败/已停止；连接中断记为待核实、不重试。证据记录版本、线程、轮次、生效沙箱与审批策略；用量取 `thread/tokenUsage/updated`，标为不完整 |

已完成的检查（2026-12-14，Linux）：
- 自动测试使用模拟 `codex app-server`，覆盖成功写文件、拒绝、取消、停止、危险沙箱/目录外可写/工作目录不符时不发送、只读沙箱、失败轮次、拒收、进程崩溃、未支持的请求、版本提示，以及经由服务端接口的完整审批、成果与停止流程。
- 用真实 `codex-cli 0.170.0` 与 `0.177.4` 二进制（未登录、无法调用模型）确认：`initialize → thread/start → turn/start` 被接受，生效设置为只读沙箱 + `on-request` 审批，`turn/interrupt` 后收到 `interrupted` 并记为已停止；`0.177.4` 触发版本提示。两个版本生成的协议类型在所用字段上一致。

未确认：真实模型完成写任务、真实审批往返、Windows 上的全部行为。完成下方第 3、4、6 步并保存 `trial:codex` 输出的验证记录后，才能更新本页矩阵与 `testedVersions`。

### 用验证模式实测（Windows）

1. 准备一个可丢弃的测试项目：新建空目录，`git init`，放一个文件并提交。
2. 在本仓库运行 `npm.cmd run trial:codex -- --project <测试项目目录>`（可加 `--model <模型>`；PATH 里只有 npm 脚本时，用 `--command <codex.exe 完整路径>` 指定原生程序）。它使用独立的临时数据目录，只在本次进程中注入 Codex。
3. 确认后输入 `y`。Codex 请求写文件时，终端会列出选项：输入 `1` 允许、`2` 拒绝、`3` 拒绝并停止本轮。
4. 再运行一次，在 Codex 工作时按一次 Ctrl+C，确认结果为“已停止”。
5. 每次结束都会打印验证记录（`codex-trial-report.json`）的位置，其中含状态、证据、用量与审批决定。测试项目本身不会被修改。

## OpenCode 执行连接器（分支 `claude/opencode-connector`，待 Windows 实测）

`packages/adapters/src/opencode-runtime.ts` 实现了 `RuntimeAdapter` 的 OpenCode 版本，通过 `opencode acp`（Agent Client Protocol v1，标准输入输出上的 JSON-RPC）执行实现者任务。与 Codex 连接器一样，**它不改变派单开关**：`npm start` 与桌面版不注入它，OpenCode 为 `dispatchReady: false`，只有 `buildServer({ runtimes: { opencode } })` 这类可信注入（自动测试和 `npm run trial:opencode`）才会使用。

OpenCode 默认允许编辑文件和执行命令而不询问。为了让每一步都经过工作台审批，连接器不使用你的默认代理，而是在本次进程里通过 `OPENCODE_CONFIG_CONTENT` 加入一个名为 `agent-cowork` 的专用主代理，它的权限只会比你原来的默认代理更严格：

| 环节 | 行为 |
| --- | --- |
| 启动 | 以原生可执行文件启动（拒绝 `.cmd/.bat`），工作目录为工作台的隔离 Git 工作区；找不到 CLI 时执行记为失败，且未发送任何任务 |
| 权限准备 | 先用 `opencode debug config` 和 `opencode debug agent <默认代理>` 读出你实际生效的权限，生成专用代理：编辑、命令、联网获取与搜索以及未知工具一律改为“询问”；离开工作区（`external_directory`）、子代理（`task`）和计划模式切换一律拒绝；你已有的拒绝规则全部保留。读取、搜索等只读操作沿用你的设置 |
| 权限核对 | 再用 `opencode debug agent agent-cowork` 读出 OpenCode 实际会用的规则，逐项核对没有任何一项比预期更宽松；核对不通过、读不到配置、你已设置 `OPENCODE_CONFIG_CONTENT` 或已有同名代理时，都不会启动会话，也不发送任务 |
| 会话 | `initialize`（声明不提供文件读写和终端能力）→ `session/new`（工作区绝对路径，不加 MCP 服务器）→ 切换到 `agent-cowork`，OpenCode 未确认切换就不发送；可选模型按 `提供方/模型` 选择，找不到模型时不发送 |
| 审批 | `session/request_permission` 转为工作台审批（允许 / 拒绝 / 拒绝并停止本轮）。“允许”只选“仅本次”，从不选“始终允许”；未知回答按拒绝处理；OpenCode 发来的其他请求明确拒绝 |
| 停止 | 发送一次 `session/cancel`，并把仍在等待的审批答复为已取消；OpenCode 以 `cancelled` 结束本轮后才记为已停止 |
| 结果与证据 | `end_turn` 为成功；`cancelled`（非用户停止）、`max_tokens`、`refusal` 等为失败；OpenCode 对任务回报错误时记为失败并附它的错误信息；连接中断记为待核实、不重试。证据记录版本、会话、代理与结束原因；用量取 `session/prompt` 返回的 token 数，标为不完整 |

已知限制：专用代理不沿用你默认代理里自定义的提示词或模型（模型可在工作台配置里指定）；OpenCode 自己的临时输出目录仍按它的内置规则允许；子代理和离开工作区的操作被拒绝，需要它们的任务会失败而不是悄悄放宽。

已完成的检查（2026-12-14，Linux）：
- 自动测试使用模拟 OpenCode（`tests/adapters/fixtures/fake-opencode.mjs`），覆盖权限匹配与收紧规则、成功写文件、拒绝、拒绝并停止、命令审批、两种停止时机、专用代理未生效或未切换时不发送、不覆盖已有 `OPENCODE_CONFIG_CONTENT`、模型选择、错误与拒收、进程崩溃、未提供的能力请求、版本提示，以及经由服务端接口的完整审批、成果与停止流程。
- 用真实 `opencode-ai 1.19.6`（无法访问模型服务）运行 `trial:opencode`：权限准备与核对通过，会话建立并切换到专用代理，发送任务后 OpenCode 报告连接错误，结果如实记为失败。另在含 `rm *`、`git push *` 拒绝规则的用户配置下核对：专用代理生效后，普通命令和编辑为“询问”，原有拒绝仍为“拒绝”。

未确认：真实模型完成写任务、真实审批往返、真实停止、Windows 上的全部行为。

### 用验证模式实测 OpenCode（Windows）

1. 按 OpenCode 官方说明安装（例如 `npm.cmd install -g opencode-ai`）并运行 `opencode auth login` 登录一个模型服务；`opencode models` 可列出可用模型。
2. npm 安装在 PATH 上只放了 `opencode.cmd` 脚本，连接器不会通过它启动。请用 `--command` 指定原生程序，通常是 `%APPDATA%\npm\node_modules\opencode-ai\bin\opencode.exe`（PowerShell 中写作 `"$env:APPDATA\npm\node_modules\opencode-ai\bin\opencode.exe"`）。
3. 准备一个可丢弃的测试项目：新建空目录，`git init`，放一个文件并提交。
4. 运行 `npm.cmd run trial:opencode -- --project <测试项目目录> --command <opencode.exe 路径>`（可加 `--model <提供方/模型>`），确认后输入 `y`。OpenCode 请求写文件或执行命令时输入 `1` 允许、`2` 拒绝、`3` 拒绝并停止本轮。
5. 再运行一次，在 OpenCode 工作时按一次 Ctrl+C，确认结果为“已停止”。
6. 每次结束都会打印验证记录（`opencode-trial-report.json`）的位置。测试项目本身不会被修改。

## Windows 本地核对步骤

在自行选择的项目目录中执行以下步骤，用于补齐 Windows 兼容性验证：

1. 安装 README 锁定的 Node.js 24（`winget install --id OpenJS.NodeJS.24`），运行 `npm.cmd ci` 和 `npm.cmd run doctor`。各 agent 的登录沿用其官方流程；不要把密钥写入项目文件或上传公开 CI。
2. 分别确认官方 CLI 版本、启动方式和实际可用模型。当前安全探测器不通过 `cmd.exe` 执行 `.cmd/.bat` 启动脚本；如果 PATH 仅找到 npm 脚本，它会继续尝试同名后续 `.exe` 或如实提示。不能改用拼接命令的 `shell: true`。
3. 对每家建立新的专用会话，在一个明确提交、可丢弃的测试 Git 项目中派发最小写文件任务。保存开始/接受证据、运行事件、原生终态、文件哈希和差异；没有这一步不能标记 submit/result 支持。
4. 分别验证命令审批、文件审批和普通提问。拒绝必须生效，过期问题不能再次回答。Harness 的最小 `ask_user` 桥接仍需完成。
5. 在原生执行层验证允许目录、目录外写入拒绝、只读复核拒绝写入，以及中文/空格路径。提示词中的限制不构成权限证明。
6. 验证取消过程中保持“停止中”；确认结束后才释放占用。Harness 若使用子执行，需要真实确认 `session/close` 及后代结束；无法确认则禁止该能力。
7. 在发送前、发送后但回执前、运行中分别断开服务并恢复。未知结果须保持待核实，不能换一个请求 id 重新执行。
8. 完成一名实现者与两名独立复核者检查固定成果、用户验收的真实流程，再更新本页和 A01/A02 记录。

每条能力证据至少记录：操作系统、工具版本、日期、启动参数（无凭据）、测试场景、期望/实际结果、原生事件或文件证据、限制。未知用量显示未知；成功握手不证明登录、计费和模型可用性。

## 本仓库自动检查

`tests/adapters/transport.test.ts` 使用本地测试进程，不调用付费模型。覆盖分片 Unicode/异步进度、乱序响应、显式审批、重复回答拒绝、超时与退出的未知状态、错误语义、畸形消息、缺失可执行文件和初始化助手。它验证传输实现，不验证厂商工具。

默认 doctor 返回诊断结果；`npm run doctor -- --require-ready` 在真实接入未完成时返回退出码 2。`--json` 输出结构化结果。诊断不导出密钥、登录文件或工具的完整原始配置。

官方参考链接沿用 [PROJECT_V0.1.md](PROJECT_V0.1.md) 第 5 节。
