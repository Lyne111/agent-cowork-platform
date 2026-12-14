import { execFile } from 'node:child_process';
import { access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, extname, isAbsolute, join } from 'node:path';

export type ProviderId = 'codex' | 'antigravity' | 'deepseek-harness' | 'opencode';
export type CapabilityState = 'supported' | 'unsupported' | 'unverified';
export const capabilityNames = [
  'installation', 'protocol', 'authentication', 'createSession', 'submit',
  'approval', 'result', 'cancel', 'inspectRun', 'directoryScope',
  'readOnlyReview', 'childStop', 'askUser', 'modelSelection', 'usage',
] as const;
export type CapabilityName = typeof capabilityNames[number];
export interface Capability { state: CapabilityState; detail: string }
export interface ProviderProbe {
  id: ProviderId;
  name: string;
  command: string;
  installed: boolean;
  version: string | null;
  platform: string;
  checkedAt: string;
  /** Installation or a handshake alone never authorizes a real task. */
  dispatchReady: false;
  /** Versions with compatibility records in docs/compatibility.md. */
  testedVersions: readonly string[];
  /** null when the version is unknown; false when the tool reports a version that was never tested. */
  versionTested: boolean | null;
  capabilities: Record<CapabilityName, Capability>;
  issues: string[];
}
export const providers: ReadonlyArray<{ id: ProviderId; name: string; command: string }> = [
  { id: 'codex', name: 'Codex', command: 'codex' },
  { id: 'antigravity', name: 'Antigravity', command: 'agy' },
  { id: 'deepseek-harness', name: 'DeepSeek Harness', command: 'dsh' },
  { id: 'opencode', name: 'OpenCode', command: 'opencode' },
];

/** Tool versions with compatibility records in docs/compatibility.md. Tools can update
 * themselves, so a different version must be re-verified before earlier results apply. */
export const testedVersions: Readonly<Record<ProviderId, readonly string[]>> = {
  codex: ['0.167.0-alpha.4', '0.170.0'],
  antigravity: ['1.5.18'],
  'deepseek-harness': [],
  opencode: ['1.19.6'],
};

/** Plain-language warning when a reported version has no compatibility record, else null. */
export function versionWarning(id: ProviderId, version: string | null): string | null {
  if (!version) return null;
  const tested = testedVersions[id];
  if (tested.includes(version)) return null;
  const name = providers.find(provider => provider.id === id)?.name ?? id;
  return tested.length
    ? `${name} 当前版本 ${version} 与已记录兼容性验证的版本（${tested.join('、')}）不同；工具可能已自动更新，之前的验证结果不能直接沿用。`
    : `${name} 版本 ${version} 尚无兼容性验证记录。`;
}

const isWindowsScript = (filePath: string) => process.platform === 'win32' && /\.(cmd|bat)$/i.test(filePath);

async function resolveExecutableDetailed(command: string): Promise<{ executable: string | null; shadowedScripts: string[] }> {
  if (!command || command.includes('\0')) return { executable: null, shadowedScripts: [] };
  const explicit = isAbsolute(command) || command.includes('/') || command.includes('\\');
  const directories = explicit ? [''] : (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const suffixes = process.platform === 'win32' && !extname(command)
    ? ['', ...(process.env.PATHEXT ?? '.EXE;.COM;.BAT;.CMD').split(';')]
    : [''];
  let firstScript: string | null = null;
  const shadowedScripts: string[] = [];
  for (const directory of directories) {
    for (const suffix of suffixes) {
      const candidate = directory ? join(directory, command + suffix) : command + suffix;
      try {
        await access(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
        if (!(await stat(candidate)).isFile()) continue;
        const resolved = await realpath(candidate);
        if (isWindowsScript(resolved)) {
          if (!firstScript) firstScript = resolved;
          if (!shadowedScripts.includes(resolved)) shadowedScripts.push(resolved);
          continue;
        }
        return { executable: resolved, shadowedScripts };
      } catch { /* Try the next PATH entry. */ }
    }
  }
  return { executable: firstScript, shadowedScripts: [] };
}

/** Resolve a program without invoking a shell or interpreting its contents. */
export async function resolveExecutable(command: string): Promise<string | null> {
  return (await resolveExecutableDetailed(command)).executable;
}

export async function probeProvider(
  id: ProviderId,
  options: { command?: string; cwd?: string; timeoutMs?: number } = {},
): Promise<ProviderProbe> {
  const definition = providers.find(provider => provider.id === id);
  if (!definition) throw new Error('Unknown provider');
  const capabilities = Object.fromEntries(capabilityNames.map(name => [name, {
    state: 'unverified', detail: '尚未针对当前工具版本完成真实验证。',
  }])) as Record<CapabilityName, Capability>;
  const command = options.command ?? definition.command;
  const result: ProviderProbe = {
    ...definition, command, installed: false, version: null,
    platform: process.platform, checkedAt: new Date().toISOString(),
    dispatchReady: false, testedVersions: testedVersions[id], versionTested: null, capabilities, issues: [],
  };
  const { executable, shadowedScripts } = await resolveExecutableDetailed(command);
  if (!executable) {
    capabilities.installation = { state: 'unsupported', detail: '当前 PATH 中未找到工具；这表示本机缺少安装，不代表厂商不支持该功能。' };
    result.issues.push(`未找到 ${definition.command}，请按该工具官方说明安装并完成登录。`);
    return result;
  }
  result.installed = true;
  // Do not turn untrusted text into cmd.exe arguments. npm .cmd shims require
  // an explicitly selected native executable or a future audited launcher.
  if (isWindowsScript(executable)) {
    capabilities.installation = { state: 'supported', detail: '发现 Windows 命令脚本。' };
    result.issues.push('当前探测器不经 Shell 运行 .cmd/.bat；请使用官方原生 .exe。脚本启动方式待单独验证。');
    return result;
  }
  const version = await new Promise<{ version: string | null; reason?: string }>(resolve => {
    execFile(executable, ['--version'], {
      cwd: options.cwd, timeout: options.timeoutMs ?? 5_000,
      maxBuffer: 64 * 1024, windowsHide: true, encoding: 'utf8', shell: false,
    }, (error, stdout) => {
      if (error) {
        resolve({ version: null, reason: error.killed ? '版本探测超时。' : '版本命令失败；未输出可能包含敏感信息的原始日志。' });
        return;
      }
      // Preserve a reported semver only; arbitrary stdout/stderr can contain secrets.
      const match = stdout.match(/(?:^|[\s=:])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/);
      resolve({ version: match?.[1] ?? null, ...(match ? {} : { reason: '工具返回成功，但未识别到版本号。' }) });
    });
  });
  result.version = version.version;
  const mismatch = versionWarning(id, version.version);
  result.versionTested = version.version ? mismatch === null : null;
  if (mismatch) result.issues.unshift(mismatch);
  capabilities.installation = { state: 'supported', detail: version.version ? `发现工具，报告版本 ${version.version}。` : '发现可执行文件，版本未确认。' };
  if (shadowedScripts.length > 0) {
    result.issues.push(`已跳过 PATH 中靠前的脚本封装（${shadowedScripts[0]}），改用原生可执行文件。`);
  }
  if (version.reason) result.issues.push(version.reason);
  result.issues.push('尚未验证真实任务、目录限制、停止及恢复；原生派单保持禁用。');
  return result;
}

export async function probeProviders(options: { cwd?: string } = {}): Promise<ProviderProbe[]> {
  return Promise.all(providers.map(provider => probeProvider(provider.id, options)));
}

export class AdapterUnavailableError extends Error {
  readonly code = 'PROVIDER_UNVERIFIED';
  constructor(public readonly provider: ProviderId, public readonly missing: string[]) {
    super(`${provider} 暂不能派单：${missing.join('、')}`);
    this.name = 'AdapterUnavailableError';
  }
}

/** Release gate. No UI checkbox or environment variable can fabricate evidence. */
export function assertDispatchReady(probe: ProviderProbe, role: 'implement' | 'review'): never {
  const required: CapabilityName[] = ['authentication', 'createSession', 'submit', 'approval', 'result', 'cancel', 'directoryScope', 'childStop'];
  if (role === 'review') required.push('readOnlyReview');
  if (probe.id === 'deepseek-harness') required.push('askUser');
  const missing = required.filter(name => probe.capabilities[name].state !== 'supported');
  // This build has transports/probes, but no production execution adapter yet.
  throw new AdapterUnavailableError(probe.id, missing.length ? missing : ['真实执行适配器尚未发布']);
}
