import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import type { Run, RunRole, RuntimeAdapter, RuntimeCallbacks, RuntimeResult, Usage } from '../../protocol/src/index.js';
import { resolveExecutable, versionWarning } from './capabilities.js';
import { buildImplementPrompt } from './codex-runtime.js';
import { JsonRpcFailure, StdioJsonRpcTransport, type RpcId, type RpcNotification, type RpcRequest } from './transport.js';

/**
 * OpenCode implementation runtime over `opencode acp` (Agent Client Protocol v1, stdio).
 *
 * Checked against opencode-ai 1.19.6 (initialize, session/new, session/set_config_option,
 * session/prompt, session/cancel, session/request_permission) and its docs.
 *
 * Like the Codex runtime, this class is NOT wired into `npm start` or the desktop app; only
 * tests and the explicit `npm run trial:opencode` harness inject it.
 *
 * Permissions: OpenCode allows file edits and shell commands without asking by default.
 * The workbench never edits the user's OpenCode files. Instead, for this one process it adds
 * a separate primary agent ("agent-cowork") whose rules are the user's effective rules made
 * stricter only: every "allow" becomes "ask" (read-only tools stay as configured), and leaving
 * the workspace, launching subagents or switching agents becomes "deny". The result is read
 * back from OpenCode itself (`opencode debug agent`) and checked rule by rule before any task
 * is sent; if anything would be looser than the user's own settings, nothing is sent.
 */

export const OPENCODE_APPROVAL_OPTIONS = { accept: '允许', decline: '拒绝', cancel: '拒绝并停止本轮' } as const;
export const OPENCODE_AGENT = 'agent-cowork';

export type PermissionAction = 'allow' | 'ask' | 'deny';
export interface PermissionRule { permission: string; pattern: string; action: PermissionAction }
export type PermissionOverlay = Record<string, PermissionAction | Record<string, PermissionAction>>;

/** Tools that only read inside the workspace keep the user's own setting. */
const READ_ONLY = ['read', 'glob', 'grep', 'list', 'lsp', 'todoread', 'todowrite', 'skill', 'question', 'doom_loop'];
/** Leaving the workspace, starting subagents (which use their own, unchecked rules) and switching agents. */
const ALWAYS_DENY = ['external_directory', 'task', 'plan_enter', 'plan_exit'];
/** Acting tools that always get an explicit rule, even when only "*" covers them. */
const ACTING = ['edit', 'bash', 'webfetch', 'websearch', 'codesearch'];
const strictness: Record<PermissionAction, number> = { allow: 0, ask: 1, deny: 2 };

const str = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max)}…` : value;
const isAction = (value: unknown): value is PermissionAction => value === 'allow' || value === 'ask' || value === 'deny';
const hasWildcard = (value: string) => /[*?]/.test(value);

/** OpenCode wildcard: `*` matches anything (including `/`), `?` one character, everything else literally. */
export function wildcardMatch(pattern: string, value: string): boolean {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[\\s\\S]*').replace(/\?/g, '[\\s\\S]');
  return new RegExp(`^${source}$`).test(value);
}

/** Last matching rule wins; with no match OpenCode asks. */
export function evaluatePermission(rules: readonly PermissionRule[], permission: string, pattern: string): PermissionAction {
  let result: PermissionAction = 'ask';
  for (const rule of rules) if (wildcardMatch(rule.permission, permission) && wildcardMatch(rule.pattern, pattern)) result = rule.action;
  return result;
}

/** The stricter-only version of an action for one permission key. */
export function tightenAction(permission: string, action: PermissionAction): PermissionAction {
  if (READ_ONLY.includes(permission)) return action;
  if (ALWAYS_DENY.includes(permission)) return 'deny';
  return action === 'allow' ? 'ask' : action;
}

/** Builds the agent's permission block from the user's effective rules (see the class comment). */
export function buildPermissionOverlay(baseline: readonly PermissionRule[]): PermissionOverlay {
  const named = [...new Set([...baseline.map(rule => rule.permission), ...READ_ONLY, ...ALWAYS_DENY, ...ACTING])].filter(key => key !== '*');
  // "*" first, then wildcard keys, then exact keys, so a more specific block is read last.
  const keys = ['*', ...named.filter(hasWildcard), ...named.filter(key => !hasWildcard(key))];
  const overlay: PermissionOverlay = {};
  for (const key of keys) {
    const block: Record<string, PermissionAction> = { '*': tightenAction(key, 'ask') };
    const relevant = baseline.filter(rule => key === '*' ? rule.permission === '*' : wildcardMatch(rule.permission, key));
    for (const rule of relevant) {
      delete block[rule.pattern]; // keep the order of the last occurrence
      block[rule.pattern] = tightenAction(key, rule.action);
    }
    const patterns = Object.keys(block);
    overlay[key] = patterns.length === 1 && patterns[0] === '*' ? block['*'] : block;
  }
  return overlay;
}

/** OpenCode's own scratch folders, which it always allows itself to read (tool output, temp files). */
export function isOpencodeScratch(pattern: string): boolean {
  return /[\\/]opencode[\\/](?:tool-output[\\/])?\*$/.test(pattern);
}

/** Problems where the final rules are looser than the user's own rules made stricter. Empty means safe. */
export function verifyPermissions(baseline: readonly PermissionRule[], final: readonly PermissionRule[]): string[] {
  const keys = new Set(['agent_cowork_unknown_tool', ...READ_ONLY, ...ALWAYS_DENY, ...ACTING, ...baseline.map(rule => rule.permission), ...final.map(rule => rule.permission)]);
  const problems: string[] = [];
  for (const key of keys) {
    const patterns = new Set(['*', 'agent-cowork-probe', ...[...baseline, ...final].filter(rule => wildcardMatch(rule.permission, key) || rule.permission === '*').map(rule => rule.pattern)]);
    for (const pattern of patterns) {
      const expected = tightenAction(key, evaluatePermission(baseline, key, pattern));
      const actual = evaluatePermission(final, key, pattern);
      if (key === 'external_directory' && actual === 'allow' && isOpencodeScratch(pattern)) continue;
      if (strictness[actual] < strictness[expected]) problems.push(`${key} ${pattern}: ${actual}（应为 ${expected}）`);
    }
  }
  return problems;
}

function parseRules(value: unknown): PermissionRule[] | null {
  const list = record(value)?.permission;
  if (!Array.isArray(list)) return null;
  const rules: PermissionRule[] = [];
  for (const item of list) {
    const rule = record(item);
    if (!rule || !str(rule.permission) || typeof rule.pattern !== 'string' || !isAction(rule.action)) return null;
    rules.push({ permission: rule.permission, pattern: rule.pattern, action: rule.action });
  }
  return rules;
}

export interface OpencodeRuntimeOptions {
  /** Command looked up on PATH (native executable only), or a full path to opencode(.exe). Default `opencode`. */
  command?: string;
  /** Trusted override of the launch, used by tests: `args` are put before the subcommand (`acp`, `debug …`). */
  launch?: { executable: string; args: readonly string[] };
  /** Timeout for individual protocol requests and the permission check (not for the whole prompt). Default 30 s. */
  requestTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

type Launch = { executable: string; args: readonly string[] };

class OpencodeSession {
  private transport?: StdioJsonRpcTransport;
  private exited: Promise<void> = Promise.resolve();
  private sessionId: string | null = null;
  private cliVersion: string | null = null;
  private baseAgent: string | null = null;
  private stopRequested = false;
  private prompting = false;
  private finished = false;
  private acceptedSent = false;
  private cancelSent?: Promise<void>;
  private segment = '';
  private lastMessage = '';
  private toolTitles = new Map<string, string>();
  private pendingPermissions = new Set<RpcId>();
  private respondedPermissions = new Set<RpcId>();

  constructor(private run: Run, private callbacks: RuntimeCallbacks, private options: OpencodeRuntimeOptions) {}

  private evidence(extra: Record<string, unknown>): string {
    return JSON.stringify({
      provider: 'opencode', transport: 'opencode acp (ACP v1, stdio)', cliVersion: this.cliVersion,
      sessionId: this.sessionId, agent: OPENCODE_AGENT, baseAgent: this.baseAgent, permissions: 'tightened-only', ...extra,
    });
  }

  private notSubmitted(reason: string): RuntimeResult {
    return { status: 'failed', summary: reason, evidence: this.evidence({ promptSent: false, reason }) };
  }

  private markAccepted(): void {
    if (this.acceptedSent || !this.prompting || !this.sessionId) return;
    this.acceptedSent = true;
    this.callbacks.accepted(this.sessionId);
  }

  async execute(): Promise<RuntimeResult> {
    const launch = await this.resolveLaunch();
    if ('failure' in launch) return this.notSubmitted(launch.failure);
    const baseEnv = this.options.env ?? process.env;
    if (baseEnv.OPENCODE_CONFIG_CONTENT) {
      return this.notSubmitted('本机已设置 OPENCODE_CONFIG_CONTENT 环境变量。工作台需要用它加入收紧权限的专用代理，为避免覆盖你的设置，未发送任务；请先移除这个变量。');
    }
    let workspace: string;
    try { workspace = await realpath(this.run.workspacePath); } catch { return this.notSubmitted('任务工作区不存在，未发送任务。'); }

    // Phase 0: build and verify the stricter agent with OpenCode itself, before anything starts.
    const checked = await this.preparePermissions(launch, workspace, baseEnv);
    if ('failure' in checked) return this.notSubmitted(checked.failure);
    const env = { ...baseEnv, OPENCODE_CONFIG_CONTENT: checked.config };

    try {
      this.transport = new StdioJsonRpcTransport({
        executable: launch.executable, args: [...launch.args, 'acp'], cwd: workspace,
        timeoutMs: this.options.requestTimeoutMs ?? 30_000, env,
      });
    } catch (error) {
      return this.notSubmitted(error instanceof Error ? error.message : '无法启动 OpenCode。');
    }
    const transport = this.transport;
    this.exited = new Promise<void>(resolve => transport.once('exit', () => resolve()));
    transport.on('notification', (message: RpcNotification) => this.onNotification(message));
    transport.on('request', (message: RpcRequest) => { void this.onRequest(message); });

    // Phase 1: nothing has reached the model yet, so any failure here is a plain "not sent".
    try {
      const init = record(await transport.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'agent-cowork-platform', title: 'Agent Cowork', version: '0.2.1' },
      }));
      if (!init || init.protocolVersion !== 1) return this.notSubmitted('OpenCode 返回了不支持的 ACP 协议版本，未发送任务。');
      const info = record(init.agentInfo);
      this.cliVersion = str(info?.version) ? info.version : null;
      const warning = versionWarning('opencode', this.cliVersion);
      if (warning) this.callbacks.progress(warning);

      const created = record(await transport.request('session/new', { cwd: workspace, mcpServers: [] }));
      if (!created || !str(created.sessionId)) return this.notSubmitted('OpenCode session/new 返回了无法识别的结果，未发送任务。');
      this.sessionId = created.sessionId;
      const mode = await transport.request('session/set_config_option', { sessionId: this.sessionId, configId: 'mode', value: OPENCODE_AGENT });
      if (this.currentValue(mode, 'mode') !== OPENCODE_AGENT) return this.notSubmitted('OpenCode 未能切换到工作台的专用代理，未发送任务。');
      const model = this.run.model ?? this.run.context.profile.model;
      if (model) {
        try {
          const selected = await transport.request('session/set_config_option', { sessionId: this.sessionId, configId: 'model', value: model });
          if (this.currentValue(selected, 'model') !== model) return this.notSubmitted(`OpenCode 未能选用模型 ${model}，未发送任务。`);
        } catch (error) {
          if (error instanceof JsonRpcFailure && error.delivery === 'rejected') return this.notSubmitted(`OpenCode 找不到模型 ${model}，未发送任务。请用 opencode models 查看可用模型。`);
          throw error;
        }
      }
    } catch (error) {
      const detail = error instanceof JsonRpcFailure && error.code === 'TIMEOUT' ? 'OpenCode 初始化或建立会话超时' : 'OpenCode 初始化或建立会话失败';
      const login = error instanceof JsonRpcFailure && /auth/i.test(error.providerMessage ?? '') ? '请先运行 opencode auth login 登录。' : '请确认 OpenCode 已安装并登录。';
      return this.notSubmitted(`${detail}，未发送任务。${login}`);
    }
    if (this.stopRequested) {
      return { status: 'stopped', summary: '在发送任务前收到停止请求。', evidence: this.evidence({ promptSent: false, reason: 'stop requested before session/prompt' }) };
    }

    // Phase 2: session/prompt. The response only arrives when the prompt ends; an unknown outcome is never retried.
    this.prompting = true;
    let response: Record<string, unknown> | null;
    try {
      const pending = transport.request('session/prompt', {
        sessionId: this.sessionId, prompt: [{ type: 'text', text: buildImplementPrompt(this.run) }],
      }, 24 * 60 * 60 * 1000);
      if (this.stopRequested) void this.interrupt().catch(() => undefined);
      response = record(await pending);
    } catch (error) {
      this.finished = true;
      if (error instanceof JsonRpcFailure && error.delivery === 'rejected') {
        return { status: 'failed', summary: 'OpenCode 拒绝了本次请求。', evidence: this.evidence({ promptSent: true, rejected: true, code: error.code }) };
      }
      if (error instanceof JsonRpcFailure && typeof error.code === 'number') {
        // OpenCode answered the prompt with an error (for example sign-in or provider trouble): the prompt is over.
        this.markAccepted();
        const message = error.providerMessage ? clip(error.providerMessage, 300) : `错误码 ${error.code}`;
        return { status: 'failed', summary: `OpenCode 执行失败：${message}`, evidence: this.evidence({ promptSent: true, code: error.code, error: message }) };
      }
      throw error; // Delivery unknown: the scheduler records the run as unverified.
    }
    this.markAccepted();
    this.finished = true;
    this.flushMessage();
    return this.result(response);
  }

  private currentValue(response: unknown, id: string): unknown {
    const options = record(response)?.configOptions;
    if (!Array.isArray(options)) return undefined;
    return record(options.map(record).find(option => option?.id === id))?.currentValue;
  }

  private async resolveLaunch(): Promise<Launch | { failure: string }> {
    if (this.options.launch) return this.options.launch;
    const executable = await resolveExecutable(this.options.command ?? 'opencode');
    if (!executable) return { failure: '未找到 opencode 可执行文件，未发送任务。请先按官方说明安装 OpenCode 并登录。' };
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
      return { failure: '只找到 OpenCode 的 .cmd/.bat 启动脚本；为避免经 Shell 执行，请改用原生 opencode.exe 的完整路径。未发送任务。' };
    }
    return { executable, args: [] };
  }

  private runDebug(launch: Launch, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<unknown> {
    return new Promise((resolve, reject) => {
      execFile(launch.executable, [...launch.args, ...args], {
        cwd, env, timeout: this.options.requestTimeoutMs ?? 30_000, maxBuffer: 8 * 1024 * 1024,
        windowsHide: true, encoding: 'utf8', shell: false,
      }, (error, stdout) => {
        if (error) { reject(new Error('debug command failed')); return; }
        try { resolve(JSON.parse(stdout.slice(stdout.indexOf('{')))); } catch { reject(new Error('debug output is not JSON')); }
      });
    });
  }

  /** Returns the inline config for the stricter agent, or why the run must not start. */
  private async preparePermissions(launch: Launch, workspace: string, env: NodeJS.ProcessEnv): Promise<{ config: string } | { failure: string }> {
    const unreadable = '无法读取 OpenCode 的权限设置（opencode debug config / debug agent），未发送任务。请先在终端运行 opencode 确认它能正常启动。';
    try {
      const config = record(await this.runDebug(launch, ['debug', 'config'], workspace, env));
      if (!config) return { failure: unreadable };
      if (record(config.agent)?.[OPENCODE_AGENT] !== undefined) {
        return { failure: `你的 OpenCode 配置里已有名为 ${OPENCODE_AGENT} 的代理，工作台不能确认它的权限，未发送任务。` };
      }
      this.baseAgent = str(config.default_agent) ? config.default_agent : 'build';
      const baseline = parseRules(await this.runDebug(launch, ['debug', 'agent', this.baseAgent], workspace, env));
      if (!baseline) return { failure: unreadable };
      const inline = JSON.stringify({ agent: { [OPENCODE_AGENT]: {
        mode: 'primary', description: 'Agent Cowork 工作台任务（权限只比你的设置更严格）', permission: buildPermissionOverlay(baseline),
      } } });
      const final = parseRules(await this.runDebug(launch, ['debug', 'agent', OPENCODE_AGENT], workspace, { ...env, OPENCODE_CONFIG_CONTENT: inline }));
      if (!final) return { failure: unreadable };
      const problems = verifyPermissions(baseline, final);
      if (problems.length) {
        return { failure: `OpenCode 实际生效的权限没有按预期收紧（${clip(problems.slice(0, 3).join('；'), 400)}），为安全起见未发送任务。` };
      }
      return { config: inline };
    } catch {
      return { failure: unreadable };
    }
  }

  private flushMessage(): void {
    const text = this.segment.trim();
    this.segment = '';
    if (!text) return;
    this.lastMessage = text;
    this.callbacks.progress(`OpenCode：${clip(text, 4000)}`);
  }

  private onNotification(message: RpcNotification): void {
    if (message.method !== 'session/update') return;
    const params = record(message.params);
    if (!params || !this.sessionId || params.sessionId !== this.sessionId) return;
    const update = record(params.update);
    if (!update) return;
    this.markAccepted();
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const content = record(update.content);
        if (content?.type === 'text' && typeof content.text === 'string') this.segment += content.text;
        return;
      }
      case 'tool_call': {
        this.flushMessage();
        if (str(update.toolCallId) && str(update.title)) this.toolTitles.set(update.toolCallId, update.title);
        return;
      }
      case 'tool_call_update': {
        if (!str(update.toolCallId)) return;
        if (str(update.title)) this.toolTitles.set(update.toolCallId, update.title);
        const title = this.toolTitles.get(update.toolCallId) ?? '工具调用';
        if (update.status === 'completed') this.callbacks.progress(`OpenCode 完成了：${clip(title, 500)}`);
        else if (update.status === 'failed') this.callbacks.progress(`OpenCode 的操作未成功：${clip(title, 500)}`);
        return;
      }
      default:
    }
  }

  private async onRequest(message: RpcRequest): Promise<void> {
    const transport = this.transport!;
    const params = record(message.params);
    if (message.method !== 'session/request_permission') {
      // File system, terminal and form requests were not offered in initialize: refuse clearly.
      this.callbacks.progress(`OpenCode 发来本工作台尚不支持的请求（${clip(message.method, 80)}），已拒绝。`);
      await transport.respond(message.id, { error: { code: -32601, message: 'Not supported by Agent Cowork; request declined.' } }).catch(() => undefined);
      return;
    }
    const cancelled = { result: { outcome: { outcome: 'cancelled' } } };
    if (!params || params.sessionId !== this.sessionId || this.finished || this.stopRequested) {
      await transport.respond(message.id, cancelled).catch(() => undefined);
      return;
    }
    this.markAccepted();
    const options = Array.isArray(params.options) ? params.options.map(record).filter(option => option && str(option.optionId)) as Record<string, unknown>[] : [];
    const allowOnce = options.find(option => option.kind === 'allow_once');
    const rejectOnce = options.find(option => option.kind === 'reject_once');
    const toolCall = record(params.toolCall);
    const toolCallId = str(toolCall?.toolCallId) ? toolCall.toolCallId : 'unknown';
    const kind = str(toolCall?.kind) ? toolCall.kind.replace(/[^a-z_]/gi, '').slice(0, 30) || 'other' : 'other';
    const lines = [`OpenCode 请求：${clip(str(toolCall?.title) ? toolCall.title : this.toolTitles.get(toolCallId) ?? '执行一个操作', 500)}`];
    const raw = record(toolCall?.rawInput);
    if (str(raw?.command)) lines.push(`命令：${clip(raw.command, 2000)}`);
    const paths = new Set<string>();
    if (Array.isArray(toolCall?.locations)) for (const location of toolCall.locations) { const path = record(location)?.path; if (str(path)) paths.add(path); }
    if (Array.isArray(toolCall?.content)) for (const item of toolCall.content) { const entry = record(item); if (entry?.type === 'diff' && str(entry.path)) paths.add(entry.path); }
    if (paths.size) lines.push(`文件：${clip([...paths].join('、'), 1500)}`);
    const choices = allowOnce
      ? Object.values(OPENCODE_APPROVAL_OPTIONS)
      : [OPENCODE_APPROVAL_OPTIONS.decline, OPENCODE_APPROVAL_OPTIONS.cancel];
    this.pendingPermissions.add(message.id);
    let answer: string;
    try {
      answer = await this.callbacks.approval({
        nativeId: `permission:${toolCallId}:${String(message.id)}`, kind: `opencode.${kind}`, prompt: lines.join('\n'), options: choices,
      });
    } catch {
      this.pendingPermissions.delete(message.id);
      if (!this.respondedPermissions.has(message.id)) transport.invalidateRequest(message.id);
      return; // The run ended or the service is closing; the request is no longer answerable.
    }
    if (answer === OPENCODE_APPROVAL_OPTIONS.cancel) {
      // Cancel the prompt first; the stop then answers this request (and any other open one) with "cancelled".
      await this.interrupt().catch(() => undefined);
    }
    this.pendingPermissions.delete(message.id);
    if (this.respondedPermissions.has(message.id)) return; // Already answered "cancelled" by a stop.
    this.respondedPermissions.add(message.id);
    // "Always allow" is never chosen: each approval covers this one request only.
    const outcome = answer === OPENCODE_APPROVAL_OPTIONS.accept && allowOnce
      ? { outcome: 'selected', optionId: allowOnce.optionId }
      : rejectOnce ? { outcome: 'selected', optionId: rejectOnce.optionId } : { outcome: 'cancelled' };
    await transport.respond(message.id, { result: { outcome } }).catch(() => undefined);
  }

  private result(response: Record<string, unknown> | null): RuntimeResult {
    const stopReason = str(response?.stopReason) ? response.stopReason : 'unknown';
    const rawUsage = record(response?.usage);
    const usage: Usage | undefined = rawUsage && typeof rawUsage.inputTokens === 'number' && typeof rawUsage.outputTokens === 'number'
      ? { inputTokens: rawUsage.inputTokens, outputTokens: rawUsage.outputTokens, source: 'opencode session/prompt usage', complete: false }
      : undefined;
    const evidence = this.evidence({ promptSent: true, stopReason, stopRequested: this.stopRequested, completedAt: new Date().toISOString() });
    const summary = this.lastMessage ? clip(this.lastMessage, 8000) : undefined;
    if (stopReason === 'end_turn') return { status: 'succeeded', evidence, summary: summary ?? 'OpenCode 已完成本轮。', usage };
    if (stopReason === 'cancelled') {
      return this.stopRequested
        ? { status: 'stopped', evidence, summary: summary ?? 'OpenCode 本轮已按停止请求结束。', usage }
        : { status: 'failed', evidence, summary: 'OpenCode 自行取消了本轮（例如操作被拒绝），任务未完成。', usage };
    }
    if (['max_tokens', 'max_turn_requests', 'refusal'].includes(stopReason)) {
      return { status: 'failed', evidence, summary: `OpenCode 未完成本轮（${stopReason}）。`, usage };
    }
    return { status: 'unverified', evidence, summary: 'OpenCode 报告了无法确认的结束状态，请人工核对。', usage };
  }

  /** Ask OpenCode to cancel the running prompt. Resolving only means the request was written. */
  interrupt(): Promise<void> {
    this.stopRequested = true;
    if (!this.transport || !this.sessionId || !this.prompting || this.finished) return Promise.resolve();
    if (!this.cancelSent) {
      const transport = this.transport;
      // ACP: after session/cancel the client answers every open permission request with "cancelled".
      // The answers are written only once the cancel itself is written, so OpenCode always sees the cancel first.
      const open = [...this.pendingPermissions];
      for (const id of open) this.respondedPermissions.add(id);
      const answerOpen = () => {
        for (const id of open) void transport.respond(id, { result: { outcome: { outcome: 'cancelled' } } }).catch(() => undefined);
      };
      this.cancelSent = transport.notify('session/cancel', { sessionId: this.sessionId })
        .then(answerOpen, (error: unknown) => { answerOpen(); throw error; });
    }
    return this.cancelSent;
  }

  /** Stops OpenCode and waits briefly for it to exit, so the workspace is no longer in use. */
  async close(waitMs = 5_000): Promise<void> {
    if (!this.transport) return;
    this.transport.close();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.exited, new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); })]);
    if (timer) clearTimeout(timer);
  }
}

export class OpencodeRuntime implements RuntimeAdapter {
  private sessions = new Map<string, OpencodeSession>();

  constructor(private options: OpencodeRuntimeOptions = {}) {}

  /** Implementation only. Read-only review through OpenCode is not built or verified yet. */
  supports(role: RunRole): boolean { return role === 'implement'; }

  async submit(run: Run, callbacks: RuntimeCallbacks): Promise<RuntimeResult> {
    if (run.provider !== 'opencode' || run.role !== 'implement') throw new Error('OpencodeRuntime only runs OpenCode implementation executions.');
    const session = new OpencodeSession(run, callbacks, this.options);
    this.sessions.set(run.id, session);
    try { return await session.execute(); }
    finally { this.sessions.delete(run.id); await session.close(); }
  }

  async cancel(run: Run): Promise<void> {
    await this.sessions.get(run.id)?.interrupt();
  }
}
