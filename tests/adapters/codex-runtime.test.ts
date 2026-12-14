import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCodexPrompt, CODEX_APPROVAL_OPTIONS, CodexRuntime, JsonRpcFailure, versionWarning } from '../../packages/adapters/src/index.js';
import type { Run, RuntimeCallbacks } from '../../packages/protocol/src/index.js';

const fakeCodex = fileURLToPath(new URL('./fixtures/fake-codex-app-server.mjs', import.meta.url));

function makeRun(workspacePath: string, overrides: Partial<Run> = {}): Run {
  const now = new Date().toISOString();
  return {
    id: 'run-1', taskId: 'task-1', projectId: 'project-1', profileId: 'profile-1', profileVersion: 1, provider: 'codex', model: null,
    role: 'implement', flow: 1, ownerGeneration: 1, status: 'sending', workspacePath, artifactId: null,
    context: {
      goal: '新建 hello.txt', criteria: '文件内容为 hello', artifactId: null, hash: 'h',
      project: { id: 'project-1', name: 'Demo', path: workspacePath, baseCommit: 'abc', createdAt: now },
      profile: { id: 'profile-1', version: 1, name: 'Codex 实现者', role: 'implementer', provider: 'codex', model: null, instructions: '保持改动最小。', enabled: true, createdAt: now, updatedAt: now },
      rules: [{ id: 'r1', revisionId: 'r1v1', version: 1, scope: 'global', projectId: null, profileId: null, kind: 'rule', content: '中文注释', source: 'User entered', confirmed: true, createdAt: now }],
      decisions: ['只改 hello.txt'],
    },
    nativeSessionId: null, nativeTurnId: null, evidence: null, error: null, usage: null, createdAt: now, updatedAt: now,
    ...overrides,
  };
}

async function setup(t: { after(fn: () => Promise<void>): void }, scenario: string, extraEnv: Record<string, string> = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'acw-codex-')));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const logPath = join(dir, 'received.log');
  const runtime = new CodexRuntime({
    launch: { executable: process.execPath, args: [fakeCodex] },
    requestTimeoutMs: 5_000,
    env: { ...process.env, FAKE_CODEX_SCENARIO: scenario, FAKE_CODEX_LOG: logPath, ...extraEnv },
  });
  const received = async () => (await readFile(logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: unknown; id?: unknown });
  return { dir, runtime, run: makeRun(dir), received };
}

function recorder(answer?: string) {
  const calls = { accepted: [] as Array<[string | undefined, string | undefined]>, progress: [] as string[], approvals: [] as Array<{ nativeId: string; kind: string; prompt: string; options: string[] }> };
  const callbacks: RuntimeCallbacks = {
    accepted: (session, turn) => { calls.accepted.push([session, turn]); },
    progress: text => { calls.progress.push(text); },
    approval: async input => { calls.approvals.push(input); if (answer === undefined) return new Promise<string>(() => {}); return answer; },
    question: async () => { throw new Error('No questions expected'); },
  };
  return { calls, callbacks };
}

test('Codex implementation run forwards the file approval and succeeds only after Codex reports completion', async t => {
  const { dir, runtime, run, received } = await setup(t, 'write');
  const { calls, callbacks } = recorder(CODEX_APPROVAL_OPTIONS.accept);
  const result = await runtime.submit(run, callbacks);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.summary, 'Created hello.txt.');
  assert.equal(await readFile(join(dir, 'hello.txt'), 'utf8'), 'hello from codex\n');
  assert.deepEqual(calls.accepted, [['01a272cf-0263-73e2-aff0-c23ed0023320', '01a272cf-029c-71a3-94f8-5b6b030de6f5']]);
  assert.equal(calls.approvals.length, 1);
  assert.equal(calls.approvals[0].kind, 'codex.fileChange');
  assert.deepEqual(calls.approvals[0].options, ['允许', '拒绝', '拒绝并停止本轮']);
  assert.match(calls.approvals[0].prompt, /hello\.txt/);
  assert.match(calls.approvals[0].prompt, /Create hello\.txt/);
  assert.deepEqual(result.usage, { inputTokens: 120, outputTokens: 30, source: 'codex thread/tokenUsage/updated', complete: false });
  const evidence = JSON.parse(result.evidence);
  assert.equal(evidence.turnStatus, 'completed');
  assert.equal(evidence.cliVersion, '0.170.0');
  assert.equal(evidence.sandbox, 'workspaceWrite');
  assert.ok(calls.progress.some(line => line.includes('Codex 修改了文件')));
  assert.equal(calls.progress.some(line => line.includes('兼容性验证')), false);

  const messages = await received();
  const threadStart = messages.find(message => message.method === 'thread/start')!;
  assert.deepEqual(Object.keys(threadStart.params!).sort(), ['cwd'], 'never overrides the user sandbox or approval settings');
  assert.equal(threadStart.params!.cwd, dir);
  const turnStart = messages.find(message => message.method === 'turn/start')!;
  const text = (turnStart.params!.input as Array<{ text: string }>)[0].text;
  assert.match(text, /新建 hello\.txt/);
  assert.match(text, /中文注释/);
  assert.equal(messages.filter(message => message.method === 'turn/start').length, 1);
  assert.deepEqual(messages.find(message => message.result && 'decision' in message.result)!.result, { decision: 'accept' });
});

test('declining an approval sends decline and leaves the workspace untouched', async t => {
  const { dir, runtime, run, received } = await setup(t, 'write');
  const { callbacks } = recorder(CODEX_APPROVAL_OPTIONS.decline);
  const result = await runtime.submit(run, callbacks);
  assert.equal(result.status, 'succeeded');
  assert.equal(existsSync(join(dir, 'hello.txt')), false);
  assert.deepEqual((await received()).find(message => message.result && 'decision' in message.result)!.result, { decision: 'decline' });
});

test('command approvals show the command and map the stop option to cancel', async t => {
  const { runtime, run, received } = await setup(t, 'command');
  const { calls, callbacks } = recorder(CODEX_APPROVAL_OPTIONS.cancel);
  await runtime.submit(run, callbacks);
  assert.equal(calls.approvals[0].kind, 'codex.command');
  assert.match(calls.approvals[0].prompt, /npm test/);
  assert.deepEqual((await received()).find(message => message.result && 'decision' in message.result)!.result, { decision: 'cancel' });
  assert.ok(calls.progress.some(line => line.includes('npm test') && line.includes('退出码 0')));
});

test('stop sends turn/interrupt and reports stopped only after Codex confirms the interrupted turn', async t => {
  const { runtime, run, received } = await setup(t, 'hang');
  const { calls, callbacks } = recorder();
  const pending = runtime.submit(run, callbacks);
  while (!calls.accepted.length) await new Promise(resolve => setTimeout(resolve, 5));
  await runtime.cancel(run);
  await runtime.cancel(run);
  const result = await pending;
  assert.equal(result.status, 'stopped');
  assert.equal(JSON.parse(result.evidence).turnStatus, 'interrupted');
  const interrupts = (await received()).filter(message => message.method === 'turn/interrupt');
  assert.equal(interrupts.length, 1, 'repeated stop clicks reuse the same interrupt request');
  assert.deepEqual(interrupts[0].params, { threadId: '01a272cf-0263-73e2-aff0-c23ed0023320', turnId: '01a272cf-029c-71a3-94f8-5b6b030de6f5' });
});

for (const [scenario, pattern] of [['danger', /danger-full-access/], ['outside-root', /writable_roots/], ['wrong-cwd', /工作目录/]] as const) {
  test(`unsafe effective Codex settings (${scenario}) stop the run before any task is sent`, async t => {
    const { runtime, run, received } = await setup(t, scenario);
    const { calls, callbacks } = recorder(CODEX_APPROVAL_OPTIONS.accept);
    const result = await runtime.submit(run, callbacks);
    assert.equal(result.status, 'failed');
    assert.match(result.summary!, pattern);
    assert.equal(JSON.parse(result.evidence).turnSent, false);
    assert.deepEqual(calls.accepted, []);
    assert.equal((await received()).some(message => message.method === 'turn/start'), false);
  });
}

test('a read-only Codex sandbox is respected rather than widened', async t => {
  const { runtime, run } = await setup(t, 'read-only');
  const result = await runtime.submit(run, recorder(CODEX_APPROVAL_OPTIONS.decline).callbacks);
  assert.equal(result.status, 'succeeded');
  assert.equal(JSON.parse(result.evidence).sandbox, 'readOnly');
});

test('a failed Codex turn is reported as failed with its error', async t => {
  const { runtime, run } = await setup(t, 'fail');
  const result = await runtime.submit(run, recorder().callbacks);
  assert.equal(result.status, 'failed');
  assert.match(result.summary!, /Model provider unavailable/);
});

test('Codex rejecting turn/start is a definite failure, not an unknown delivery', async t => {
  const { runtime, run } = await setup(t, 'reject');
  const { calls, callbacks } = recorder();
  const result = await runtime.submit(run, callbacks);
  assert.equal(result.status, 'failed');
  assert.equal(JSON.parse(result.evidence).rejected, true);
  assert.deepEqual(calls.accepted, []);
});

test('Codex exiting after accepting the turn leaves the outcome unknown so the run is never retried', async t => {
  const { runtime, run } = await setup(t, 'crash');
  const { calls, callbacks } = recorder();
  await assert.rejects(runtime.submit(run, callbacks), (error: unknown) => error instanceof JsonRpcFailure && error.delivery === 'unknown');
  assert.equal(calls.accepted.length, 1);
});

test('requests the workbench cannot verify yet (permission escalation) are refused, not approved', async t => {
  const { runtime, run, received } = await setup(t, 'unsupported-request');
  const { calls, callbacks } = recorder(CODEX_APPROVAL_OPTIONS.accept);
  const result = await runtime.submit(run, callbacks);
  assert.equal(result.status, 'succeeded');
  assert.equal(calls.approvals.length, 0);
  assert.ok(calls.progress.some(line => line.includes('item/permissions/requestApproval')));
  const reply = (await received()).find(message => message.id === 1000)!;
  assert.ok(reply.error && !reply.result);
});

test('an untested Codex version is flagged in progress and the probe warning', async t => {
  const { runtime, run } = await setup(t, 'write', { FAKE_CODEX_VERSION: '0.199.0' });
  const { calls, callbacks } = recorder(CODEX_APPROVAL_OPTIONS.decline);
  await runtime.submit(run, callbacks);
  assert.ok(calls.progress.some(line => line.includes('0.199.0') && line.includes('0.170.0')));
  assert.equal(versionWarning('codex', '0.170.0'), null);
  assert.match(versionWarning('antigravity', '1.5.23')!, /1\.5\.18/);
  assert.equal(versionWarning('codex', null), null);
});

test('a missing Codex CLI fails before anything is sent', async () => {
  const runtime = new CodexRuntime({ command: '/not-installed-agent-cowork-codex' });
  const result = await runtime.submit(makeRun(tmpdir()), recorder().callbacks);
  assert.equal(result.status, 'failed');
  assert.equal(JSON.parse(result.evidence).turnSent, false);
});

test('Codex runtime only takes implementation runs and builds its prompt from the frozen context', async () => {
  const runtime = new CodexRuntime();
  assert.equal(runtime.supports('implement'), true);
  assert.equal(runtime.supports('review'), false);
  await assert.rejects(runtime.submit(makeRun(tmpdir(), { role: 'review' }), recorder().callbacks));
  const prompt = buildCodexPrompt(makeRun('/w'));
  for (const part of ['新建 hello.txt', '文件内容为 hello', '保持改动最小。', '中文注释', '只改 hello.txt', '不要提交']) assert.ok(prompt.includes(part), part);
});
