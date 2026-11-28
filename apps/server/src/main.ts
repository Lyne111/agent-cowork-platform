import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { buildServer } from './index.js';

const port = Number(process.env.AGENT_COWORK_PORT || '3210');
const dataDir = resolve(process.env.AGENT_COWORK_DATA_DIR || '.local-data');
const { app, issuePairingCode } = await buildServer({ dataDir, port });
try {
  await app.listen({ host: '127.0.0.1', port });
} catch (error) {
  const code = (error as { code?: string }).code;
  if (code === 'EADDRINUSE') {
    console.error(`端口 ${port} 已被占用，请关闭占用该端口的程序或设置 AGENT_COWORK_PORT 环境变量后重试。`);
  } else {
    console.error(error instanceof Error ? error.message : '服务启动失败。');
  }
  await app.close().catch(() => undefined);
  process.exit(1);
}
console.log(`Agent Cowork is listening on http://127.0.0.1:${port}`);
console.log(`Application data: ${dataDir}`);
if (process.argv.includes('--pairing-ipc') && process.send) {
  // Only the launching parent owns this channel. Keep pairing material out of output and environment.
  const sendCode = () => { if (process.connected) process.send?.({ type: 'pairing-code', code: issuePairingCode() }); };
  process.on('message', message => {
    if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'request-pairing-code') sendCode();
  });
  sendCode();
} else if (process.stdin.isTTY && process.stderr.isTTY) {
  const displayCode = () => process.stderr.write(`工作台一次性配对码 ${issuePairingCode()}（5 分钟有效，按回车获取新码）\n`);
  displayCode();
  const terminal = createInterface({ input: process.stdin, terminal: false });
  terminal.on('line', displayCode);
  app.server.once('close', () => terminal.close());
} else {
  console.info('浏览器配对需要本机交互终端，或由可信启动器使用 --pairing-ipc 获取配对码。');
}
let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    console.log('Closing the service; unfinished executions require reconciliation on restart.');
    void app.close().then(() => process.exit(0), error => { console.error(error instanceof Error ? error.message : 'Shutdown failed.'); process.exit(1); });
  });
}
