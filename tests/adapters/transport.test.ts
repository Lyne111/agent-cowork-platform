import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { StdioJsonRpcTransport, JsonRpcFailure, initializeCodex, initializeAntigravity, probeAntigravityHandshake, probeProvider, resolveExecutable, assertDispatchReady } from '../../packages/adapters/src/index.js';

const fixture = fileURLToPath(new URL('./fixtures/rpc-provider.mjs', import.meta.url));
function client() { return new StdioJsonRpcTransport({ executable: process.execPath, args: [fixture], cwd: process.cwd(), timeoutMs: 1_000 }); }
const failure = (delivery: string, code?: string | number) => (error: unknown) => error instanceof JsonRpcFailure && error.delivery === delivery && (code === undefined || error.code === code);

test('fragmented UTF-8, notifications and out-of-order RPC replies preserve request identity', async t => {
  const rpc = client(); t.after(() => rpc.close());
  const progress = once(rpc, 'notification');
  assert.deepEqual(await rpc.request('echo', { message: '中文成果' }), { message: '中文成果' });
  assert.equal((await progress)[0].method, 'progress');
  assert.deepEqual(await Promise.all([
    rpc.request('delayed', { delay: 25, value: 'first' }),
    rpc.request('delayed', { delay: 0, value: 'second' }),
  ]), ['first', 'second']);
});

test('permission request waits for explicit decision and cannot be answered twice', async t => {
  const rpc = client(); t.after(() => rpc.close());
  const received = once(rpc, 'request');
  const final = rpc.request('approval');
  const [request] = await received;
  assert.equal(request.method, 'session/request_permission');
  await rpc.respond(request.id, { result: { outcome: { outcome: 'cancelled' } } });
  assert.deepEqual(await final, { outcome: { outcome: 'cancelled' } });
  await assert.rejects(rpc.respond(request.id, { result: { allow: true } }), failure('not_sent', 'STALE_REQUEST'));
});

test('timeout after write and child exit remain unknown delivery, never rejection', async t => {
  const rpc = client(); t.after(() => rpc.close());
  await assert.rejects(rpc.request('hang', {}, 30), failure('unknown', 'TIMEOUT'));
  await assert.rejects(rpc.request('exit'), failure('unknown', 'PROCESS_EXIT'));
});

test('late timed-out response cannot complete a later request', async t => {
  const rpc = client(); t.after(() => rpc.close());
  await assert.rejects(rpc.request('delayed', { delay: 30, value: 'stale' }, 10), failure('unknown', 'TIMEOUT'));
  assert.equal(await rpc.request('delayed', { delay: 45, value: 'current' }), 'current');
});

test('RPC validation errors reject but internal errors preserve uncertain side effects', async t => {
  const rpc = client(); t.after(() => rpc.close());
  await assert.rejects(rpc.request('does-not-exist'), failure('rejected', -32601));
  await assert.rejects(rpc.request('internal-error'), failure('unknown', -32603));
});

test('malformed output closes transport and pending execution remains unknown', async t => {
  const rpc = client(); t.after(() => rpc.close());
  await assert.rejects(rpc.request('malformed'), failure('unknown', 'PROTOCOL_ERROR'));
  await assert.rejects(rpc.request('echo', {}), failure('not_sent', 'CLOSED'));
});

test('spawn failures are not sent; shell scripts are explicitly unsupported', async () => {
  const rpc = new StdioJsonRpcTransport({ executable: '/not-installed-agent-cowork-provider', args: [], cwd: process.cwd() });
  await assert.rejects(rpc.request('initialize'), failure('not_sent', 'SPAWN_FAILED'));
  rpc.close();
  assert.throws(() => new StdioJsonRpcTransport({ executable: 'tool.cmd', args: ['&', 'unsafe'], cwd: process.cwd() }), failure('not_sent'));
});

test('native initialization helper does not start a task or promote execution readiness', async t => {
  const rpc = client(); t.after(() => rpc.close());
  assert.deepEqual(await initializeCodex(rpc), { protocolInitialized: true, platformFamily: 'unix', platformOs: 'linux' });
  const probe = await probeProvider('codex', { command: '/not-installed-agent-cowork-provider' });
  assert.equal(probe.installed, false);
  assert.equal(probe.dispatchReady, false);
  assert.equal(probe.capabilities.submit.state, 'unverified');
  assert.throws(() => assertDispatchReady(probe, 'implement'), /暂不能派单/);
});

test('finding a native executable and its version never confirms authentication or task readiness', async () => {
  const probe = await probeProvider('codex', { command: process.execPath });
  assert.equal(probe.installed, true);
  assert.equal(probe.version, process.version.slice(1));
  assert.equal(probe.capabilities.installation.state, 'supported');
  assert.equal(probe.capabilities.authentication.state, 'unverified');
  assert.equal(probe.dispatchReady, false);
  assert.throws(() => assertDispatchReady(probe, 'review'), /暂不能派单/);
});

test('handles CRLF-delimited JSON-RPC frames', async t => {
  const rpc = client(); t.after(() => rpc.close());
  assert.deepEqual(await rpc.request('crlf', { ok: true, label: '换行' }), { ok: true, label: '换行' });
});

test('Antigravity ACP initialization helper and missing-CLI handshake probe stay read-only', async t => {
  const rpc = client(); t.after(() => rpc.close());
  assert.deepEqual(await initializeAntigravity(rpc), {
    protocolInitialized: true,
    protocolVersion: 1,
    agentName: 'Antigravity ACP Server',
    agentVersion: '1.5.18',
  });
  const missing = await probeAntigravityHandshake({ command: '/not-installed-agy-cli' });
  assert.equal(missing.state, 'unsupported');
  assert.equal(missing.reason, 'not_installed');
});

test('probeProvider handles executable paths with spaces and prefers native binary over Windows script shim', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'acw-cli-probe-')));
  const originalPath = process.env.PATH;
  try {
    const binWithSpaces = join(root, 'cli with spaces');
    await mkdir(binWithSpaces, { recursive: true });
    const exeName = process.platform === 'win32' ? 'custom-tool.exe' : 'custom-tool';
    const copiedExe = join(binWithSpaces, exeName);
    await copyFile(process.execPath, copiedExe);
    const directProbe = await probeProvider('codex', { command: copiedExe });
    assert.equal(directProbe.installed, true);
    assert.equal(directProbe.version, process.version.slice(1));
    assert.equal(directProbe.dispatchReady, false);

    if (process.platform === 'win32') {
      const shimDir = join(root, 'shim dir');
      await mkdir(shimDir, { recursive: true });
      const shimPath = join(shimDir, 'custom-tool.cmd');
      await writeFile(shimPath, '@echo off\r\necho 9.9.9\r\n');
      process.env.PATH = [shimDir, binWithSpaces, originalPath ?? ''].join(delimiter);
      assert.equal(await resolveExecutable('custom-tool'), copiedExe);
      const probed = await probeProvider('codex', { command: 'custom-tool' });
      assert.equal(probed.installed, true);
      assert.equal(probed.version, process.version.slice(1));
      assert.ok(probed.issues.some(issue => issue.includes('已跳过 PATH 中靠前的脚本封装')));

      const shimOnly = await probeProvider('codex', { command: shimPath });
      assert.equal(shimOnly.installed, true);
      assert.equal(shimOnly.version, null);
      assert.ok(shimOnly.issues.some(issue => issue.includes('.cmd/.bat')));
    }
  } finally {
    process.env.PATH = originalPath;
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
