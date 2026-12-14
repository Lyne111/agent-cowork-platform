import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildPermissionOverlay, evaluatePermission, JsonRpcFailure, OPENCODE_APPROVAL_OPTIONS, OpencodeRuntime,
  verifyPermissions, versionWarning, wildcardMatch, type PermissionRule,
} from '../../packages/adapters/src/index.js';
import type { Run, RuntimeCallbacks } from '../../packages/protocol/src/index.js';

const fakeOpencode = fileURLToPath(new URL('./fixtures/fake-opencode.mjs', import.meta.url));

const defaults: PermissionRule[] = [
  { permission: '*', pattern: '*', action: 'allow' },
  { permission: 'doom_loop', pattern: '*', action: 'ask' },
  { permission: 'external_directory', pattern: '*', action: 'ask' },
  { permission: 'external_directory', pattern: '/home/me/.local/share/opencode/tool-output/*', action: 'allow' },
  { permission: 'read', pattern: '*', action: 'allow' },
  { permission: 'read', pattern: '*.env', action: 'ask' },
];
/** What OpenCode does with the agent block: appends it after the user's rules, then its own scratch rule. */
function applied(baseline: PermissionRule[], overlay: ReturnType<typeof buildPermissionOverlay>): PermissionRule[] {
  const added: PermissionRule[] = [];
  for (const [permission, value] of Object.entries(overlay)) {
    if (typeof value === 'string') added.push({ permission, pattern: '*', action: value });
    else for (const [pattern, action] of Object.entries(value)) added.push({ permission, pattern, action });
  }
  return [...baseline, ...added, { permission: 'external_directory', pattern: '/home/me/.local/share/opencode/tool-output/*', action: 'allow' }];
}

test('OpenCode permission rules are matched like OpenCode does: last matching rule wins, default ask', () => {
  assert.ok(wildcardMatch('*', 'src/a/b.ts'));
  assert.ok(wildcardMatch('rm *', 'rm -rf build'));
  assert.ok(wildcardMatch('*.env', 'config/.env'));
  assert.equal(wildcardMatch('*.env', 'a.env.example'), false);
  assert.ok(wildcardMatch('a?c', 'abc'));
  assert.equal(wildcardMatch('a.c', 'abc'), false, 'dots are literal');
  const rules: PermissionRule[] = [{ permission: 'bash', pattern: '*', action: 'allow' }, { permission: 'bash', pattern: 'rm *', action: 'deny' }];
  assert.equal(evaluatePermission(rules, 'bash', 'ls'), 'allow');
  assert.equal(evaluatePermission(rules, 'bash', 'rm -rf /'), 'deny');
  assert.equal(evaluatePermission(rules, 'edit', 'x'), 'ask');
});

test('the workbench agent only makes OpenCode stricter: edits and commands ask, leaving the workspace and subagents are denied', () => {
  const user: PermissionRule[] = [
    ...defaults,
    { permission: 'bash', pattern: '*', action: 'allow' },
    { permission: 'bash', pattern: 'rm *', action: 'deny' },
    // A deny placed before a later broad allow, as OpenCode lists an agent's own rules.
    { permission: 'webfetch', pattern: '*', action: 'deny' },
    { permission: 'github_*', pattern: '*', action: 'deny' },
  ];
  const overlay = buildPermissionOverlay(user);
  assert.equal(Object.keys(overlay)[0], '*', 'the catch-all comes first so every named rule is read after it');
  const final = applied(user, overlay);
  assert.equal(evaluatePermission(final, 'edit', 'src/a.ts'), 'ask');
  assert.equal(evaluatePermission(final, 'bash', 'npm test'), 'ask');
  assert.equal(evaluatePermission(final, 'bash', 'rm -rf build'), 'deny', 'the user deny is kept');
  assert.equal(evaluatePermission(final, 'webfetch', '*'), 'deny');
  assert.equal(evaluatePermission(final, 'github_create_issue', '*'), 'deny');
  assert.equal(evaluatePermission(final, 'some_mcp_tool', '*'), 'ask', 'unknown tools ask');
  assert.equal(evaluatePermission(final, 'read', 'src/a.ts'), 'allow', 'reading inside the workspace stays as configured');
  assert.equal(evaluatePermission(final, 'read', '.env'), 'ask');
  assert.equal(evaluatePermission(final, 'external_directory', '/etc/*'), 'deny');
  assert.equal(evaluatePermission(final, 'task', 'general'), 'deny');
  assert.equal(evaluatePermission(final, 'plan_exit', '*'), 'deny');
  assert.equal(overlay.webfetch, 'deny', 'action-only keys are written as a plain action');
  assert.deepEqual(verifyPermissions(user, final), []);
});

test('the permission check catches any rule OpenCode would apply more loosely than intended', () => {
  const overlay = buildPermissionOverlay(defaults);
  const loose = [...applied(defaults, overlay), { permission: 'edit', pattern: 'src/*', action: 'allow' as const }];
  assert.ok(verifyPermissions(defaults, loose).some(problem => problem.startsWith('edit src/*: allow')));
  // A user deny that would turn into "ask" is caught too.
  const user: PermissionRule[] = [...defaults, { permission: 'bash', pattern: 'git push *', action: 'deny' }];
  const weakened = [...applied(user, buildPermissionOverlay(user)), { permission: 'bash', pattern: 'git push *', action: 'ask' as const }];
  assert.ok(verifyPermissions(user, weakened).some(problem => problem.startsWith('bash git push *: ask')));
});

function makeRun(workspacePath: string, overrides: Partial<Run> = {}): Run {
  const now = new Date().toISOString();
  return {
    id: 'run-1', taskId: 'task-1', projectId: 'project-1', profileId: 'profile-1', profileVersion: 1, provider: 'opencode', model: null,
    role: 'implement', flow: 1, ownerGeneration: 1, status: 'sending', workspacePath, artifactId: null,
    context: {
      goal: '新建 hello.txt', criteria: '文件内容为 hello', artifactId: null, hash: 'h',
      project: { id: 'project-1', name: 'Demo', path: workspacePath, baseCommit: 'abc', createdAt: now },
      profile: { id: 'profile-1', version: 1, name: 'OpenCode 实现者', role: 'implementer', provider: 'opencode', model: null, instructions: '保持改动最小。', enabled: true, createdAt: now, updatedAt: now },
      rules: [], decisions: [],
    },
    nativeSessionId: null, nativeTurnId: null, evidence: null, error: null, usage: null, createdAt: now, updatedAt: now,
    ...overrides,
  };
}

type Received = { id?: unknown; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: unknown };
async function setup(t: { after(fn: () => Promise<void>): void }, scenario: string, extraEnv: Record<string, string> = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'acw-opencode-')));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const logPath = join(dir, '..', `${dir.split(/[\\/]/).pop()}-received.log`);
  t.after(() => rm(logPath, { force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE_OC_SCENARIO: scenario, FAKE_OC_LOG: logPath, ...extraEnv };
  delete env.OPENCODE_CONFIG_CONTENT;
  if (extraEnv.OPENCODE_CONFIG_CONTENT) env.OPENCODE_CONFIG_CONTENT = extraEnv.OPENCODE_CONFIG_CONTENT;
  const runtime = new OpencodeRuntime({ launch: { executable: process.execPath, args: [fakeOpencode] }, requestTimeoutMs: 10_000, env });
  const received = async (): Promise<Received[]> => existsSync(logPath) ? (await readFile(logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Received) : [];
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
const permissionAnswer = (messages: Received[]) => messages.find(message => message.id === 500 && message.result)?.result;

test('an OpenCode run uses the stricter agent, forwards the file permission and succeeds when OpenCode ends the turn', async t => {
  const { dir, runtime, run, received } = await setup(t, 'write');
  const { calls, callbacks } = recorder(OPENCODE_APPROVAL_OPTIONS.accept);
  const result = await runtime.submit(run, callbacks);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.summary, 'Created hello.txt.');
  assert.equal(await readFile(join(dir, 'hello.txt'), 'utf8'), 'hello from opencode\n');
  assert.deepEqual(calls.accepted, [['ses_fake_0001', undefined]]);
  assert.equal(calls.approvals.length, 1);
  assert.equal(calls.approvals[0].kind, 'opencode.edit');
  assert.deepEqual(calls.approvals[0].options, ['允许', '拒绝', '拒绝并停止本轮']);
  assert.match(calls.approvals[0].prompt, /Write hello\.txt/);
  assert.match(calls.approvals[0].prompt, /hello\.txt/);
  assert.ok(calls.progress.includes("OpenCode：I'll start now."));
  assert.ok(calls.progress.includes('OpenCode 完成了：Write hello.txt'));
  assert.deepEqual(result.usage, { inputTokens: 120, outputTokens: 30, source: 'opencode session/prompt usage', complete: false });
  const evidence = JSON.parse(result.evidence);
  assert.equal(evidence.stopReason, 'end_turn');
  assert.equal(evidence.cliVersion, '1.19.6');
  assert.equal(evidence.agent, 'agent-cowork');
  assert.equal(evidence.baseAgent, 'build');

  const messages = await received();
  assert.deepEqual(messages.find(message => message.method === 'session/new')!.params, { cwd: dir, mcpServers: [] });
  assert.ok(messages.some(message => message.method === 'session/set_config_option' && message.params!.configId === 'mode' && message.params!.value === 'agent-cowork'));
  assert.equal(messages.filter(message => message.method === 'session/prompt').length, 1);
  const prompt = messages.find(message => message.method === 'session/prompt')!;
  assert.match((prompt.params!.prompt as Array<{ text: string }>)[0].text, /新建 hello\.txt/);
  assert.deepEqual(permissionAnswer(messages), { outcome: { outcome: 'selected', optionId: 'once' } }, 'never "always allow"');
  const initialize = messages.find(message => message.method === 'initialize')!;
  assert.deepEqual(initialize.params!.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
});

test('declining an OpenCode permission rejects it once and leaves the workspace untouched', async t => {
  const { dir, runtime, run, received } = await setup(t, 'write');
  const { callbacks } = recorder(OPENCODE_APPROVAL_OPTIONS.decline);
  const result = await runtime.submit(run, callbacks);
  assert.equal(result.status, 'succeeded');
  assert.equal(existsSync(join(dir, 'hello.txt')), false);
  assert.deepEqual(permissionAnswer(await received()), { outcome: { outcome: 'selected', optionId: 'reject' } });
});

test('"deny and stop" cancels the OpenCode prompt and answers the permission as cancelled', async t => {
  const { dir, runtime, run, received } = await setup(t, 'wait-permission');
  const { calls, callbacks } = recorder(OPENCODE_APPROVAL_OPTIONS.cancel);
  const result = await runtime.submit(run, callbacks);
  assert.equal(result.status, 'stopped');
  assert.equal(existsSync(join(dir, 'hello.txt')), false);
  const messages = await received();
  assert.equal(messages.filter(message => message.method === 'session/cancel').length, 1);
  assert.deepEqual(permissionAnswer(messages), { outcome: { outcome: 'cancelled' } });
  assert.ok(messages.findIndex(message => message.method === 'session/cancel') < messages.findIndex(message => message.id === 500), 'the cancel is sent before the permission answer');
  assert.equal(calls.approvals.length, 1);
});

test('command permissions show the command', async t => {
  const { runtime, run } = await setup(t, 'command');
  const { calls, callbacks } = recorder(OPENCODE_APPROVAL_OPTIONS.accept);
  const result = await runtime.submit(run, callbacks);
  assert.equal(result.status, 'succeeded');
  assert.equal(calls.approvals[0].kind, 'opencode.execute');
  assert.match(calls.approvals[0].prompt, /命令：npm test/);
});

test('stop sends one session/cancel and reports stopped only after OpenCode ends the prompt as cancelled', async t => {
  // No output before the stop: the run is confirmed as accepted only when OpenCode answers the prompt.
  const { runtime, run, received } = await setup(t, 'hang-silent');
  const { calls, callbacks } = recorder();
  const pending = runtime.submit(run, callbacks);
  for (let i = 0; i < 200 && !(await received()).some(message => message.method === 'session/prompt'); i++) await new Promise(resolve => setTimeout(resolve, 20));
  await runtime.cancel(run);
  await runtime.cancel(run);
  const result = await pending;
  assert.equal(result.status, 'stopped');
  assert.equal(JSON.parse(result.evidence).stopReason, 'cancelled');
  assert.equal((await received()).filter(message => message.method === 'session/cancel').length, 1);
  assert.deepEqual(calls.accepted, [['ses_fake_0001', undefined]]);
});

test('stopping while a permission is open answers it as cancelled', async t => {
  const { runtime, run, received } = await setup(t, 'write');
  let release!: () => void;
  const asked = new Promise<void>(resolve => { release = resolve; });
  const callbacks: RuntimeCallbacks = {
    accepted: () => {}, progress: () => {}, question: async () => '',
    approval: () => { release(); return new Promise<string>(() => {}); },
  };
  const pending = runtime.submit(run, callbacks);
  await asked;
  await runtime.cancel(run);
  const result = await pending;
  assert.equal(result.status, 'stopped');
  const messages = await received();
  assert.deepEqual(permissionAnswer(messages), { outcome: { outcome: 'cancelled' } });
  assert.ok(messages.findIndex(message => message.method === 'session/cancel') < messages.findIndex(message => message.id === 500));
});

test('if OpenCode does not apply the stricter rules, nothing is started or sent', async t => {
  const { runtime, run, received } = await setup(t, 'loosen');
  const { calls, callbacks } = recorder(OPENCODE_APPROVAL_OPTIONS.accept);
  const result = await runtime.submit(run, callbacks);
  assert.equal(result.status, 'failed');
  assert.match(result.summary!, /没有按预期收紧/);
  assert.equal(JSON.parse(result.evidence).promptSent, false);
  assert.deepEqual(await received(), [], 'opencode acp was never started');
  assert.deepEqual(calls.accepted, []);
});

test('a user OPENCODE_CONFIG_CONTENT is never overwritten', async t => {
  const { runtime, run, received } = await setup(t, 'write', { OPENCODE_CONFIG_CONTENT: '{"permission":{"bash":"deny"}}' });
  const result = await runtime.submit(run, recorder().callbacks);
  assert.equal(result.status, 'failed');
  assert.match(result.summary!, /OPENCODE_CONFIG_CONTENT/);
  assert.deepEqual(await received(), []);
});

test('if OpenCode will not switch to the stricter agent, no prompt is sent', async t => {
  const { runtime, run, received } = await setup(t, 'mode-missing');
  const result = await runtime.submit(run, recorder().callbacks);
  assert.equal(result.status, 'failed');
  assert.match(result.summary!, /专用代理/);
  assert.equal((await received()).some(message => message.method === 'session/prompt'), false);
});

test('the profile model is selected, and an unknown model stops before the prompt', async t => {
  const good = await setup(t, 'write');
  const result = await good.runtime.submit(makeRun(good.dir, { model: 'anthropic/test-model' }), recorder(OPENCODE_APPROVAL_OPTIONS.accept).callbacks);
  assert.equal(result.status, 'succeeded');
  assert.ok((await good.received()).some(message => message.params?.configId === 'model' && message.params?.value === 'anthropic/test-model'));
  const bad = await setup(t, 'write');
  const failed = await bad.runtime.submit(makeRun(bad.dir, { model: 'missing/model' }), recorder().callbacks);
  assert.equal(failed.status, 'failed');
  assert.match(failed.summary!, /找不到模型 missing\/model/);
  assert.equal((await bad.received()).some(message => message.method === 'session/prompt'), false);
});

test('an error answer to the prompt is a failure with OpenCode\'s own message', async t => {
  const { runtime, run } = await setup(t, 'fail');
  const result = await runtime.submit(run, recorder().callbacks);
  assert.equal(result.status, 'failed');
  assert.match(result.summary!, /provider sign-in expired/);
});

test('OpenCode rejecting the prompt request is a definite failure', async t => {
  const { runtime, run } = await setup(t, 'reject');
  const result = await runtime.submit(run, recorder().callbacks);
  assert.equal(result.status, 'failed');
  assert.equal(JSON.parse(result.evidence).rejected, true);
});

test('if OpenCode exits during the prompt, the outcome is unknown and never retried', async t => {
  const { runtime, run, received } = await setup(t, 'crash');
  await assert.rejects(runtime.submit(run, recorder().callbacks), (error: unknown) => error instanceof JsonRpcFailure && error.delivery === 'unknown');
  assert.equal((await received()).filter(message => message.method === 'session/prompt').length, 1);
});

test('file and terminal requests that were not offered are refused', async t => {
  const { runtime, run, received } = await setup(t, 'unsupported-request');
  const { calls, callbacks } = recorder();
  const result = await runtime.submit(run, callbacks);
  assert.equal(result.status, 'succeeded');
  assert.ok(calls.progress.some(line => line.includes('fs/read_text_file')));
  assert.equal((await received()).find(message => message.id === 500)!.error !== undefined, true);
});

test('an OpenCode version without a compatibility record is flagged', async t => {
  assert.equal(versionWarning('opencode', '1.19.6'), null);
  const { runtime, run } = await setup(t, 'write', { FAKE_OC_VERSION: '1.20.0' });
  const { calls, callbacks } = recorder(OPENCODE_APPROVAL_OPTIONS.accept);
  await runtime.submit(run, callbacks);
  assert.ok(calls.progress.some(line => line.includes('OpenCode 当前版本 1.20.0')));
});

test('a missing OpenCode CLI fails before anything is sent', async () => {
  const runtime = new OpencodeRuntime({ command: 'agent-cowork-no-such-opencode' });
  const dir = await mkdtemp(join(tmpdir(), 'acw-opencode-missing-'));
  try {
    const result = await runtime.submit(makeRun(dir), recorder().callbacks);
    assert.equal(result.status, 'failed');
    assert.equal(JSON.parse(result.evidence).promptSent, false);
    assert.equal(runtime.supports('implement'), true);
    assert.equal(runtime.supports('review'), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
