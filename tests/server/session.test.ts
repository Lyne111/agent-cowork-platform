import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildServer } from '../../apps/server/src/index.js';

const host = '127.0.0.1:3212';
const headers = { host, origin: `http://${host}`, 'content-type': 'application/json' };
const start = (dataDir: string) => buildServer({ dataDir, port: 3212, probe: async () => [] });
type Server = Awaited<ReturnType<typeof start>>;
const pair = (server: Server, code: string) =>
  server.app.inject({ method: 'POST', url: '/api/session/pair', headers, payload: { code } });

function assertCredentialComparison(actual: string, expected: string, match: boolean) {
  assert.equal(actual === expected, match);
}

test('credential comparison failures contain only boolean results', () => {
  for (const match of [true, false]) {
    assert.throws(() => assertCredentialComparison('fixture-secret-a', match ? 'fixture-secret-b' : 'fixture-secret-a', match),
      (error: unknown) => error instanceof assert.AssertionError && typeof error.actual === 'boolean'
        && typeof error.expected === 'boolean' && !error.message.includes('fixture-secret'));
  }
});

test('only a host-issued single-use pairing code establishes a user session', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cowork-pair-'));
  let server = await start(dir);
  t.after(async () => { await server.app.close(); await rm(dir, { recursive: true, force: true }); });
  assert.equal((await server.app.inject({ url: '/api/session', headers: { host } })).statusCode, 401);
  const code = server.issuePairingCode();
  const response = await pair(server, code);
  assert.equal(response.statusCode, 200);
  assert.equal((await pair(server, code)).statusCode, 403);
  const { token, csrfToken } = response.json();
  const authorization = `Bearer ${token}`;
  const getSession = () => server.app.inject({ url: '/api/session', headers: { host, authorization } });
  assertCredentialComparison((await getSession()).json().csrfToken, csrfToken, true);
  const second = (await pair(server, server.issuePairingCode())).json();
  assertCredentialComparison(token, second.token, false);
  assertCredentialComparison(csrfToken, second.csrfToken, false);
  const write = (auth: string, csrf: string) => server.app.inject({ method: 'POST', url: '/api/control/pause',
    headers: { ...headers, authorization: auth, 'x-csrf-token': csrf }, payload: { paused: true } });
  assert.equal((await write(authorization, second.csrfToken)).statusCode, 403);
  assert.equal((await write('Bearer fixture-task-credential', csrfToken)).statusCode, 401);
  for (const url of ['/api/approvals/fixture/respond', '/api/tasks/fixture/accept']) {
    for (const credentials of [{}, { authorization: 'Bearer fixture-task-credential' }]) {
      const denied = await server.app.inject({ method: 'POST', url, headers: { ...headers, ...credentials, 'x-csrf-token': csrfToken }, payload: {} });
      assert.equal(denied.statusCode, 401);
    }
  }
  assert.equal((await write(authorization, csrfToken)).statusCode, 200);
  await server.app.close();
  server = await start(dir);
  assert.equal((await getSession()).statusCode, 401);
  assert.equal((await pair(server, server.issuePairingCode())).statusCode, 200);
});

test('a pairing code expires or locks after five wrong attempts; the trusted host can renew it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cowork-expiry-'));
  const server = await start(dir);
  t.after(async () => { await server.app.close(); await rm(dir, { recursive: true, force: true }); });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const expired = server.issuePairingCode();
  now += 5 * 60_000;
  assert.equal((await pair(server, expired)).statusCode, 403);
  const locked = server.issuePairingCode();
  for (let i = 0; i < 5; i++) assert.equal((await pair(server, 'incorrect')).statusCode, 403);
  assert.equal((await pair(server, locked)).statusCode, 403);
  assert.equal((await pair(server, server.issuePairingCode())).statusCode, 200);
});
