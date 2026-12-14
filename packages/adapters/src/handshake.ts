import { resolveExecutable } from './capabilities.js';
import { JsonRpcFailure, StdioJsonRpcTransport } from './transport.js';

const CLIENT_INFO = { name: 'agent-cowork-platform', title: 'Agent Cowork', version: '0.2.1' } as const;

export interface CodexHandshake {
  platformFamily: string;
  platformOs: string;
  /** This is protocol initialization only, never an authentication/readiness claim. */
  protocolInitialized: true;
}

export interface AntigravityHandshake {
  protocolVersion: number;
  agentName: string | null;
  agentVersion: string | null;
  /** This is protocol initialization only, never an authentication/readiness claim. */
  protocolInitialized: true;
}

export interface HandshakeProbeResult<T = unknown> {
  state: 'supported' | 'unverified' | 'unsupported';
  reason: 'ok' | 'not_installed' | 'script_unsupported' | 'timeout' | 'spawn_failed' | 'protocol_error';
  detail: string;
  handshake?: T;
}

/** Shape checked against generated codex-cli 0.167.0-alpha.4 schema.
 * Does not create a thread, start a turn, or override permission policy.
 */
export async function initializeCodex(transport: StdioJsonRpcTransport): Promise<CodexHandshake> {
  return (await initializeCodexDetailed(transport)).handshake;
}

/** Same initialize exchange, also returning the CLI version that `userAgent` reports
 * (for example `agent-cowork-platform/0.170.0 (Windows ...)`), or null when absent. */
export async function initializeCodexDetailed(transport: StdioJsonRpcTransport): Promise<{ handshake: CodexHandshake; cliVersion: string | null }> {
  const response = await transport.request<Record<string, unknown>>('initialize', {
    clientInfo: CLIENT_INFO,
    capabilities: { experimentalApi: false, requestAttestation: false },
  });
  if (!response || typeof response.platformFamily !== 'string' || typeof response.platformOs !== 'string') {
    throw new Error('Unexpected Codex initialize response; current protocol version is unverified.');
  }
  await transport.notify('initialized');
  const match = typeof response.userAgent === 'string'
    ? response.userAgent.match(/^[^/\s]+\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s|$)/) : null;
  return {
    handshake: { protocolInitialized: true, platformFamily: response.platformFamily, platformOs: response.platformOs },
    cliVersion: match?.[1] ?? null,
  };
}

/** Read-only ACP initialize probe checked against Antigravity CLI 1.5.18 (`agy acp --stdio`).
 * Does not create a session, run a prompt, invoke models, or override permissions.
 */
export async function initializeAntigravity(transport: StdioJsonRpcTransport): Promise<AntigravityHandshake> {
  const response = await transport.request<Record<string, unknown>>('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: CLIENT_INFO,
  });
  if (!response || typeof response.protocolVersion !== 'number') {
    throw new Error('Unexpected Antigravity ACP initialize response; current protocol version is unverified.');
  }
  const agentInfo = response.agentInfo && typeof response.agentInfo === 'object' ? response.agentInfo as Record<string, unknown> : null;
  return {
    protocolInitialized: true,
    protocolVersion: response.protocolVersion,
    agentName: typeof agentInfo?.name === 'string' ? agentInfo.name : null,
    agentVersion: typeof agentInfo?.version === 'string' ? agentInfo.version : null,
  };
}

/** Safely probes `agy acp --stdio` initialization without leaking raw logs or marking dispatchReady. */
export async function probeAntigravityHandshake(
  options: { command?: string; cwd?: string; timeoutMs?: number } = {},
): Promise<HandshakeProbeResult<AntigravityHandshake>> {
  const executable = await resolveExecutable(options.command ?? 'agy');
  if (!executable) {
    return {
      state: 'unsupported',
      reason: 'not_installed',
      detail: '未找到 agy 可执行文件；请先按官方说明安装 Antigravity CLI。',
    };
  }
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
    return {
      state: 'unverified',
      reason: 'script_unsupported',
      detail: '当前安全探测器不经 Shell 运行 .cmd/.bat，无法执行 Antigravity 协议握手；请使用官方原生 .exe。',
    };
  }
  let transport: StdioJsonRpcTransport | undefined;
  try {
    transport = new StdioJsonRpcTransport({
      executable,
      args: ['acp', '--stdio'],
      cwd: options.cwd ?? process.cwd(),
      timeoutMs: options.timeoutMs ?? 15_000,
    });
    const handshake = await initializeAntigravity(transport);
    const agentLabel = [handshake.agentName, handshake.agentVersion].filter(Boolean).join(' ') || 'ACP';
    return {
      state: 'supported',
      reason: 'ok',
      detail: `初始化成功，工具报告 ${agentLabel}（协议 v${handshake.protocolVersion}）；未创建会话或调用模型。`,
      handshake,
    };
  } catch (error) {
    if (error instanceof JsonRpcFailure && error.code === 'TIMEOUT') {
      return { state: 'unverified', reason: 'timeout', detail: 'Antigravity 协议初始化超时；请检查本机配置与网络/登录状态后重试。未输出原始日志。' };
    }
    if (error instanceof JsonRpcFailure && error.code === 'SPAWN_FAILED') {
      return { state: 'unverified', reason: 'spawn_failed', detail: '无法启动 Antigravity CLI 进程；请检查可执行文件权限与安装完整性。' };
    }
    return { state: 'unverified', reason: 'protocol_error', detail: 'Antigravity 协议初始化未完成；请在原生 CLI 中检查本机配置与权限后重试。未输出原始日志。' };
  } finally {
    transport?.close();
  }
}
