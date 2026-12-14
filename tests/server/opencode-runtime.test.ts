import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildServer } from '../../apps/server/src/index.js';
import { OPENCODE_APPROVAL_OPTIONS, OpencodeRuntime } from '../../packages/adapters/src/index.js';

// Full workbench path with the OpenCode runtime injected the same way the trial harness does,
// against a fake `opencode`. Real OpenCode on Windows is verified separately (docs/compatibility.md).
const fakeOpencode = fileURLToPath(new URL('../adapters/fixtures/fake-opencode.mjs', import.meta.url));
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const host = '127.0.0.1:3210';
// Saved artifacts are read-only on purpose; unlock them so the temporary folder can be removed (non-root CI).
async function removeFixture(root: string) {
  async function unlock(target: string) {
    await chmod(target, 0o700).catch(() => undefined);
    for (const entry of await readdir(target, { withFileTypes: true }).catch(() => [])) {
      const full = join(target, entry.name);
      if (entry.isDirectory()) await unlock(full);
      else await chmod(full, 0o600).catch(() => undefined);
    }
  }
  await unlock(root);
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

async function workbench(scenario: string) {
  const root = await mkdtemp(join(tmpdir(), 'acw-opencode-http-'));
  const projectPath = join(root, '中文 project');
  await mkdir(projectPath);
  git(projectPath, 'init'); git(projectPath, 'config', 'user.name', 'Fixture'); git(projectPath, 'config', 'user.email', 'fixture@example.invalid');
  await writeFile(join(projectPath, 'README.md'), 'Committed baseline\n');
  git(projectPath, 'add', '.'); git(projectPath, 'commit', '-m', 'baseline');
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE_OC_SCENARIO: scenario };
  delete env.OPENCODE_CONFIG_CONTENT;
  const opencode = new OpencodeRuntime({ launch: { executable: process.execPath, args: [fakeOpencode] }, env });
  const server = await buildServer({ dataDir: join(root, 'data'), probe: async () => [], runtimes: { opencode } });
  const base = { host, origin: `http://${host}`, 'content-type': 'application/json' };
  const paired = (await server.app.inject({ method: 'POST', url: '/api/session/pair', headers: base, payload: { code: server.issuePairingCode() } })).json();
  const headers = { ...base, authorization: `Bearer ${paired.token}`, 'x-csrf-token': paired.csrfToken as string };
  const post = async (url: string, payload: Record<string, unknown>) => {
    const response = await server.app.inject({ method: 'POST', url, headers, payload });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const project = await post('/api/projects', { name: 'OpenCode 试运行', path: projectPath });
  const profile = await post('/api/profiles', { name: 'OpenCode 实现者', role: 'implementer', provider: 'opencode', instructions: '' });
  const task = await post('/api/tasks', { requestId: 'task-1', projectId: project.id, title: '新建文件', goal: '新建 hello.txt', criteria: '内容为 hello', ownerId: profile.id, reviewerIds: [] });
  const until = async (check: () => boolean) => { for (let i = 0; i < 400 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(check()); };
  return { server, post, task, until, async cleanup() { await server.app.close(); await removeFixture(root); } };
}

test('an OpenCode run started from the workbench waits for the user approval and saves a verified artifact', async () => {
  const w = await workbench('write');
  try {
    const run = await w.post(`/api/tasks/${w.task.id}/start`, { requestId: 'start-1', version: w.task.version });
    await w.until(() => w.server.core.snapshot().approvals.some(item => item.status === 'pending'));
    const approval = w.server.core.snapshot().approvals[0];
    assert.equal(approval.kind, 'opencode.edit');
    await w.until(() => w.server.core.getRun(run.id).nativeSessionId === 'ses_fake_0001');
    await w.post(`/api/approvals/${approval.id}/respond`, { answer: OPENCODE_APPROVAL_OPTIONS.accept });
    await w.until(() => w.server.core.snapshot().artifacts.length === 1);
    await w.server.scheduler.idle();
    const finished = w.server.core.getRun(run.id);
    assert.equal(finished.status, 'succeeded');
    assert.equal(JSON.parse(finished.evidence!).stopReason, 'end_turn');
    const artifact = w.server.core.snapshot().artifacts[0];
    assert.deepEqual(artifact.files.map(file => file.path).sort(), ['README.md', 'hello.txt']);
    assert.equal(await readFile(join(artifact.path, 'snapshot', 'hello.txt'), 'utf8'), 'hello from opencode\n');
    assert.equal(w.server.core.getTask(w.task.id).status, 'awaiting_acceptance');
  } finally { await w.cleanup(); }
});

test('stopping an OpenCode task cancels the prompt and records the stop only after OpenCode confirms it', async () => {
  const w = await workbench('hang');
  try {
    const run = await w.post(`/api/tasks/${w.task.id}/start`, { requestId: 'start-1', version: w.task.version });
    await w.until(() => w.server.core.getRun(run.id).status === 'running');
    await w.post(`/api/tasks/${w.task.id}/stop`, {});
    await w.until(() => w.server.core.getRun(run.id).status === 'stopped');
    await w.server.scheduler.idle();
    assert.equal(JSON.parse(w.server.core.getRun(run.id).evidence!).stopReason, 'cancelled');
    assert.equal(w.server.core.snapshot().artifacts.length, 0);
  } finally { await w.cleanup(); }
});

test('without an injected runtime the normal workbench still refuses to dispatch OpenCode', async () => {
  const root = await mkdtemp(join(tmpdir(), 'acw-opencode-off-'));
  const server = await buildServer({ dataDir: join(root, 'data'), probe: async () => [] });
  try {
    assert.equal(server.scheduler.supports('opencode', 'implement'), false);
    assert.throws(() => server.scheduler.ensureAvailable('opencode', 'implement'), /PROVIDER_UNVERIFIED|尚未完成真实兼容性验证/);
  } finally { await server.app.close(); await removeFixture(root); }
});
