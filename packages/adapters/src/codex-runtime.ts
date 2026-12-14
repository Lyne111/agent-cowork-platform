import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import type { Run, RunRole, RuntimeAdapter, RuntimeCallbacks, RuntimeResult, Usage } from '../../protocol/src/index.js';
import { resolveExecutable, versionWarning } from './capabilities.js';
import { initializeCodexDetailed } from './handshake.js';
import { JsonRpcFailure, StdioJsonRpcTransport, type RpcNotification, type RpcRequest } from './transport.js';

/**
 * Codex implementation runtime over `codex app-server --stdio`.
 *
 * Shapes checked against `codex app-server generate-ts` for codex-cli 0.170.0 and 0.177.4
 * (thread/start, turn/start, turn/interrupt, turn/completed, command and file approvals).
 *
 * This class is NOT wired into `npm start` or the desktop app. It is only injected by
 * tests and by the explicit verification harness `npm run trial:codex`, because real
 * Codex runs still need the Windows evidence listed in docs/compatibility.md.
 *
 * Safety rules kept from the project:
 * - the user's own Codex sandbox and approval settings are never loosened (thread/start
 *   sends no sandbox or approval override); unsafe effective settings stop the run before
 *   any turn is sent;
 * - every command/file approval is forwarded to the workbench, never auto-approved;
 * - after a turn was sent, a lost connection or timeout is reported as unknown
 *   (the scheduler marks the run unverified), never retried.
 */

export const CODEX_APPROVAL_OPTIONS = { accept: '允许', decline: '拒绝', cancel: '拒绝并停止本轮' } as const;
const decisionByAnswer: Record<string, 'accept' | 'decline' | 'cancel'> = {
  [CODEX_APPROVAL_OPTIONS.accept]: 'accept',
  [CODEX_APPROVAL_OPTIONS.decline]: 'decline',
  [CODEX_APPROVAL_OPTIONS.cancel]: 'cancel',
};

export interface CodexRuntimeOptions {
  /** Command looked up on PATH (native executable only). Default `codex`. */
  command?: string;
  /** Trusted override of the whole launch line, used by tests (e.g. node + a fake server). */
  launch?: { executable: string; args: readonly string[] };
  /** Timeout for individual protocol requests (not for the whole turn). Default 30 s. */
  requestTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

type TurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress';
const str = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max)}…` : value;

function inside(parent: string, child: string): boolean {
  const norm = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  const rel = relative(norm(parent), norm(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function real(path: string): Promise<string> {
  try { return await realpath(path); } catch { return path; }
}

/** The text sent to a tool for one implementation run, built only from the run's frozen context. */
export function buildImplementPrompt(run: Run): string {
  const { context } = run;
  const parts = [
    `你是 Agent Cowork 工作台指派的实现者（${context.profile.name}）。`,
    '只在当前工作目录中完成下面的任务。这个目录是工作台为本次任务准备的独立 Git 工作区。',
    '不要提交（git commit）、推送，也不要修改这个目录以外的文件；结束后工作台会自行保存并核对成果。',
    '',
    '## 目标', context.goal,
    '', '## 验收条件', context.criteria,
  ];
  if (context.profile.instructions.trim()) parts.push('', '## 角色说明', context.profile.instructions.trim());
  if (context.rules.length) parts.push('', '## 已确认的规则', ...context.rules.map(rule => `- （${rule.kind}）${rule.content}`));
  if (context.decisions.length) parts.push('', '## 用户已做的决定', ...context.decisions.map(item => `- ${item}`));
  parts.push('', '完成后用几句话说明：做了什么、改了哪些文件、还有什么没有完成。');
  return parts.join('\n');
}
/** Same prompt, kept under its original name. */
export const buildCodexPrompt = buildImplementPrompt;

class CodexSession {
  private transport?: StdioJsonRpcTransport;
  private exited: Promise<void> = Promise.resolve();
  private threadId: string | null = null;
  private turnId: string | null = null;
  private cliVersion: string | null = null;
  private stopRequested = false;
  private finished = false;
  private lastMessage = '';
  private lastError: string | null = null;
  private usage: Usage | undefined;
  private filesByItem = new Map<string, string[]>();
  private earlyCompletion = new Map<string, Record<string, unknown>>();
  private settle?: { resolve(turn: Record<string, unknown>): void; reject(error: Error): void };
  private interruptSent?: Promise<void>;
  private policy = { sandbox: 'unknown', approvalPolicy: 'unknown' };

  constructor(private run: Run, private callbacks: RuntimeCallbacks, private options: CodexRuntimeOptions) {}

  private notSubmitted(reason: string): RuntimeResult {
    return { status: 'failed', summary: reason, evidence: this.evidence({ turnSent: false, reason }) };
  }

  private evidence(extra: Record<string, unknown>): string {
    return JSON.stringify({
      provider: 'codex', transport: 'app-server --stdio', cliVersion: this.cliVersion,
      threadId: this.threadId, turnId: this.turnId, sandbox: this.policy.sandbox, approvalPolicy: this.policy.approvalPolicy,
      ...extra,
    });
  }

  async execute(): Promise<RuntimeResult> {
    const launch = await this.resolveLaunch();
    if ('failure' in launch) return this.notSubmitted(launch.failure);
    const workspace = await real(this.run.workspacePath);
    try {
      this.transport = new StdioJsonRpcTransport({
        executable: launch.executable, args: launch.args, cwd: workspace,
        timeoutMs: this.options.requestTimeoutMs ?? 30_000, env: this.options.env,
      });
    } catch (error) {
      return this.notSubmitted(error instanceof Error ? error.message : '无法启动 Codex。');
    }
    const transport = this.transport;
    this.exited = new Promise<void>(resolve => transport.once('exit', () => resolve()));
    transport.on('notification', (message: RpcNotification) => this.onNotification(message));
    transport.on('request', (message: RpcRequest) => { void this.onRequest(message); });
    transport.on('transportFailure', (error: JsonRpcFailure) => this.settle?.reject(error));

    // Phase 1: nothing has reached the model yet, so any failure here is a plain "not submitted".
    let threadId: string;
    try {
      const init = await initializeCodexDetailed(transport);
      this.cliVersion = init.cliVersion;
      const warning = versionWarning('codex', init.cliVersion);
      if (warning) this.callbacks.progress(warning);
      const model = this.run.model ?? this.run.context.profile.model;
      // No sandbox/approval override: the user's own Codex configuration stays in force.
      const started = record(await transport.request('thread/start', { cwd: workspace, ...(model ? { model } : {}) }));
      const thread = record(started?.thread);
      if (!started || !thread || !str(thread.id)) return this.notSubmitted('Codex thread/start 返回了无法识别的结果，未发送任务。');
      threadId = thread.id;
      this.threadId = threadId;
      const unsafe = await this.checkPolicy(started, workspace);
      if (unsafe) return this.notSubmitted(unsafe);
    } catch (error) {
      const detail = error instanceof JsonRpcFailure && error.code === 'TIMEOUT' ? 'Codex 初始化或建立会话超时' : 'Codex 初始化或建立会话失败';
      return this.notSubmitted(`${detail}，未发送任务。请先运行 npm run doctor -- --codex-handshake 检查本机 Codex。`);
    }
    if (this.stopRequested) {
      return { status: 'stopped', summary: '在发送任务前收到停止请求。', evidence: this.evidence({ turnSent: false, reason: 'stop requested before turn/start' }) };
    }

    // Phase 2: turn/start. From the moment it is written, an unknown outcome must not be retried.
    const completion = new Promise<Record<string, unknown>>((resolve, reject) => { this.settle = { resolve, reject }; });
    void completion.catch(() => undefined);
    let turnResponse: Record<string, unknown> | null;
    try {
      turnResponse = record(await transport.request('turn/start', {
        threadId, input: [{ type: 'text', text: buildCodexPrompt(this.run), text_elements: [] }],
      }));
    } catch (error) {
      if (error instanceof JsonRpcFailure && error.delivery === 'rejected') {
        return { status: 'failed', summary: 'Codex 拒绝了本轮请求。', evidence: this.evidence({ turnSent: true, rejected: true, code: error.code }) };
      }
      throw error; // Delivery unknown: the scheduler records the run as unverified.
    }
    const turn = record(turnResponse?.turn);
    if (!turn || !str(turn.id)) throw new Error('Codex turn/start 响应缺少轮次编号；执行结果待核实。');
    this.turnId = turn.id;
    this.callbacks.accepted(threadId, turn.id);
    const early = this.earlyCompletion.get(turn.id);
    if (early) this.settle!.resolve(early);
    if (this.stopRequested) void this.interrupt().catch(() => undefined);

    const final = await completion;
    this.finished = true;
    return this.result(final);
  }

  private async resolveLaunch(): Promise<{ executable: string; args: readonly string[] } | { failure: string }> {
    if (this.options.launch) return this.options.launch;
    const executable = await resolveExecutable(this.options.command ?? 'codex');
    if (!executable) return { failure: '未找到 codex 可执行文件，未发送任务。请先按官方说明安装 Codex CLI 并登录。' };
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
      return { failure: '只找到 Codex 的 .cmd/.bat 启动脚本；为避免经 Shell 执行，请安装官方原生 codex.exe。未发送任务。' };
    }
    return { executable, args: ['app-server', '--stdio'] };
  }

  /** Returns a reason to stop when the user's effective Codex settings reach beyond the task workspace. */
  private async checkPolicy(started: Record<string, unknown>, workspace: string): Promise<string | null> {
    const sandbox = record(started.sandbox);
    const type = str(sandbox?.type) ? sandbox.type : 'unknown';
    this.policy.sandbox = type;
    const approval = started.approvalPolicy;
    this.policy.approvalPolicy = typeof approval === 'string' ? approval : approval && typeof approval === 'object' ? 'granular' : 'unknown';
    if (!str(started.cwd) || !inside(workspace, await real(started.cwd)) || !inside(await real(started.cwd), workspace)) {
      return 'Codex 报告的工作目录与任务工作区不一致，未发送任务。';
    }
    if (type === 'readOnly') return null;
    if (type === 'workspaceWrite') {
      const roots = Array.isArray(sandbox?.writableRoots) ? sandbox.writableRoots.filter(str) : [];
      for (const root of roots) {
        if (!inside(workspace, await real(root))) {
          return 'Codex 配置允许写入任务工作区以外的目录（writable_roots）。为保护其他文件，未发送任务；请在 Codex 配置中去掉额外的可写目录后再试。';
        }
      }
      return null;
    }
    if (type === 'dangerFullAccess') return 'Codex 当前配置为完全访问（danger-full-access），可写入任务工作区以外的文件。为安全起见未发送任务；请把 Codex 的 sandbox_mode 改为 workspace-write 或 read-only。';
    return `Codex 报告了本工作台未验证的沙箱类型（${type}），未发送任务。`;
  }

  private belongs(params: Record<string, unknown> | null): boolean {
    return !!params && params.threadId === this.threadId && (this.turnId === null || params.turnId === undefined || params.turnId === this.turnId);
  }

  private onNotification(message: RpcNotification): void {
    const params = record(message.params);
    if (!params || !this.threadId || params.threadId !== this.threadId) return;
    switch (message.method) {
      case 'turn/completed': {
        const turn = record(params.turn);
        if (!turn || !str(turn.id)) return;
        if (this.turnId === null) this.earlyCompletion.set(turn.id, turn);
        else if (turn.id === this.turnId) this.settle?.resolve(turn);
        return;
      }
      case 'item/started': {
        const item = record(params.item);
        if (item?.type === 'fileChange' && str(item.id) && Array.isArray(item.changes)) {
          this.filesByItem.set(item.id, item.changes.map(change => record(change)?.path).filter(str));
        }
        return;
      }
      case 'item/completed': {
        if (!this.belongs(params)) return;
        const item = record(params.item);
        if (!item) return;
        if (item.type === 'agentMessage' && str(item.text)) {
          this.lastMessage = item.text;
          this.callbacks.progress(`Codex：${clip(item.text, 4000)}`);
        } else if (item.type === 'commandExecution' && str(item.command)) {
          const exit = typeof item.exitCode === 'number' ? `，退出码 ${item.exitCode}` : '';
          this.callbacks.progress(`Codex 运行了命令：${clip(item.command, 300)}${exit}`);
        } else if (item.type === 'fileChange' && Array.isArray(item.changes)) {
          const paths = item.changes.map(change => record(change)?.path).filter(str);
          if (paths.length) this.callbacks.progress(`Codex 修改了文件：${clip(paths.join('、'), 1000)}`);
        }
        return;
      }
      case 'thread/tokenUsage/updated': {
        const total = record(record(params.tokenUsage)?.total);
        if (total && typeof total.inputTokens === 'number' && typeof total.outputTokens === 'number') {
          // Reported by Codex for this new thread; not reconciled with billing, so never marked complete.
          this.usage = { inputTokens: total.inputTokens, outputTokens: total.outputTokens, source: 'codex thread/tokenUsage/updated', complete: false };
        }
        return;
      }
      case 'error': {
        const error = record(params.error);
        if (params.willRetry === false && str(error?.message)) this.lastError = clip(error.message, 500);
        return;
      }
      default:
    }
  }

  private async onRequest(message: RpcRequest): Promise<void> {
    const transport = this.transport!;
    const params = record(message.params);
    const decline = (text: string) => transport.respond(message.id, { error: { code: -32601, message: text } }).catch(() => undefined);
    if (message.method !== 'item/commandExecution/requestApproval' && message.method !== 'item/fileChange/requestApproval') {
      // Permission escalation, user-input and legacy requests are not verified yet: refuse clearly.
      this.callbacks.progress(`Codex 发来本工作台尚不支持的请求（${clip(message.method, 80)}），已拒绝。`);
      await decline('Not supported by Agent Cowork; request declined.');
      return;
    }
    if (!this.belongs(params) || this.finished) {
      await decline('Request does not belong to the active Agent Cowork turn.');
      return;
    }
    const isCommand = message.method === 'item/commandExecution/requestApproval';
    const itemId = str(params!.itemId) ? params!.itemId : 'unknown';
    const callback = str(params!.approvalId) ? `:${params!.approvalId}` : '';
    const lines: string[] = [];
    if (isCommand) {
      lines.push('Codex 请求运行命令：');
      if (str(params!.command)) lines.push(clip(params!.command, 2000));
      if (str(params!.cwd)) lines.push(`目录：${clip(params!.cwd, 500)}`);
    } else {
      lines.push('Codex 请求修改文件。');
      const files = this.filesByItem.get(itemId);
      if (files?.length) lines.push(`文件：${clip(files.join('、'), 1500)}`);
      if (str(params!.grantRoot)) lines.push(`并请求在本会话内允许写入：${clip(params!.grantRoot, 500)}`);
    }
    if (str(params!.reason)) lines.push(`原因：${clip(params!.reason, 1000)}`);
    let answer: string;
    try {
      answer = await this.callbacks.approval({
        nativeId: `${isCommand ? 'command' : 'file'}:${itemId}${callback}:${String(message.id)}`,
        kind: isCommand ? 'codex.command' : 'codex.fileChange',
        prompt: lines.join('\n'),
        options: Object.values(CODEX_APPROVAL_OPTIONS),
      });
    } catch {
      transport.invalidateRequest(message.id);
      return; // The run ended or the service is closing; the request is no longer answerable.
    }
    const decision = decisionByAnswer[answer] ?? 'decline';
    await transport.respond(message.id, { result: { decision } }).catch(() => undefined);
  }

  private result(turn: Record<string, unknown>): RuntimeResult {
    const status = turn.status as TurnStatus;
    const error = record(turn.error);
    const failure = str(error?.message) ? clip(error.message, 500) : this.lastError;
    const evidence = this.evidence({
      turnSent: true, turnStatus: status,
      completedAt: typeof turn.completedAt === 'number' ? turn.completedAt : null,
      ...(failure ? { error: failure } : {}),
    });
    const summary = this.lastMessage ? clip(this.lastMessage, 8000) : undefined;
    if (status === 'completed') return { status: 'succeeded', evidence, summary: summary ?? 'Codex 已完成本轮。', usage: this.usage };
    if (status === 'interrupted') return { status: 'stopped', evidence, summary: summary ?? 'Codex 本轮已按停止请求中断。', usage: this.usage };
    if (status === 'failed') return { status: 'failed', evidence, summary: failure ? `Codex 执行失败：${failure}` : 'Codex 执行失败。', usage: this.usage };
    return { status: 'unverified', evidence, summary: 'Codex 报告了无法确认的结束状态，请人工核对。', usage: this.usage };
  }

  /** Ask Codex to interrupt the active turn. Resolving only means the request was received. */
  interrupt(): Promise<void> {
    this.stopRequested = true;
    if (!this.transport || !this.threadId || !this.turnId || this.finished) return Promise.resolve();
    this.interruptSent ??= this.transport.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, 15_000).then(() => undefined);
    return this.interruptSent;
  }

  /**
   * Stops the Codex process and waits briefly for it to exit, so the workspace is no longer
   * in use (Windows keeps a running process's working folder locked) before the scheduler
   * captures or removes it. Waiting is bounded; the transport force-stops a stuck process.
   */
  async close(waitMs = 5_000): Promise<void> {
    if (!this.transport) return;
    this.transport.close();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.exited, new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); })]);
    if (timer) clearTimeout(timer);
  }
}

export class CodexRuntime implements RuntimeAdapter {
  private sessions = new Map<string, CodexSession>();

  constructor(private options: CodexRuntimeOptions = {}) {}

  /** Implementation only. Read-only review through Codex is not built or verified yet. */
  supports(role: RunRole): boolean { return role === 'implement'; }

  async submit(run: Run, callbacks: RuntimeCallbacks): Promise<RuntimeResult> {
    if (run.provider !== 'codex' || run.role !== 'implement') throw new Error('CodexRuntime only runs Codex implementation executions.');
    const session = new CodexSession(run, callbacks, this.options);
    this.sessions.set(run.id, session);
    try { return await session.execute(); }
    finally { this.sessions.delete(run.id); await session.close(); }
  }

  async cancel(run: Run): Promise<void> {
    // The scheduler only cancels runs it has handed to submit(), which registers the session synchronously.
    await this.sessions.get(run.id)?.interrupt();
  }
}
