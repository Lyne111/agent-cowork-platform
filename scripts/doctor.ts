import {
  probeProviders,
  resolveExecutable,
  StdioJsonRpcTransport,
  JsonRpcFailure,
  initializeCodex,
  probeAntigravityHandshake,
} from '../packages/adapters/src/index.js';

const results = await probeProviders({ cwd: process.cwd() });

let codexHandshake: { state: 'supported' | 'unverified' | 'unsupported'; reason: string; detail: string } | undefined;
if (process.argv.includes('--codex-handshake')) {
  const executable = await resolveExecutable('codex');
  let transport: StdioJsonRpcTransport | undefined;
  try {
    if (!executable) {
      codexHandshake = {
        state: 'unsupported',
        reason: 'not_installed',
        detail: '未找到 codex 可执行文件；请先按官方说明安装 Codex CLI。',
      };
    } else if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
      codexHandshake = {
        state: 'unverified',
        reason: 'script_unsupported',
        detail: '当前安全探测器不经 Shell 运行 .cmd/.bat，无法执行 Codex 协议握手；请使用官方原生 .exe。',
      };
    } else {
      transport = new StdioJsonRpcTransport({
        executable,
        args: ['app-server', '--stdio'],
        cwd: process.cwd(),
        timeoutMs: 15_000,
      });
      const result = await initializeCodex(transport);
      codexHandshake = {
        state: 'supported',
        reason: 'ok',
        detail: `初始化成功，工具报告 ${result.platformFamily}/${result.platformOs}；未创建线程或任务。`,
      };
    }
  } catch (error) {
    if (error instanceof JsonRpcFailure && error.code === 'TIMEOUT') {
      codexHandshake = {
        state: 'unverified',
        reason: 'timeout',
        detail: 'Codex 协议初始化超时；请检查本机配置及网络/登录状态后重试。未输出原始日志。',
      };
    } else if (error instanceof JsonRpcFailure && error.code === 'SPAWN_FAILED') {
      codexHandshake = {
        state: 'unverified',
        reason: 'spawn_failed',
        detail: '无法启动 Codex CLI 进程；请检查可执行文件权限与安装完整性。',
      };
    } else {
      codexHandshake = {
        state: 'unverified',
        reason: 'protocol_error',
        detail: '初始化未完成；请在原生 CLI 中检查本机配置及数据目录权限，随后重试。未输出原始日志。',
      };
    }
  } finally {
    transport?.close();
  }
  const codexProbe = results.find(item => item.id === 'codex');
  if (codexProbe) {
    codexProbe.capabilities.protocol = { state: codexHandshake.state, detail: codexHandshake.detail };
  }
}

let agyHandshake: { state: 'supported' | 'unverified' | 'unsupported'; reason: string; detail: string } | undefined;
if (process.argv.includes('--agy-handshake')) {
  const probed = await probeAntigravityHandshake({ cwd: process.cwd(), timeoutMs: 15_000 });
  agyHandshake = { state: probed.state, reason: probed.reason, detail: probed.detail };
  const agyProbe = results.find(item => item.id === 'antigravity');
  if (agyProbe) {
    agyProbe.capabilities.protocol = { state: probed.state, detail: probed.detail };
  }
}

if (process.argv.includes('--json')) {
  console.log(
    JSON.stringify(
      {
        checkedAt: new Date().toISOString(),
        providers: results,
        ...(codexHandshake ? { codexHandshake } : {}),
        ...(agyHandshake ? { agyHandshake } : {}),
      },
      null,
      2,
    ),
  );
} else {
  console.log('Agent Cowork · 本机接入检查');
  console.log(`系统：${process.platform} / Node ${process.version}`);
  for (const probe of results) {
    console.log(`\n${probe.name}: ${probe.installed ? '已找到' : '未安装'} / 版本 ${probe.version ?? '未知'}`);
    for (const issue of probe.issues) console.log(`  - ${issue}`);
    console.log('  真实派单：未启用（需完成兼容性验收）');
  }
  if (codexHandshake) console.log(`\nCodex 协议：${codexHandshake.detail}`);
  if (agyHandshake) console.log(`\nAntigravity 协议：${agyHandshake.detail}`);
  console.log('\n默认只检查安装和版本；--codex-handshake / --agy-handshake 额外执行只读初始化协议。均不会调用模型或创建线程/任务。');
  console.log('完整验收步骤见 docs/compatibility.md。');
}
// 缺失工具属于可操作诊断信息，不代表应用构建损坏。
if (process.argv.includes('--require-ready') && results.some(result => !result.dispatchReady)) process.exitCode = 2;
