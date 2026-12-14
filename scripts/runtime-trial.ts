// 验证模式：用真实 Codex 或 OpenCode 在一个可丢弃的测试 Git 项目里跑一次最小写文件任务，
// 并保存 docs/compatibility.md 需要的证据。
//
//   npm run trial:codex -- --project <测试项目目录> [--goal <任务>] [--model <模型>] [--command <可执行文件>] [--yes]
//   npm run trial:opencode -- --project <测试项目目录> [--goal <任务>] [--model <提供方/模型>] [--command <opencode.exe 路径>] [--yes]
//
// 这个命令单独启动一个临时工作台（独立数据目录，不监听端口），只在本次进程内注入所选工具的运行时。
// 它不改变 `npm start` 和桌面版：那里的原生派单仍保持禁用。
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { buildServer } from '../apps/server/src/index.js';
import { CODEX_APPROVAL_OPTIONS, CodexRuntime, OPENCODE_APPROVAL_OPTIONS, OpencodeRuntime } from '../packages/adapters/src/index.js';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const tools = {
  codex: {
    name: 'Codex', file: 'HELLO-CODEX.md', decline: CODEX_APPROVAL_OPTIONS.decline,
    runtime: (command?: string) => new CodexRuntime(command ? { command } : {}),
    billing: '任务会发送给你本机已登录的 Codex，并按你的 Codex 账户计费或计入额度。',
  },
  opencode: {
    name: 'OpenCode', file: 'HELLO-OPENCODE.md', decline: OPENCODE_APPROVAL_OPTIONS.decline,
    runtime: (command?: string) => new OpencodeRuntime(command ? { command } : {}),
    billing: '任务会发送给你在 OpenCode 里登录的模型服务，并按该服务的账户计费或计入额度。',
  },
} as const;
const providerArg = arg('provider');
if (providerArg !== 'codex' && providerArg !== 'opencode') {
  console.error('请用 npm run trial:codex 或 npm run trial:opencode 启动。');
  process.exit(1);
}
const provider: keyof typeof tools = providerArg;
const tool = tools[provider];

const projectArg = arg('project');
if (!projectArg) {
  console.error(`用法：npm run trial:${provider} -- --project <可丢弃的测试 Git 项目目录> [--goal <任务>] [--model <模型>] [--command <可执行文件>]`);
  console.error('Windows PowerShell 中请使用 npm.cmd。项目必须已有提交且没有未提交修改。');
  process.exit(1);
}
const goal = arg('goal') ?? `在项目根目录新建 ${tool.file}，内容只有一行：Hello from ${tool.name} via Agent Cowork.`;
const criteria = `只新增 ${tool.file} 这一个文件，不修改其他文件，不执行 git commit。`;
const model = arg('model');

console.log(`Agent Cowork · ${tool.name} 验证模式`);
console.log(`- 只用于按 docs/compatibility.md 验证真实 ${tool.name}；npm start 与桌面版仍不会派单。`);
console.log(`- 请只使用可丢弃的测试 Git 项目。${tool.billing}`);
console.log(`- ${tool.name} 的每个命令/文件审批都会在这里询问你。按 Ctrl+C 一次会请求 ${tool.name} 停止本轮，再按一次直接退出。`);

const terminal = createInterface({ input: process.stdin, output: process.stdout });
// 终端输入结束（例如被关闭）时按“拒绝/取消”处理，绝不默认允许。
async function ask(question: string): Promise<string> {
  try { return await terminal.question(question); } catch { return ''; }
}
const dataDir = await mkdtemp(join(tmpdir(), `agent-cowork-${provider}-trial-`));
const server = await buildServer({ dataDir, probe: async () => [], runtimes: { [provider]: tool.runtime(arg('command')) } });
const host = '127.0.0.1:3210';
const base = { host, origin: `http://${host}`, 'content-type': 'application/json' };
const paired = (await server.app.inject({ method: 'POST', url: '/api/session/pair', headers: base, payload: { code: server.issuePairingCode() } })).json();
const headers = { ...base, authorization: `Bearer ${paired.token}`, 'x-csrf-token': paired.csrfToken as string };
async function post(url: string, payload: Record<string, unknown>) {
  const response = await server.app.inject({ method: 'POST', url, headers, payload });
  const body = response.json();
  if (response.statusCode !== 200) throw new Error(body?.error ?? `请求失败（${response.statusCode}）`);
  return body;
}

let exitCode = 0;
let stopRequested = false;
try {
  const project = await post('/api/projects', { name: `${tool.name} 验证`, path: resolve(projectArg) });
  const profile = await post('/api/profiles', { name: `${tool.name} 实现者`, role: 'implementer', provider, instructions: '', ...(model ? { model } : {}) });
  const task = await post('/api/tasks', { requestId: `${provider}-trial-task`, projectId: project.id, title: `${tool.name} 验证任务`, goal, criteria, ownerId: profile.id, reviewerIds: [] });
  console.log(`\n测试项目：${project.path}（基准提交 ${project.baseCommit.slice(0, 12)}）`);
  console.log(`任务：${goal}`);
  console.log(`临时数据目录：${dataDir}`);
  if (!process.argv.includes('--yes')) {
    const answer = (await ask('\n输入 y 并回车开始，其他输入取消：')).trim().toLowerCase();
    if (answer !== 'y') throw new Error(`已取消，未向 ${tool.name} 发送任何内容。`);
  }

  let firstInterruptAt = 0;
  const onInterrupt = () => {
    // 同一次 Ctrl+C 可能同时被 readline 和 process 收到，1 秒内的重复信号只算一次。
    if (stopRequested && Date.now() - firstInterruptAt < 1000) return;
    if (stopRequested) { console.log(`\n直接退出；${tool.name} 可能仍需在原生界面核对。`); process.exit(130); }
    stopRequested = true;
    firstInterruptAt = Date.now();
    console.log(`\n正在请求 ${tool.name} 停止本轮……`);
    void post(`/api/tasks/${task.id}/stop`, {}).catch(error => console.error(`停止请求失败：${error instanceof Error ? error.message : error}`));
  };
  // 终端里的 Ctrl+C 由 readline 收到；被其他方式发来的中断信号由 process 收到。两者都走同一个停止流程。
  terminal.on('SIGINT', onInterrupt);
  process.on('SIGINT', onInterrupt);

  const run = await post(`/api/tasks/${task.id}/start`, { requestId: `${provider}-trial-start`, version: task.version });
  let seq = 0;
  const asked = new Set<string>();
  const decisions: Array<{ kind: string; answer: string }> = [];
  const terminalStates = ['succeeded', 'failed', 'stopped', 'unverified'];
  for (;;) {
    for (const event of server.core.eventsAfter(seq)) {
      seq = event.seq;
      if (event.runId === run.id) console.log(`[${event.type}] ${event.text}`);
    }
    const approval = server.core.snapshot().approvals.find(item => item.runId === run.id && item.status === 'pending' && !asked.has(item.id));
    if (approval) {
      asked.add(approval.id);
      console.log('\n请决定是否允许上面这一步：');
      approval.options.forEach((option, index) => console.log(`  ${index + 1}. ${option}`));
      const choice = Number((await ask('请输入编号后回车（其他输入视为拒绝）：')).trim());
      const answer = approval.options[choice - 1] ?? tool.decline;
      await post(`/api/approvals/${approval.id}/respond`, { answer }).catch(error => console.error(`审批未送达：${error instanceof Error ? error.message : error}`));
      decisions.push({ kind: approval.kind, answer });
      continue;
    }
    if (terminalStates.includes(server.core.getRun(run.id).status)) break;
    await new Promise(done => setTimeout(done, 250));
  }
  await server.scheduler.idle();
  for (const event of server.core.eventsAfter(seq)) if (event.runId === run.id) console.log(`[${event.type}] ${event.text}`);

  const finished = server.core.getRun(run.id);
  const artifact = server.core.snapshot().artifacts.find(item => item.runId === run.id);
  const report = {
    checkedAt: new Date().toISOString(), provider, platform: `${process.platform}/${process.arch}`, node: process.version,
    status: finished.status, evidence: finished.evidence, usage: finished.usage, decisions,
    artifact: artifact ? { path: artifact.path, hash: artifact.hash, files: artifact.files } : null,
  };
  const reportPath = join(dataDir, `${provider}-trial-report.json`);
  await writeFile(reportPath, JSON.stringify(report, null, 2));
  console.log(`\n结果：${finished.status}`);
  if (artifact) console.log(`成果快照：${artifact.path}（${artifact.files.length} 个文件，哈希 ${artifact.hash.slice(0, 16)}…）`);
  console.log(`验证记录已保存：${reportPath}`);
  console.log(`测试项目本身没有被修改：${tool.name} 只在临时工作区里工作。`);
  if (finished.status !== 'succeeded') exitCode = 2;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  exitCode = 1;
} finally {
  terminal.close();
  await server.app.close();
}
process.exit(exitCode);
