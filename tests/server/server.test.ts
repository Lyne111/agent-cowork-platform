import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../../apps/server/src/index.js';
import { Scheduler, type RuntimeAdapter, type RuntimeResult } from '../../apps/server/src/scheduler.js';
import { Store } from '../../packages/core/src/store.js';
import { captureArtifact, verifyArtifact } from '../../packages/workspace/src/index.js';
import { legacyHandoff, legacyVerdictFreeze } from './legacy-review-fixture.js';

const host = '127.0.0.1:3210';
const origin = `http://${host}`;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function freePort(): Promise<number> {
  const reservation = createServer();
  await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const address = reservation.address();
  assert(address && typeof address === 'object');
  const port = address.port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  return port;
}
async function removeFixture(root: string) {
  async function unlock(target: string) {
    await chmod(target, 0o700).catch(() => undefined);
    for (const entry of await readdir(target, { withFileTypes: true })) {
      const full = join(target, entry.name);
      if (entry.isDirectory()) await unlock(full);
      else await chmod(full, 0o600).catch(() => undefined);
    }
  }
  await unlock(root);
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
async function pairHeaders(server: Awaited<ReturnType<typeof buildServer>>, address = host) {
  const base = { host: address, origin: `http://${address}`, 'content-type': 'application/json' };
  const response = await server.app.inject({ method: 'POST', url: '/api/session/pair', headers: base, payload: { code: server.issuePairingCode() } });
  assert.equal(response.statusCode, 200);
  const { token, csrfToken } = response.json();
  return { ...base, authorization: `Bearer ${token}`, 'x-csrf-token': csrfToken as string };
}

test('headless CLI pairs through its parent IPC channel and keeps codes out of redirected logs', { timeout: 25_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acw-private-launch-'));
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = fork('apps/server/src/main.ts', ['--pairing-ipc'], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, AGENT_COWORK_DATA_DIR: dir, AGENT_COWORK_PORT: String(port) },
  });
  let output = '';
  child.stdout!.on('data', chunk => { output += chunk; });
  child.stderr!.on('data', chunk => { output += chunk; });
  const closed = once(child, 'close');
  async function readCode() {
    const [message] = await once(child, 'message', { signal: AbortSignal.timeout(10_000) });
    assert.equal(message.type, 'pairing-code');
    assert.equal(typeof message.code === 'string' && /^\d{8}$/.test(message.code), true);
    return message.code as string;
  }
  try {
    const first = await readCode();
    const next = readCode();
    child.send({ type: 'request-pairing-code' });
    const code = await next;
    const response = await fetch(`${origin}/api/session/pair`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
    assert.equal(response.status, 200);
    assert.equal(output.includes(first) || output.includes(code), false);
  } finally {
    child.kill('SIGTERM');
    await closed;
    await removeFixture(dir);
  }
});
async function fixture(runtimes?: Parameters<typeof buildServer>[0]['runtimes'], port = 3210) {
  const root = await mkdtemp(join(tmpdir(), 'acw-http-'));
  const projectPath = join(root, '中文 project');
  await mkdir(projectPath);
  git(projectPath, 'init'); git(projectPath, 'config', 'user.name', 'Fixture'); git(projectPath, 'config', 'user.email', 'fixture@example.invalid');
  await writeFile(join(projectPath, 'README.md'), 'Committed baseline\n');
  git(projectPath, 'add', '.'); git(projectPath, 'commit', '-m', 'baseline');
  const server = await buildServer({ dataDir: join(root, 'data'), probe: async () => [], runtimes, port });
  const headers = await pairHeaders(server, `127.0.0.1:${port}`);
  const post = (url: string, payload: Record<string, unknown>) => server.app.inject({ method: 'POST', url, headers, payload });
  return { ...server, root, projectPath, headers, post, async cleanup() { await server.app.close(); await removeFixture(root); } };
}

test('continue-artifact verifies the legacy freeze and resumes the original sibling exactly once', async () => {
  const f = await fixture();
  const sent: string[] = [];
  const runtime: RuntimeAdapter = { supports: () => true, async submit(run) {
    sent.push(run.id); return { status: 'succeeded', evidence: 'Normal end.', review: { verdict: 'pass', text: 'Checked.' } };
  }, async cancel() {} };
  try {
    const { task, artifact, reviewRuns } = await legacyVerdictFreeze(f);
    const url = `/api/tasks/${task.id}/continue-artifact`;
    const body = { version: task.version, artifactId: artifact.id, requestId: 'continue-current' };
    await f.app.close();
    for (let i = 0; i < 2; i++) {
      const server = await buildServer({ dataDir: f.dataDir, probe: async () => [], runtimes: { 'deepseek-harness': runtime, antigravity: runtime } });
      try {
        const headers = await pairHeaders(server);
        const state = (await server.app.inject({ url: '/api/state', headers })).json();
        assert.equal(state.tasks[0].continuable, true);
        assert.deepEqual(sent, []);
        if (i === 0) continue;
        const post = (payload: typeof body) => server.app.inject({ method: 'POST', url, headers, payload });
        for (const [payload, code] of [[{ ...body, version: task.version - 1 }, 'STALE_VERSION'],
                                        [{ ...body, artifactId: 'obsolete' }, 'STALE_ARTIFACT']] as const) {
          const response = await post(payload);
          assert.equal(response.statusCode, 409);
          assert.equal(response.json().code, code);
        }
        const result = await post(body);
        assert.equal(result.statusCode, 200);
        assert.equal(result.json().frozen, false);
        assert.equal(result.json().artifactId, artifact.id);
        await server.scheduler.idle();
        assert.deepEqual(sent, [reviewRuns[1].id]);
        assert.deepEqual((await post(body)).json(), result.json());
        assert.equal((await post({ ...body, artifactId: 'changed' })).json().code, 'REQUEST_CONFLICT');
        assert.deepEqual(server.core.snapshot().runs.filter(r => r.role === 'review').map(r => r.id), reviewRuns.map(r => r.id));
        assert.equal(server.core.getRun(reviewRuns[0].id).evidence, 'Verified process exit.');
        const genuine = server.core.snapshot().reviews;
        assert.deepEqual(genuine.map(review => [review.runId, review.text]), [[reviewRuns[1].id, 'Checked.']]);
        const skipped = await server.app.inject({ method: 'POST', url: `/api/tasks/${task.id}/skip-review`, headers,
          payload: { artifactId: artifact.id, profileId: reviewRuns[0].profileId, version: server.core.getTask(task.id).version, reason: '人工核对' } });
        assert.equal(skipped.statusCode, 200);
        assert.equal(skipped.json().skipped, true);
        assert.equal(skipped.json().runId, null);
        assert.deepEqual(server.core.eventsAfter(0).filter(e => e.type === 'review.saved').map(e => [e.runId, e.source, e.text]),
          [[reviewRuns[1].id, 'agent', 'Checked.']]);
        assert.deepEqual(server.core.eventsAfter(0).filter(e => e.text === '人工核对').map(e => [e.type, e.source]), [['review.skipped', 'user']]);
        assert.equal(server.core.getTask(task.id).status, 'awaiting_acceptance');
      } finally { await server.app.close(); }
    }
  } finally { await f.cleanup(); }
});

async function heldReviewFixture(result: RuntimeResult) {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sent: string[] = [];
  const runtime: RuntimeAdapter = { supports: () => true, async submit(run, events) {
    sent.push(run.id);
    events.accepted('peer-session', 'peer-turn');
    entered();
    await gate;
    return result;
  }, async cancel() {} };
  const runtimes = { 'deepseek-harness': runtime, antigravity: runtime };
  return { f: await fixture(runtimes), runtimes, started, release, sent };
}

for (const scenario of ['valid after first skip', 'valid with first reviewer outstanding', 'missing verdict', 'empty verdict text', 'verdict write fails', 'verdict aborts transaction'] as const) {
  test(`continued review receipt records the final outstanding decisions: ${scenario}`, async () => {
    const valid = scenario.startsWith('valid');
    const skipFirst = scenario !== 'valid with first reviewer outstanding';
    const usage = { outputTokens: 7, source: 'peer fixture', complete: true };
    const { f, runtimes, started, release, sent } = await heldReviewFixture({
      status: 'succeeded', evidence: 'Peer process exited successfully.', summary: 'Peer finished.', usage,
      review: scenario === 'missing verdict' ? undefined : { verdict: 'pass', text: scenario === 'empty verdict text' ? ' ' : 'Reviewed by the peer.' },
    });
    try {
      const { task, artifact, reviewRuns } = await legacyVerdictFreeze(f, { detail: 'Review must be nonempty text (maximum 100000 characters).' });
      const route = `/api/tasks/${task.id}`;
      assert.equal((await f.post(`${route}/continue-artifact`, { requestId: 'continue-held', version: task.version, artifactId: artifact.id })).statusCode, 200);
      await started;
      if (skipFirst) {
        const skipped = await f.post(`${route}/skip-review`, { artifactId: artifact.id, profileId: reviewRuns[0].profileId,
          version: f.core.getTask(task.id).version, reason: '已人工核对第一位复核者的退出证据' });
        assert.equal(skipped.statusCode, 200);
      }
      if (scenario === 'verdict write fails' || scenario === 'verdict aborts transaction') {
        // Fail the audit insert after the review row was written.
        const db = new Store(join(f.dataDir, 'workbench.sqlite'));
        const rollback = scenario === 'verdict aborts transaction' ? 'ROLLBACK' : 'ABORT';
        try { db.db.exec(`CREATE TRIGGER reject_verdict_event BEFORE INSERT ON events
          WHEN json_extract(NEW.data, '$.type')='review.saved' BEGIN SELECT RAISE(${rollback}, 'Fixture cannot save verdict'); END;`); }
        finally { db.close(); }
      }
      const before = f.core.snapshot();
      assert.equal(before.tasks[0].status, 'running');
      release();
      await f.scheduler.idle();
      const after = f.core.snapshot();
      const outstanding = (skipFirst ? 0 : 1) + (valid ? 0 : 1);
      const peer = f.core.getRun(reviewRuns[1].id);
      assert.equal(peer.status, 'succeeded');
      assert.equal(peer.evidence, 'Peer process exited successfully.');
      assert.deepEqual(peer.usage, usage);
      assert.equal(after.commands.find(command => command.runId === peer.id)?.status, 'finished');
      assert.deepEqual(after.reviews.filter(review => !review.skipped).map(review => [review.runId, review.verdict, review.text]),
        valid ? [[peer.id, 'pass', 'Reviewed by the peer.']] : []);
      assert.equal(after.tasks[0].status, outstanding ? 'blocked' : 'awaiting_acceptance');
      const events = f.core.eventsAfter(before.lastEventSeq);
      assert.deepEqual(events.map(e => [e.type, e.runId]), [
        ['run.succeeded', peer.id], [valid ? 'review.saved' : 'review.missing_verdict', peer.id],
        ...(outstanding ? [['task.blocked', artifact.runId]] : []),
      ]);
      assert.equal(events[0].text, 'Peer finished.');
      if (scenario === 'verdict write fails' || scenario === 'verdict aborts transaction') assert.match(events[1].text, /Fixture cannot save verdict/);
      if (outstanding) assert.match(events.at(-1)!.text, new RegExp(`${outstanding} 位指定复核者`));
      assert.equal(after.tasks[0].version, before.tasks[0].version + 1);
      await f.app.close();

      if (scenario === 'verdict write fails') {
        // A previous build could persist the exit and missing verdict without a user-facing reason.
        const db = new Store(join(f.dataDir, 'workbench.sqlite'));
        try { db.db.prepare('DELETE FROM events WHERE id=?').run(events.at(-1)!.id); } finally { db.close(); }
      }
      const reopened = await buildServer({ dataDir: f.dataDir, probe: async () => [], runtimes });
      try {
        await reopened.scheduler.idle();
        const recovered = reopened.core.snapshot();
        assert.deepEqual(recovered.tasks, after.tasks);
        assert.deepEqual(recovered.runs, after.runs);
        assert.deepEqual(recovered.reviews, after.reviews);
        const notices = recovered.events.filter(e => e.type === 'task.blocked' && e.runId === artifact.runId);
        assert.deepEqual(notices.map(e => e.text), outstanding ? [events.at(-1)!.text] : []);
        if (scenario !== 'verdict write fails') assert.deepEqual(recovered.events, after.events);
        assert.deepEqual(sent, [peer.id]);
      } finally { await reopened.app.close(); }
    } finally { release(); await f.cleanup(); }
  });
}

for (const action of ['skip-review', 'rework'] as const) {
  test(`a failed review diagnostic preserves the confirmed exit and permits ${action} after restart`, async () => {
    const usage = { outputTokens: 31, source: 'peer runtime', complete: true };
    const evidence = 'Original peer process exited with code 0.';
    const { f, runtimes, started, release, sent } = await heldReviewFixture({ status: 'succeeded', evidence, usage,
      review: action === 'rework' ? { verdict: 'pass', text: 'v'.repeat(32_000) } : undefined });
    try {
      const { task, artifact, reviewRuns: [first, peer] } = await legacyVerdictFreeze(f, { detail: 'Review must be nonempty text (maximum 100000 characters).' });
      const route = `/api/tasks/${task.id}`;
      assert.equal((await f.post(`${route}/continue-artifact`, { requestId: 'continue', version: task.version, artifactId: artifact.id })).statusCode, 200);
      await started;
      assert.equal((await f.post(`${route}/skip-review`, { artifactId: artifact.id, profileId: first.profileId,
        version: f.core.getTask(task.id).version, reason: 'Checked the first exit.' })).statusCode, 200);
      const checkpoint = f.core.snapshot().lastEventSeq;
      const db = new Store(join(f.dataDir, 'workbench.sqlite'));
      try {
        // ROLLBACK simulates SQLite abandoning the transaction when the next write cannot fit.
        const types = action === 'rework' ? "'review.saved','review.missing_verdict','task.blocked'" : "'review.missing_verdict'";
        db.db.exec(`CREATE TRIGGER reject_review_writes BEFORE INSERT ON events
          WHEN json_extract(NEW.data, '$.type') IN (${types}) BEGIN SELECT RAISE(ROLLBACK, 'Injected storage limit'); END;`);
        release();
        await f.scheduler.idle();
        const confirmed = f.core.getRun(peer.id);
        assert.equal(confirmed.status, 'succeeded');
        assert.equal(confirmed.evidence, evidence);
        assert.deepEqual(confirmed.usage, usage);
        assert.equal(f.core.snapshot().commands.find(command => command.runId === peer.id)?.status, 'finished');
        assert.deepEqual(f.core.eventsAfter(checkpoint).filter(e => e.runId === peer.id).map(e => e.type), ['run.succeeded']);
        if (action === 'skip-review') assert.equal(f.core.getTask(task.id).status, 'blocked');
        await f.app.close();
        db.db.exec('DROP TRIGGER reject_review_writes');
      } finally { db.close(); }
      const reopened = await buildServer({ dataDir: f.dataDir, probe: async () => [], runtimes });
      try {
        await reopened.scheduler.idle();
        const state = reopened.core.snapshot();
        const recovered = reopened.core.getRun(peer.id);
        assert.equal(recovered.status, 'succeeded');
        assert.equal(recovered.evidence, evidence);
        assert.deepEqual(recovered.usage, usage);
        assert.deepEqual([recovered.nativeSessionId, recovered.nativeTurnId], ['peer-session', 'peer-turn']);
        assert.equal(state.commands.find(command => command.runId === peer.id)?.status, 'finished');
        assert.deepEqual(state.reviews.map(review => [review.profileId, review.skipped]), [[first.profileId, true]]);
        const blocked = reopened.core.getTask(task.id);
        assert.equal(blocked.status, 'blocked');
        assert.equal(blocked.frozen, false);
        const events = reopened.core.eventsAfter(checkpoint);
        assert.deepEqual(events.filter(e => e.runId === peer.id).map(e => [e.type, e.source]), [['run.succeeded', 'tool'], ['review.missing_verdict', 'system']]);
        assert.equal(events.filter(e => e.type === 'task.blocked' && e.text.includes('1 位指定复核者')).length, 1);
        reopened.core.recover();
        assert.deepEqual(reopened.core.eventsAfter(checkpoint), events);
        const headers = await pairHeaders(reopened);
        const result = await reopened.app.inject({ method: 'POST', url: `${route}/${action}`, headers,
          payload: action === 'rework' ? { requestId: 'new-flow', version: blocked.version }
            : { artifactId: artifact.id, profileId: peer.profileId, version: blocked.version, reason: 'Checked the peer exit.' } });
        assert.equal(result.statusCode, 200);
        const next = reopened.core.getTask(task.id);
        assert.equal(next.status, action === 'rework' ? 'pending' : 'awaiting_acceptance');
        assert.equal(next.flow, action === 'rework' ? task.flow + 1 : task.flow);
        assert.deepEqual(sent, [peer.id]);
      } finally { await reopened.app.close(); }
    } finally { release(); await f.cleanup(); }
  });
}

test('continue-artifact only resumes existing runs and accepts no user-supplied verdict', async () => {
  const sent: string[] = [];
  const runtime: RuntimeAdapter = { supports: () => true, async submit(run) {
    sent.push(run.id); return { status: 'succeeded', evidence: 'Fixture exit.', review: { verdict: 'pass', text: 'Checked.' } };
  }, async cancel() {} };
  const f = await fixture({ 'deepseek-harness': runtime, antigravity: runtime });
  try {
    const { task, artifact, reviewRuns } = await legacyVerdictFreeze(f, { queuedCount: 1 });
    const before = f.core.snapshot();
    const url = `/api/tasks/${task.id}/continue-artifact`;
    const body = { requestId: 'confirmed', version: task.version, artifactId: artifact.id };
    const verdict = { verdict: 'pass', text: 'A user supplied this opinion.' };
    const extra = await f.post(url, { ...body, review: verdict });
    assert.equal(extra.statusCode, 400);
    assert.equal(extra.json().code, 'INVALID_INPUT');
    assert.equal((await f.post(`/api/runs/${reviewRuns[0].id}/review`, verdict)).statusCode, 404);
    assert.equal((await f.post(url, body)).statusCode, 200);
    await f.scheduler.idle();
    const after = f.core.snapshot();
    assert.deepEqual(after.runs, before.runs);
    assert.deepEqual(after.commands.filter(command => command.runId), before.commands.filter(command => command.runId));
    assert.deepEqual(after.reviews, []);
    assert.deepEqual(sent, []);
    assert.equal(after.tasks[0].frozen, false);
    assert.equal(after.events.some(e => e.text === verdict.text), false);

    await f.app.close();
    const reopened = await buildServer({ dataDir: f.dataDir, probe: async () => [], runtimes: { codex: runtime, 'deepseek-harness': runtime, antigravity: runtime } });
    try {
      const headers = await pairHeaders(reopened);
      const assertScope = async () => {
        await reopened.scheduler.idle();
        const state = reopened.core.snapshot();
        assert.deepEqual(state.runs.map(run => run.id), after.runs.map(run => run.id));
        assert.deepEqual(state.commands, after.commands);
        assert.deepEqual(sent, []);
      };
      await assertScope();
      const sibling = task.reviewerIds[1];
      for (const enabled of [true, false, true]) {
        const profile = reopened.core.getProfile(sibling);
        const saved = await reopened.app.inject({ method: 'POST', url: '/api/profiles', headers,
          payload: { id: sibling, expectedVersion: profile.version, role: profile.role, provider: profile.provider, name: 'Edited sibling', enabled } });
        assert.equal(saved.statusCode, 200);
        await assertScope();
      }
      // Reconciliation asks the scheduler to restore this task even without a profile filter.
      await reopened.scheduler.restoreReviews({ taskId: task.id });
      reopened.scheduler.kick();
      await assertScope();

      const next = reopened.core.reworkTask({ taskId: task.id, expectedVersion: reopened.core.getTask(task.id).version, requestId: 'new-flow' });
      const started = await reopened.app.inject({ method: 'POST', url: `/api/tasks/${task.id}/start`, headers,
        payload: { version: next.version, requestId: 'start-new-flow' } });
      assert.equal(started.statusCode, 200);
      await reopened.scheduler.idle();
      const nextRuns = reopened.core.snapshot().runs.filter(run => run.flow === next.flow);
      assert.deepEqual(nextRuns.map(run => run.profileId), [task.ownerId, ...task.reviewerIds]);
      assert.deepEqual(sent, nextRuns.map(run => run.id));
    } finally { await reopened.app.close(); }
  } finally { await f.cleanup(); }
});

test('skipping the only executed reviewer leaves the continued artifact blocked across restart and profile edits', async () => {
  const sent: string[] = [];
  const runtime: RuntimeAdapter = { supports: () => true, async submit(run) {
    sent.push(run.id); return { status: 'succeeded', evidence: 'Fixture exit.' };
  }, async cancel() {} };
  const runtimes = { 'deepseek-harness': runtime, antigravity: runtime };
  const f = await fixture(runtimes);
  try {
    const { task, artifact, reviewRuns } = await legacyVerdictFreeze(f, { queuedCount: 1 });
    const original = f.core.snapshot();
    const url = `/api/tasks/${task.id}`;
    const continued = await f.post(`${url}/continue-artifact`, {
      version: task.version, artifactId: artifact.id, requestId: 'continue',
    });
    assert.equal(continued.statusCode, 200);
    const skipped = await f.post(`${url}/skip-review`, {
      version: continued.json().version, artifactId: artifact.id, profileId: reviewRuns[0].profileId, reason: '已核对退出证据',
    });
    assert.equal(skipped.statusCode, 200);

    const blockedSnapshot = async (server: Awaited<ReturnType<typeof buildServer>>, headers: typeof f.headers) => {
      await server.scheduler.idle();
      const response = await server.app.inject({ url: '/api/state', headers });
      assert.equal(response.statusCode, 200);
      const state = response.json<ReturnType<typeof server.core.snapshot>>();
      const current = state.tasks.find(item => item.id === task.id)!;
      assert.equal(current.status, 'blocked');
      assert.equal(current.frozen, false);
      assert.equal(current.freezeReason, null);
      assert.equal(state.stopAll.retryableRuns, 0);
      assert.deepEqual(state.runs, original.runs);
      assert.deepEqual(state.commands.filter(c => c.runId), original.commands.filter(c => c.runId));
      assert.deepEqual(state.reviews.map(r => [r.profileId, r.skipped]), [[reviewRuns[0].profileId, true]]);
      assert.deepEqual(sent, []);
      const reasons = state.events.filter(e => e.type === 'task.blocked' && e.source === 'system' && e.runId === artifact.runId);
      assert.match(reasons.at(-1)?.text ?? '', /1 位.*复核/);
      assert.match(reasons.at(-1)!.text, /跳过.*返工/);
      return { current, reasons };
    };
    const checkpoint = await blockedSnapshot(f, f.headers);
    const premature = await f.post(`${url}/accept`, { requestId: 'too-early', version: checkpoint.current.version, artifactId: artifact.id });
    assert.equal(premature.statusCode, 409);
    assert.equal(premature.json().code, 'NOT_READY');
    await f.app.close();

    const server = await buildServer({ dataDir: f.dataDir, probe: async () => [], runtimes });
    try {
      const headers = await pairHeaders(server);
      const post = (route: string, payload: Record<string, unknown>) => server.app.inject({ method: 'POST', url: route, headers, payload });
      assert.deepEqual(await blockedSnapshot(server, headers), checkpoint);
      const profile = server.core.getProfile(task.reviewerIds[1]);
      const edited = await post('/api/profiles', { id: profile.id, expectedVersion: profile.version, role: profile.role,
        provider: profile.provider, enabled: true, name: '重新命名的复核者' });
      assert.equal(edited.statusCode, 200);
      assert.deepEqual(await blockedSnapshot(server, headers), checkpoint);
      const remaining = await post(`${url}/skip-review`, { version: checkpoint.current.version, artifactId: artifact.id,
        profileId: profile.id, reason: '人工决定跳过剩余复核' });
      assert.equal(remaining.statusCode, 200);
      assert.equal(server.core.getTask(task.id).status, 'awaiting_acceptance');
      assert.deepEqual(server.core.snapshot().runs, original.runs);
      assert.deepEqual(sent, []);
    } finally { await server.app.close(); }
  } finally { await f.cleanup(); }
});

test('an original queued sibling survives restart and manual reconciliation after continuation', async () => {
  const f = await fixture();
  const sent: string[] = [];
  const runtime: RuntimeAdapter = { supports: () => true, async submit(run) {
    sent.push(run.id); return { status: 'unverified', evidence: 'Fixture disconnected.' };
  }, async cancel() {} };
  try {
    const { task, artifact, reviewRuns } = await legacyVerdictFreeze(f);
    f.core.setPaused(true);
    assert.equal((await f.post(`/api/tasks/${task.id}/continue-artifact`, {
      requestId: 'continue', version: task.version, artifactId: artifact.id,
    })).statusCode, 200);
    const before = f.core.snapshot();
    await f.app.close();
    const server = await buildServer({ dataDir: f.dataDir, probe: async () => [], runtimes: { 'deepseek-harness': runtime, antigravity: runtime } });
    try {
      const headers = await pairHeaders(server);
      const sibling = reviewRuns[1];
      assert.equal(server.core.getRun(sibling.id).status, 'queued');
      await server.app.inject({ method: 'POST', url: '/api/control/pause', headers, payload: { paused: false } });
      await server.scheduler.idle();
      assert.equal(server.core.getRun(sibling.id).status, 'unverified');
      const reconciled = await server.app.inject({ method: 'POST', url: `/api/runs/${sibling.id}/reconcile`, headers,
        payload: { status: 'stopped', evidence: '确认原生进程已结束' } });
      assert.equal(reconciled.statusCode, 200);
      await server.scheduler.idle();
      const after = server.core.snapshot();
      assert.deepEqual(after.runs.map(run => run.id), before.runs.map(run => run.id));
      assert.deepEqual(after.commands.map(command => command.id), before.commands.map(command => command.id));
      assert.deepEqual(sent, [sibling.id]);
      assert.deepEqual(server.core.getRun(reviewRuns[0].id), before.runs.find(run => run.id === reviewRuns[0].id));
    } finally { await server.app.close(); }
  } finally { await f.cleanup(); }
});

test('restart retires an unsent review queued after a previously recorded continuation', async () => {
  const f = await fixture();
  const sent: string[] = [];
  const runtime: RuntimeAdapter = { supports: () => true, async submit(run) {
    sent.push(run.id); return { status: 'succeeded', evidence: 'Fixture exit.' };
  }, async cancel() {} };
  try {
    const { task, artifact, reviewRuns } = await legacyVerdictFreeze(f);
    f.core.setPaused(true);
    assert.equal((await f.post(`/api/tasks/${task.id}/continue-artifact`, {
      requestId: 'continue', version: task.version, artifactId: artifact.id,
    })).statusCode, 200);
    // Earlier v0.2.1 builds could create a sibling while paused, after the continue decision.
    const late = reviewRuns[1];
    const queued = f.core.eventsAfter(0).find(e => e.runId === late.id && e.type === 'run.queued')!;
    const db = new Store(join(f.dataDir, 'workbench.sqlite'));
    try { db.db.prepare('UPDATE events SET seq=(SELECT MAX(seq) + 1 FROM events) WHERE id=?').run(queued.id); }
    finally { db.close(); }
    await f.app.close();
    const server = await buildServer({ dataDir: f.dataDir, probe: async () => [], runtimes: { antigravity: runtime } });
    try {
      const headers = await pairHeaders(server);
      await server.app.inject({ method: 'POST', url: '/api/control/pause', headers, payload: { paused: false } });
      await server.scheduler.idle();
      assert.deepEqual(sent, []);
      assert.equal(server.core.getRun(late.id).status, 'stopped');
      assert.equal(server.core.snapshot().commands.find(c => c.runId === late.id)?.status, 'cancelled');
      assert.equal(server.core.getRun(reviewRuns[0].id).evidence, 'Verified process exit.');
    } finally { await server.app.close(); }
  } finally { await f.cleanup(); }
});

test('continue-artifact rechecks a stop received while verifying the snapshot', async () => {
  const f = await fixture();
  try {
    const { task, artifact } = await legacyVerdictFreeze(f);
    const input = { requestId: 'late-continue', taskId: task.id, expectedVersion: task.version, artifactId: artifact.id };
    await assert.rejects(f.core.continueArtifact(input, async registered => {
      const verified = await verifyArtifact(registered.path, registered.hash);
      f.core.requestStop(task.id);
      return verified;
    }), { code: 'STALE_VERSION' });
    assert.equal(f.core.getTask(task.id).freezeReason, 'stop');
    assert.equal(f.core.snapshot().commands.some(command => command.id === input.requestId), false);
  } finally { await f.cleanup(); }
});

for (const detail of ['Review must be nonempty text (maximum 100000 characters).', 'Unknown review verdict.']) {
  test(`continue-artifact recognizes the exact v0.2.0 validation error: ${detail}`, async () => {
    const f = await fixture();
    const sent: string[] = [];
    const runtime: RuntimeAdapter = { supports: () => true, async submit(run) {
      sent.push(run.id); return { status: 'succeeded', evidence: 'Fixture exit.', review: { verdict: 'pass', text: 'Original sibling verdict.' } };
    }, async cancel() {} };
    try {
      const { task, artifact, reviewRuns } = await legacyVerdictFreeze(f, { detail });
      await f.app.close();
      const server = await buildServer({ dataDir: f.dataDir, probe: async () => [], runtimes: { 'deepseek-harness': runtime, antigravity: runtime } });
      try {
        const headers = await pairHeaders(server);
        const state = (await server.app.inject({ url: '/api/state', headers })).json();
        assert.equal(state.tasks[0].continuable, true);
        assert.deepEqual(sent, []);
        const continued = await server.app.inject({ method: 'POST', url: `/api/tasks/${task.id}/continue-artifact`, headers,
          payload: { requestId: 'recover', version: task.version, artifactId: artifact.id } });
        assert.equal(continued.statusCode, 200);
        await server.scheduler.idle();
        assert.deepEqual(sent, [reviewRuns[1].id]);
        assert.deepEqual(server.core.snapshot().reviews.map(r => [r.runId, r.text]), [[reviewRuns[1].id, 'Original sibling verdict.']]);
        assert.equal(server.core.getRun(reviewRuns[0].id).evidence, 'Verified process exit.');
      } finally { await server.app.close(); }
    } finally { await f.cleanup(); }
  });
}

for (const problem of ['changed bytes', 'incomplete snapshot', 'different writer', 'new generation', 'new flow', 'stop overwritten by old error',
  'different freeze', 'lookalike validation error', 'agent-authored error'] as const) {
  test(`continue-artifact retains the freeze for ${problem}`, async () => {
    const f = await fixture();
    try {
      const { task, artifact, snapshot } = await legacyVerdictFreeze(f, {
        stopped: problem === 'stop overwritten by old error',
        detail: problem === 'lookalike validation error' ? 'Unknown review verdict. Database write failed.'
          : problem === 'agent-authored error' ? 'Unknown review verdict.' : undefined,
        source: problem === 'agent-authored error' ? 'agent' : 'system',
      });
      if (problem === 'changed bytes') {
        await chmod(snapshot.diffPath, 0o600);
        await writeFile(snapshot.diffPath, 'changed after registration');
      }
      if (problem === 'incomplete snapshot') {
        const metadata = join(artifact.path, 'artifact.json');
        await chmod(metadata, 0o600);
        await rm(metadata);
      }
      if (problem === 'different writer') {
        const path = join(artifact.path, 'artifact.json');
        const metadata = JSON.parse(await readFile(path, 'utf8'));
        await chmod(path, 0o600);
        await writeFile(path, JSON.stringify({ ...metadata, runId: 'different-run' }));
      }
      if (problem === 'different freeze') f.core.blockTask(task.id, 'A separate artifact failure.');
      if (problem === 'new generation' || problem === 'new flow') {
        const store = new Store(join(f.dataDir, 'workbench.sqlite'));
        try { store.put('tasks', { ...task, [problem === 'new flow' ? 'flow' : 'ownerGeneration']: 2 }); }
        finally { store.close(); }
      }
      const before = f.core.getTask(task.id);
      const response = await f.post(`/api/tasks/${task.id}/continue-artifact`, {
        requestId: 'continue', version: before.version, artifactId: artifact.id,
      });
      assert.equal(response.statusCode, 409);
      assert.equal(response.json().code, problem === 'changed bytes' ? 'ARTIFACT_HASH_MISMATCH'
        : problem === 'incomplete snapshot' ? 'INCOMPLETE_ARTIFACT'
        : problem === 'different writer' ? 'STALE_ARTIFACT' : 'ARTIFACT_NOT_CONTINUABLE');
      assert.deepEqual(f.core.getTask(task.id), before);
      assert.equal(f.core.snapshot().reviews.length, 0);
    } finally { await f.cleanup(); }
  });
}

for (const alreadyQueued of [0, 1]) {
  test(`startup fills a legacy handoff with ${alreadyQueued} review(s) queued exactly once`, async () => {
    const f = await fixture();
    try {
      const { task, run, artifact, snapshot } = await legacyHandoff(f);
      for (const id of task.reviewerIds) {
        const profile = f.core.getProfile(id);
        f.core.saveProfile({ ...profile, expectedVersion: profile.version, enabled: true });
      }
      for (const profileId of task.reviewerIds.slice(0, alreadyQueued)) {
        f.core.enqueueReview({ requestId: `review:${run.id}:${profileId}`, taskId: task.id, profileId, artifactId: artifact.id, workspacePath: snapshot.snapshotPath });
      }
      await f.app.close();
      let initialIds: string[] | undefined;
      for (let i = 0; i < 2; i++) {
        const reopened = await buildServer({ dataDir: f.dataDir, probe: async () => [] });
        try {
          await reopened.scheduler.idle();
          const state = reopened.core.snapshot();
          assert.equal(state.artifacts.length, 1);
          assert.equal(state.artifacts[0].hash, artifact.hash);
          const reviews = state.runs.filter(item => item.role === 'review');
          assert.deepEqual(reviews.map(item => item.profileId), task.reviewerIds);
          assert(reviews.every(item => item.workspacePath === snapshot.snapshotPath && item.status === 'queued'));
          assert.deepEqual(state.commands.filter(c => c.kind === 'enqueue_review').map(c => c.id), task.reviewerIds.map(id => `review:${run.id}:${id}`));
          const ids = reviews.map(item => item.id);
          if (initialIds) assert.deepEqual(ids, initialIds);
          initialIds = ids;
        } finally { await reopened.app.close(); }
      }
    } finally { await f.cleanup(); }
  });
}

test('queueBlocks explains current claim failures and skip-review ends only the selected queued review', async () => {
  let available = false;
  const sent: string[] = [];
  const runtime: RuntimeAdapter = { supports: () => available, async submit(run) {
    sent.push(run.id); return { status: 'succeeded', evidence: 'Fixture exit.', review: { verdict: 'pass', text: 'Reviewed.' } };
  }, async cancel() {} };
  const f = await fixture({ antigravity: runtime });
  try {
    const { task, artifact, snapshot } = await legacyHandoff(f);
    for (const id of task.reviewerIds) {
      const p = f.core.getProfile(id);
      f.core.saveProfile({ ...p, expectedVersion: p.version, enabled: true });
    }
    f.core.enqueueMissingReviews(artifact, snapshot.snapshotPath);
    const [first, second] = f.core.snapshot().runs.filter(run => run.role === 'review');
    const blocks = async () => (await f.app.inject({ url: '/api/state', headers: f.headers })).json().queueBlocks;
    let reasons = await blocks();
    assert.deepEqual(Object.keys(reasons).sort(), [first.id, second.id].sort());
    assert.equal(reasons[first.id].code, 'provider_unavailable');
    assert.equal(typeof reasons[first.id].message, 'string');
    available = true;
    assert.equal((await blocks())[second.id], undefined);
    f.core.setPaused(true);
    assert.equal((await blocks())[second.id].code, 'paused');
    f.core.setPaused(false);
    const p = f.core.getProfile(first.profileId);
    f.core.saveProfile({ ...p, expectedVersion: p.version, enabled: false });
    assert.equal((await blocks())[first.id].code, 'profile_disabled');
    const input = { version: f.core.getTask(task.id).version, artifactId: artifact.id, profileId: first.profileId, reason: '已人工核对第一位' };
    const url = `/api/tasks/${task.id}/skip-review`;
    assert.equal((await f.post(url, { ...input, artifactId: 'previous' })).json().code, 'STALE_ARTIFACT');
    assert.equal((await f.post(url, { ...input, version: input.version - 1 })).json().code, 'STALE_VERSION');
    assert.equal(f.core.getRun(first.id).status, 'queued');
    const result = await f.post(url, input);
    assert.equal(result.statusCode, 200);
    assert.equal(result.json().text, input.reason);
    assert.equal(result.json().skipped, true);
    assert.equal(f.core.getRun(first.id).status, 'stopped');
    assert.equal(f.core.snapshot().commands.find(c => c.runId === first.id)?.status, 'cancelled');
    assert.equal(f.core.getRun(second.id).status, 'queued');
    assert.deepEqual(await blocks(), {});
    f.scheduler.kick(); await f.scheduler.idle();
    assert.deepEqual(sent, [second.id]);
    assert.equal(f.core.getTask(task.id).status, 'awaiting_acceptance');
  } finally { await f.cleanup(); }
});

test('queueBlocks distinguishes a legacy frozen queue from a cancellation', async () => {
  const f = await fixture();
  try {
    const { task, reviewRuns } = await legacyVerdictFreeze(f);
    const blocks = async () => (await f.app.inject({ url: '/api/state', headers: f.headers })).json().queueBlocks;
    assert.equal((await blocks())[reviewRuns[1].id].code, 'task_frozen');
    const store = new Store(join(f.dataDir, 'workbench.sqlite'));
    try { store.put('tasks', { ...task, cancelRequested: true, freezeReason: 'stop' }); }
    finally { store.close(); }
    assert.equal((await blocks())[reviewRuns[1].id].code, 'cancel_requested');
  } finally { await f.cleanup(); }
});

test('re-enabling a reviewer fills only outstanding work, and a damaged snapshot cannot dispatch', async () => {
  const f = await fixture();
  try {
    const { task, artifact, snapshot } = await legacyHandoff(f);
    const [skip, resume] = task.reviewerIds;
    f.core.skipReview({ taskId: task.id, profileId: skip, artifactId: artifact.id, reason: '人工检查', expectedVersion: f.core.getTask(task.id).version });
    const profile = f.core.getProfile(resume);
    const changed = await f.post('/api/profiles', { id: resume, name: profile.name, role: profile.role, provider: profile.provider,
      expectedVersion: profile.version, enabled: true });
    assert.equal(changed.statusCode, 200);
    await f.scheduler.idle();
    assert.deepEqual(f.core.snapshot().runs.filter(r => r.role === 'review').map(r => r.profileId), [resume]);
    await rm(snapshot.diffPath, { force: true }).catch(async () => { await chmod(snapshot.diffPath, 0o600); await rm(snapshot.diffPath); });
    await f.app.close();
    const reopened = await buildServer({ dataDir: f.dataDir, probe: async () => [] });
    try {
      assert.equal(reopened.core.getTask(task.id).freezeReason, 'error');
      assert.equal(reopened.core.snapshot().runs.find(r => r.role === 'review')?.status, 'stopped');
      assert.equal(reopened.core.snapshot().reviews.length, 1);
      assert(reopened.core.eventsAfter(0).some(e => e.type === 'task.blocked' && e.text.includes('复核交接失败')));
    } finally { await reopened.app.close(); }
  } finally { await f.cleanup(); }
});

test('startup reports a finished writer without a registered artifact and allows explicit rework', async () => {
  const f = await fixture();
  try {
    const project = f.core.addProject({ name: '恢复', path: f.projectPath, baseCommit: git(f.projectPath, 'rev-parse', 'HEAD') });
    const task = f.core.createTask({ requestId: 'task', projectId: project.id, title: 'note', goal: 'edit', criteria: 'review', ownerId: 'codex-implementer' });
    const run = f.core.enqueueTask({ requestId: 'start', taskId: task.id, expectedVersion: task.version, workspacePath: join(f.dataDir, 'workspaces', 'lost') });
    f.core.claimNext();
    f.core.confirmResult({ runId: run.id, status: 'succeeded', evidence: 'Original result' });
    await f.app.close();
    const reopened = await buildServer({ dataDir: f.dataDir, probe: async () => [] });
    try {
      assert.equal(reopened.core.getRun(run.id).evidence, 'Original result');
      const blocked = reopened.core.getTask(task.id);
      assert.equal(blocked.freezeReason, 'error');
      assert.equal(reopened.core.snapshot().runs.length, 1);
      assert.equal(reopened.core.reworkTask({ requestId: 'rework', taskId: task.id, expectedVersion: blocked.version }).flow, 2);
    } finally { await reopened.app.close(); }
  } finally { await f.cleanup(); }
});

test('a completed review missing its verdict stays available for manual resolution after restart', async () => {
  const f = await fixture();
  try {
    const { task, artifact, snapshot, run } = await legacyHandoff(f);
    const [reviewer, other] = task.reviewerIds;
    const profile = f.core.getProfile(reviewer);
    f.core.saveProfile({ ...profile, expectedVersion: profile.version, enabled: true });
    f.core.enqueueReview({ requestId: `review:${run.id}:${reviewer}`, taskId: task.id, profileId: reviewer, artifactId: artifact.id, workspacePath: snapshot.snapshotPath });
    const review = f.core.claimNext()!;
    f.core.confirmResult({ runId: review.id, status: 'succeeded', evidence: 'Review process ended.' });
    f.core.skipReview({ taskId: task.id, profileId: other, artifactId: artifact.id, expectedVersion: f.core.getTask(task.id).version, reason: '手动检查' });
    await f.app.close();
    const reopened = await buildServer({ dataDir: f.dataDir, probe: async () => [] });
    try {
      const blocked = reopened.core.getTask(task.id);
      assert.equal(blocked.status, 'blocked');
      assert.equal(reopened.core.snapshot().runs.length, 2);
      reopened.core.skipReview({ taskId: task.id, profileId: reviewer, artifactId: artifact.id, expectedVersion: blocked.version, reason: '已核对缺失意见' });
      assert.equal(reopened.core.getTask(task.id).status, 'awaiting_acceptance');
    } finally { await reopened.app.close(); }
  } finally { await f.cleanup(); }
});

test('a live review with no verdict leaves other reviewers and manual resolution available', async () => {
  const runtime: RuntimeAdapter = {
    supports: () => true,
    async submit(run, events) {
      events.accepted();
      if (run.profileId === 'antigravity-checker') {
        return { status: 'succeeded', evidence: 'Finished the check.', review: { verdict: 'pass', text: 'Checked.' } };
      }
      return { status: 'succeeded', evidence: 'Native work finished.' };
    },
    async cancel() {},
  };
  const f = await fixture({ codex: runtime, antigravity: runtime, 'deepseek-harness': runtime });
  try {
    const project = (await f.post('/api/projects', { name: '复核事项', path: f.projectPath })).json();
    const task = f.core.createTask({ requestId: 'manual', projectId: project.id, title: '复核资料', goal: '核对基线文件',
      criteria: '两人复核', ownerId: 'codex-implementer', reviewerIds: ['harness-reviewer', 'antigravity-checker'] });
    assert.equal((await f.post(`/api/tasks/${task.id}/start`, { requestId: 'start', version: task.version })).statusCode, 200);
    await f.scheduler.idle();
    const state = f.core.snapshot();
    const blocked = f.core.getTask(task.id);
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.frozen, false);
    assert.equal(state.reviews.length, 1);
    assert.equal(state.reviews[0].profileId, 'antigravity-checker');
    assert.equal(state.runs.filter(run => run.status === 'succeeded').length, 3);
    assert(state.events.some(event => event.type === 'review.missing_verdict'));
    const skipped = await f.post(`/api/tasks/${task.id}/skip-review`, {
      version: blocked.version, artifactId: blocked.artifactId, profileId: 'harness-reviewer', reason: '人工核对完成',
    });
    assert.equal(skipped.statusCode, 200);
    assert.equal(f.core.getTask(task.id).status, 'awaiting_acceptance');
  } finally { await f.cleanup(); }
});

for (const change of ['disable profile', 'lose capability', 'freeze task', 'close scheduler'] as const) {
  test(`review preparation does not submit after ${change}`, async () => {
    let available = true;
    let submissions = 0;
    let cancellations = 0;
    const runtime: RuntimeAdapter = {
      supports: () => available,
      async submit() { submissions++; return { status: 'succeeded', evidence: 'Fixture finished.' }; },
      async cancel() { cancellations++; },
    };
    const f = await fixture({ 'deepseek-harness': runtime });
    try {
      const { task, artifact, snapshot } = await legacyHandoff(f);
      const profile = f.core.getProfile(task.reviewerIds[0]);
      const enabled = f.core.saveProfile({ ...profile, expectedVersion: profile.version, enabled: true });
      const review = f.core.enqueueReview({ requestId: 'review', taskId: task.id, profileId: profile.id,
        artifactId: artifact.id, workspacePath: snapshot.snapshotPath });
      f.scheduler.kick();
      assert.equal(f.core.getRun(review.id).status, 'sending');
      if (change === 'disable profile') f.core.saveProfile({ ...enabled, expectedVersion: enabled.version, enabled: false });
      if (change === 'lose capability') available = false;
      if (change === 'freeze task') f.core.blockTask(task.id, 'Fixture froze the task during verification.');
      if (change === 'close scheduler') {
        const closing = f.scheduler.close();
        assert.equal(f.core.getRun(review.id).status, 'stopped');
        await closing;
      }
      await f.scheduler.idle();
      assert.equal(submissions, 0);
      assert.equal(cancellations, 0);
      assert.equal(f.core.getRun(review.id).status, 'stopped');
      assert.match(f.core.getRun(review.id).evidence!, /before dispatch/);
      assert.equal(f.core.snapshot().commands.find(c => c.runId === review.id)?.status, 'cancelled');
      assert.equal(f.core.snapshot().reviews.length, 0);
    } finally { await f.cleanup(); }
  });
}

test('global stop counts task groups and includes queued runs stopped immediately and unverified retries after restart', async () => {
  const f = await fixture();
  try {
    const { task, artifact, snapshot } = await legacyHandoff(f);
    for (const id of task.reviewerIds) {
      const profile = f.core.getProfile(id);
      f.core.saveProfile({ ...profile, enabled: true, expectedVersion: profile.version });
    }
    f.core.enqueueMissingReviews(artifact, snapshot.snapshotPath);
    const sending = f.core.claimNext()!;
    const queued = f.core.snapshot().runs.find(run => run.status === 'queued')!;
    const stopState = async () => (await f.app.inject({ url: '/api/state', headers: f.headers })).json().stopAll;
    await f.post('/api/control/pause', { paused: true });
    assert.deepEqual(await stopState(), { intentActive: false, retryableTasks: 1, retryableRuns: 2 });
    const first = await f.post('/api/control/stop-all', {});
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().affectedRuns, 2);
    assert.deepEqual(first.json().groups, [[f.core.getRun(sending.id)]]);
    assert.equal(f.core.getRun(queued.id).status, 'stopped');
    assert.deepEqual(await stopState(), { intentActive: true, retryableTasks: 1, retryableRuns: 1 });
    await f.app.close();

    const server = await buildServer({ dataDir: f.dataDir, probe: async () => [] });
    try {
      const headers = await pairHeaders(server);
      const post = (url: string, payload: Record<string, unknown>) => server.app.inject({ method: 'POST', url, headers, payload });
      const state = async () => (await server.app.inject({ url: '/api/state', headers })).json().stopAll;
      assert.equal(server.core.getRun(sending.id).status, 'unverified');
      assert.deepEqual(await state(), { intentActive: true, retryableTasks: 1, retryableRuns: 1 });
      const retry = await post('/api/control/stop-all', {});
      assert.deepEqual(retry.json(), { groups: [[server.core.getRun(sending.id)]], affectedRuns: 1 });
      const reconciled = await post(`/api/runs/${sending.id}/reconcile`, { status: 'stopped', evidence: 'Checked original tool exit.' });
      assert.equal(reconciled.statusCode, 200);
      assert.deepEqual(await state(), { intentActive: true, retryableTasks: 0, retryableRuns: 0 });
      assert.deepEqual((await post('/api/control/stop-all', {})).json(), { groups: [[]], affectedRuns: 0 });
      await post('/api/control/pause', { paused: false });
      assert.deepEqual(await state(), { intentActive: false, retryableTasks: 0, retryableRuns: 0 });
    } finally { await server.app.close(); }
  } finally { await f.cleanup(); }
});

test('retrying global stop after artifact capture preserves the review until resume', async () => {
  const f = await fixture();
  const stopState = async () => (await f.app.inject({ url: '/api/state', headers: f.headers })).json().stopAll;
  let reviews = 0;
  const runtime: RuntimeAdapter = {
    supports: () => true,
    async submit(run, callbacks) {
      callbacks.accepted();
      if (run.role === 'implement') return { status: 'succeeded', evidence: 'Fixture finished.' };
      reviews++;
      return { status: 'succeeded', evidence: 'Review finished.', review: { verdict: 'pass', text: 'Checked.' } };
    },
    async cancel() { assert.fail('Terminal writer must not be cancelled.'); },
  };
  const scheduler: Scheduler = new Scheduler(f.core, f.dataDir, { codex: runtime, 'deepseek-harness': runtime }, {
    capture: async input => {
      assert.deepEqual(await stopState(), { intentActive: false, retryableTasks: 1, retryableRuns: 1 });
      const first = await f.post('/api/control/stop-all', {});
      assert.equal(first.statusCode, 200);
      assert.equal(first.json().affectedRuns, 1);
      return captureArtifact(input);
    },
  });
  try {
    const project = f.core.addProject({ name: '项目', path: f.projectPath, baseCommit: git(f.projectPath, 'rev-parse', 'HEAD') });
    const task = f.core.createTask({ requestId: 'create', projectId: project.id, title: 'task', goal: 'goal', criteria: 'review', ownerId: 'codex-implementer', reviewerIds: ['harness-reviewer'] });
    f.core.enqueueTask({ requestId: 'start', taskId: task.id, expectedVersion: task.version, workspacePath: join(f.dataDir, 'workspaces', 'capture') });
    const other = f.core.createTask({ requestId: 'other', projectId: project.id, title: 'other', goal: 'goal', criteria: 'review', ownerId: 'codex-implementer' });
    const stopped = f.core.enqueueTask({ requestId: 'other-start', taskId: other.id, expectedVersion: other.version, workspacePath: join(f.dataDir, 'workspaces', 'other') });
    assert.deepEqual(await stopState(), { intentActive: false, retryableTasks: 2, retryableRuns: 2 });
    scheduler.kick(); await scheduler.idle();
    assert.equal(f.core.snapshot().artifacts.length, 1);
    assert.equal(f.core.getRun(stopped.id).status, 'stopped');
    assert.equal(f.core.snapshot().runs.at(-1)?.status, 'queued');
    assert.deepEqual(await stopState(), { intentActive: true, retryableTasks: 0, retryableRuns: 0 });
    const retry = await f.post('/api/control/stop-all', {});
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.json().affectedRuns, 0);
    assert.equal(f.core.snapshot().runs.at(-1)?.status, 'queued');
    assert.equal(reviews, 0);
    f.core.setPaused(false);
    assert.deepEqual(await stopState(), { intentActive: false, retryableTasks: 1, retryableRuns: 1 });
    scheduler.kick(); await scheduler.idle();
    assert.equal(reviews, 1);
    assert.equal(f.core.getTask(task.id).status, 'awaiting_acceptance');
  } finally { await scheduler.close(); await f.cleanup(); }
});

test('HTTP errors use the same code and message envelope with or without the built UI', async () => {
  const root = await mkdtemp(join(tmpdir(), 'acw-errors-'));
  const webDir = join(root, 'web');
  try {
    for (const built of [false, true]) {
      if (built) { await mkdir(webDir); await writeFile(join(webDir, 'index.html'), '<!doctype html><title>Fixture</title>'); }
      let probed = false;
      const server = await buildServer({ dataDir: join(root, 'data'), webDir, probe: async () => {
        if (probed) throw new Error('Private diagnostic');
        probed = true; return [];
      } });
      try {
        const headers = await pairHeaders(server);
        const check = (response: { statusCode: number; json(): Record<string, unknown> }, status: number, code: string) => {
          assert.equal(response.statusCode, status);
          const body = response.json();
          assert.deepEqual(Object.keys(body).sort(), ['code', 'error']);
          assert.equal(body.code, code);
          assert.equal(typeof body.error, 'string');
        };
        check(await server.app.inject({ url: '/api/nonexistent', headers }), 404, 'NOT_FOUND');
        check(await server.app.inject({ url: '/api/state', headers: { host } }), 401, 'UNAUTHENTICATED');
        check(await server.app.inject({ url: '/api/events?after=invalid', headers }), 400, 'INVALID_CURSOR');
        check(await server.app.inject({ url: '/api/artifacts/%zz/file', headers }), 400, 'FST_ERR_BAD_URL');
        check(await server.app.inject({ method: 'POST', url: '/api/control/pause', headers: { ...headers, 'content-type': 'text/plain' }, payload: 'hi' }), 415, 'INVALID_CONTENT_TYPE');
        const failed = await server.app.inject({ method: 'POST', url: '/api/connections/probe', headers, payload: {} });
        check(failed, 500, 'INTERNAL_ERROR');
        assert.doesNotMatch(failed.body, /Private diagnostic/);
        if (!built) check(await server.app.inject({ url: '/', headers }), 503, 'WEB_NOT_BUILT');
        else assert.equal((await server.app.inject({ url: '/client-route', headers: { ...headers, accept: 'text/html' } })).statusCode, 200);
      } finally { await server.app.close(); }
    }
  } finally { await removeFixture(root); }
});

test('SPA fallback serves HTML navigations and reports missing resources and write routes as JSON errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'acw-navigation-'));
  const webDir = join(root, 'web');
  await mkdir(join(webDir, 'assets'), { recursive: true });
  const html = '<!doctype html><title>Fixture SPA</title>';
  await writeFile(join(webDir, 'index.html'), html);
  await writeFile(join(webDir, 'assets', 'app.js'), '/* existing asset */');
  const server = await buildServer({ dataDir: join(root, 'data'), webDir, probe: async () => [] });
  try {
    const headers = { host, accept: 'text/html,application/xhtml+xml;q=0.8,*/*;q=0.7', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    const navigation = await server.app.inject({ url: '/client-route/child?from=app.js', headers });
    assert.equal(navigation.statusCode, 200);
    assert.equal(navigation.body, html);
    assert.equal((await server.app.inject({ url: '/assets/app.js', headers: { host } })).body, '/* existing asset */');
    const missing = (response: { statusCode: number; json(): { error: string; code: string } }) => {
      assert.equal(response.statusCode, 404);
      assert.deepEqual(Object.keys(response.json()).sort(), ['code', 'error']);
      assert.equal(response.json().code, 'NOT_FOUND');
      assert.equal(typeof response.json().error, 'string');
    };
    for (const url of ['/assets/bundle-not-present.js', '/assets/absent', '/missing.css?v=3', '/favicon.ico', '/api/unknown']) {
      missing(await server.app.inject({ url, headers }));
    }
    for (const accept of ['', '*/*', 'application/json', 'text/html;q=0, */*;q=1']) {
      missing(await server.app.inject({ url: '/retired-route', headers: { host, accept } }));
    }
    missing(await server.app.inject({ url: '/retired-route', headers: { ...headers, 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' } }));
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      missing(await server.app.inject({ method, url: '/retired-route', headers, payload: {} }));
    }
    missing(await server.app.inject({ method: 'POST', url: '/retired-route', headers }));
  } finally { await server.app.close(); await removeFixture(root); }
});

test('requests received during server close get a structured 503', async () => {
  const root = await mkdtemp(join(tmpdir(), 'acw-closing-'));
  const port = await freePort();
  const server = await buildServer({ dataDir: root, port, probe: async () => [] });
  let entered!: () => void;
  let release!: () => void;
  const draining = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  server.app.addHook('preClose', async () => { entered(); await gate; });
  try {
    await server.app.listen({ host: '127.0.0.1', port });
    const headers = await pairHeaders(server, `127.0.0.1:${port}`);
    const closing = server.app.close();
    await draining;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { authorization: headers.authorization } });
      assert.equal(response.status, 503);
      const body = await response.json();
      assert.deepEqual(Object.keys(body).sort(), ['code', 'error']);
      assert.equal(body.code, 'SERVER_CLOSING');
    } finally { release(); await closing; }
  } finally { release(); await server.app.close(); await removeFixture(root); }
});

test('API protects session bootstrap, Host, Origin, CSRF and malformed tokens', async () => {
  const f = await fixture();
  try {
    const response = await f.app.inject({ method: 'GET', url: '/api/state', headers: { host } });
    assert.equal(response.statusCode, 401);
    for (const headers of [{ host: 'evil.example:3210' }, { host, origin: 'https://evil.example' }, { host, 'sec-fetch-site': 'cross-site' }]) {
      assert.equal((await f.app.inject({ method: 'GET', url: '/api/session', headers })).statusCode, 403);
    }
    const malformedToken = await f.app.inject({ method: 'GET', url: '/api/state', headers: { host, authorization: `Bearer ${'你'.repeat(64)}` } });
    assert.equal(malformedToken.statusCode, 401);
    const malformedCsrf = await f.app.inject({ method: 'POST', url: '/api/control/pause', headers: { ...f.headers, 'x-csrf-token': '你'.repeat(64) }, payload: { paused: true } });
    assert.equal(malformedCsrf.statusCode, 403);
    const noOrigin = await f.app.inject({ method: 'POST', url: '/api/control/pause', headers: { host, authorization: f.headers.authorization, 'x-csrf-token': f.headers['x-csrf-token'] }, payload: { paused: true } });
    assert.equal(noOrigin.statusCode, 403);
    assert.equal((await f.post('/api/control/pause', { paused: true, actor: 'agent' })).statusCode, 400);
    assert.equal((await f.post('/api/control/pause', { paused: true })).statusCode, 200);
    assert.equal(f.core.snapshot().paused, true);
  } finally { await f.cleanup(); }
});

test('comment, profile and rule request IDs replay original results across retries, edits and restart', async () => {
  const f = await fixture();
  try {
    const project = (await f.post('/api/projects', { name: '幂等性', path: f.projectPath })).json();
    const task = f.core.createTask({ requestId: 'task', projectId: project.id, title: 'task', goal: 'goal', criteria: 'done', ownerId: 'codex-implementer' });
    const commentUrl = `/api/tasks/${task.id}/comment`;
    const profile = { requestId: 'profile.create:01', name: '复核', role: 'reviewer', provider: 'codex' };
    const rule = { requestId: 'rule.create-1', kind: 'rule', scope: 'global', content: '先复核', confirmed: true };
    const attempts: { url: string; input: Record<string, unknown>; changed: Record<string, unknown>; original: unknown }[] = [];
    async function write(url: string, input: Record<string, unknown>, changed: Record<string, unknown>) {
      const [first, retry] = await Promise.all([f.post(url, input), f.post(url, input)]);
      assert.equal(first.statusCode, 200);
      assert.deepEqual(retry.json(), first.json());
      attempts.push({ url, input, changed, original: first.json() });
      return first.json();
    }
    const saved = await write('/api/profiles', profile, { name: '另一个' });
    await write('/api/profiles', { ...profile, id: saved.id, requestId: 'profile.edit', expectedVersion: 1, enabled: false }, { enabled: true });
    const revision = await write('/api/rules', rule, { content: '其他' });
    await write('/api/rules', { ...rule, id: revision.id, requestId: 'rule.edit', expectedVersion: 1, content: '再复核' }, { content: '修改' });
    await write(commentUrl, { requestId: 'comment.01', text: '讨论一次' }, { text: '其他' });
    const collision = await f.post(commentUrl, { requestId: profile.requestId, text: '跨操作' });
    assert.equal(collision.statusCode, 409);
    assert.equal(collision.json().code, 'REQUEST_CONFLICT');
    for (const id of [null, '', 'bad id', ' padded ', 'x'.repeat(121)]) {
      const response = await f.post(commentUrl, { requestId: id, text: '无效编号' });
      assert.equal(response.statusCode, 400);
      assert.equal(response.json().code, 'INVALID_INPUT');
    }
    for (let i = 0; i < 2; i++) assert.equal((await f.post(commentUrl, { text: '独立讨论' })).statusCode, 200);
    await f.app.close();
    const reopened = await buildServer({ dataDir: f.dataDir, probe: async () => [] });
    try {
      const headers = await pairHeaders(reopened);
      for (const { url, input, changed, original } of attempts) {
        const post = (payload: Record<string, unknown>) => reopened.app.inject({ method: 'POST', url, headers, payload });
        assert.deepEqual((await post(input)).json(), original);
        const conflict = await post({ ...input, ...changed });
        assert.equal(conflict.statusCode, 409);
        assert.equal(conflict.json().code, 'REQUEST_CONFLICT');
      }
      const state = reopened.core.snapshot();
      assert.equal(state.profiles.filter(p => p.id === saved.id)[0].version, 2);
      assert.equal(state.profiles.length, 4);
      assert.deepEqual(state.rules.map(r => r.version), [1, 2]);
      assert.deepEqual(state.events.filter(e => e.type === 'task.comment').map(e => e.text), ['讨论一次', '独立讨论', '独立讨论']);
    } finally { await reopened.app.close(); }
  } finally { await f.cleanup(); }
});

test('real provider start fails closed without creating an execution; duplicate task and stale rules are rejected', async () => {
  const f = await fixture();
  try {
    const project = (await f.post('/api/projects', { name: '测试项目', path: f.projectPath })).json();
    assert.ok(project.id);
    const payload = { requestId: 'create-task-1', projectId: project.id, title: '新增文档', goal: '写出结果', criteria: '文件存在', ownerId: 'codex-implementer', reviewerIds: ['harness-reviewer'] };
    const first = await f.post('/api/tasks', payload);
    assert.equal(first.statusCode, 200);
    assert.equal((await f.post('/api/tasks', payload)).json().id, first.json().id);
    assert.equal((await f.post('/api/tasks', { ...payload, title: 'changed' })).statusCode, 409);
    const task = first.json();
    const start = await f.post(`/api/tasks/${task.id}/start`, { requestId: 'start-1', version: task.version });
    assert.equal(start.statusCode, 409);
    assert.equal(start.json().code, 'PROVIDER_UNVERIFIED');
    assert.equal(f.core.snapshot().runs.length, 0);
    const rule = (await f.post('/api/rules', { scope: 'project', projectId: project.id, kind: 'rule', content: '使用中文', confirmed: true })).json();
    assert.equal((await f.post('/api/rules', { id: rule.id, expectedVersion: 0, scope: 'project', projectId: project.id, kind: 'rule', content: 'Use English', confirmed: true })).statusCode, 400);
    assert.equal((await f.post('/api/rules', { id: rule.id, expectedVersion: rule.version, scope: 'project', projectId: project.id, kind: 'rule', content: '先写结论', confirmed: true })).statusCode, 200);
    assert.equal((await f.post('/api/rules', { id: rule.id, expectedVersion: rule.version, scope: 'project', projectId: project.id, kind: 'rule', content: 'stale', confirmed: true })).statusCode, 409);
  } finally { await f.cleanup(); }
});

test('injected fixture executes actual worktree, captures fixed artifacts, two reviews and versioned user acceptance', async () => {
  const seen: string[] = [];
  const runner: RuntimeAdapter = {
    supports: () => true,
    async submit(run, events) {
      seen.push(run.role);
      events.accepted(`fixture-session-${run.id}`);
      if (run.role === 'implement') {
        await writeFile(join(run.workspacePath, 'result.txt'), '可检查的成果\n');
        return { status: 'succeeded', evidence: 'Fixture returned a normal end after writing result.txt.', summary: '写入成果文件。' };
      }
      assert.equal(await readFile(join(run.workspacePath, 'result.txt'), 'utf8'), '可检查的成果\n');
      return { status: 'succeeded', evidence: 'Fixture reviewer returned a normal end.', review: { verdict: 'pass', text: '已核对固定版本文件。' } };
    },
    async cancel() {},
  };
  const f = await fixture({ codex: runner, antigravity: runner, 'deepseek-harness': runner });
  try {
    const project = (await f.post('/api/projects', { name: '端到端夹具', path: f.projectPath })).json();
    const task = (await f.post('/api/tasks', { requestId: 'fixture-task', projectId: project.id, title: '生成固定成果', goal: '写入 result.txt', criteria: '文件内容可读并经复核', ownerId: 'codex-implementer', reviewerIds: ['harness-reviewer', 'antigravity-checker'] })).json();
    assert.equal((await f.post(`/api/tasks/${task.id}/start`, { requestId: 'fixture-start', version: task.version })).statusCode, 200);
    await f.scheduler.idle();
    const state = f.core.snapshot();
    const finished = f.core.getTask(task.id);
    assert.deepEqual(seen, ['implement', 'review', 'review']);
    assert.equal(finished.status, 'awaiting_acceptance', JSON.stringify(state.events));
    assert.equal(state.artifacts.length, 1); assert.equal(state.reviews.length, 2);
    assert.equal(git(f.projectPath, 'status', '--porcelain'), '');
    const downloaded = await f.app.inject({ method: 'GET', url: `/api/artifacts/${finished.artifactId}/file?path=result.txt`, headers: f.headers });
    assert.equal(downloaded.statusCode, 200); assert.equal(downloaded.body, '可检查的成果\n');
    const stale = await f.post(`/api/tasks/${task.id}/accept`, { requestId: 'bad-accept', version: task.version, artifactId: finished.artifactId });
    assert.equal(stale.statusCode, 409);
    const accepted = await f.post(`/api/tasks/${task.id}/accept`, { requestId: 'good-accept', version: finished.version, artifactId: finished.artifactId, comment: '用户确认当前成果。' });
    assert.equal(accepted.statusCode, 200, accepted.body);
    assert.equal(f.core.getTask(task.id).status, 'completed');
    const branch = git(f.projectPath, 'rev-parse', 'HEAD');
    assert.equal(branch, project.baseCommit, 'acceptance must not merge or commit project changes');
  } finally { await f.cleanup(); }
});

test('data directories cannot overlap agent projects; durable user changes survive service restart', async () => {
  const f = await fixture();
  let reopened: Awaited<ReturnType<typeof buildServer>> | undefined;
  let overlap: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    await f.post('/api/control/pause', { paused: true });
    await f.app.close();
    reopened = await buildServer({ dataDir: join(f.root, 'data'), probe: async () => [] });
    assert.equal(reopened.core.snapshot().paused, true);
    await reopened.app.close(); reopened = undefined;
    overlap = await buildServer({ dataDir: join(f.projectPath, '..app-data'), probe: async () => [] });
    const response = await overlap.app.inject({ method: 'POST', url: '/api/projects', headers: await pairHeaders(overlap), payload: { name: '拒绝重叠', path: f.projectPath } });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().code, 'DATA_DIRECTORY_OVERLAP');
  } finally {
    await reopened?.app.close().catch(() => undefined);
    await overlap?.app.close().catch(() => undefined);
    await removeFixture(f.root);
  }
});

test('duplicate native questions and approvals share pending answers and replay the recorded answer', async () => {
  let questionReady!: () => void; let approvalReady!: () => void;
  const questionPending = new Promise<void>(resolve => { questionReady = resolve; });
  const approvalPending = new Promise<void>(resolve => { approvalReady = resolve; });
  const runner: RuntimeAdapter = {
    supports: () => true,
    async submit(run, callbacks) {
      callbacks.accepted('fixture-question-session');
      const question = { nativeId: 'same-question', prompt: '使用什么标题？' };
      const a = callbacks.question(question); const b = callbacks.question(question);
      assert.equal(a, b); questionReady();
      assert.deepEqual(await Promise.all([a, b]), ['标题', '标题']);
      assert.equal(await callbacks.question(question), '标题');
      const approval = { nativeId: 'same-approval', kind: 'file', prompt: '允许写入本任务文件？', options: ['allow-once', 'deny'] };
      const c = callbacks.approval(approval); const d = callbacks.approval(approval);
      assert.equal(c, d); approvalReady();
      assert.deepEqual(await Promise.all([c, d]), ['allow-once', 'allow-once']);
      assert.equal(await callbacks.approval(approval), 'allow-once');
      await writeFile(join(run.workspacePath, 'answer.txt'), '标题\n');
      return { status: 'succeeded', evidence: 'Fixture normal end after user answers.' };
    },
    async cancel() {},
  };
  const f = await fixture({ codex: runner });
  try {
    const project = (await f.post('/api/projects', { name: '问题回传', path: f.projectPath })).json();
    const task = (await f.post('/api/tasks', { requestId: 'question-task', projectId: project.id, title: '询问后执行', goal: '生成标题', criteria: '用户确认', ownerId: 'codex-implementer' })).json();
    await f.post(`/api/tasks/${task.id}/start`, { requestId: 'question-start', version: task.version });
    await questionPending;
    const question = f.core.snapshot().questions[0];
    assert.equal((await f.post(`/api/questions/${question.id}/respond`, { answer: '标题' })).statusCode, 200);
    await approvalPending;
    const approval = f.core.snapshot().approvals[0];
    assert.equal((await f.post(`/api/approvals/${approval.id}/respond`, { answer: 'invented-option' })).statusCode, 400);
    assert.equal((await f.post(`/api/approvals/${approval.id}/respond`, { answer: 'allow-once' })).statusCode, 200);
    await f.scheduler.idle();
    assert.equal(f.core.snapshot().questions.length, 1); assert.equal(f.core.snapshot().approvals.length, 1);
    assert.equal(f.core.getTask(task.id).status, 'awaiting_acceptance');
  } finally { await f.cleanup(); }
});

test('late artifact finalization failure cannot freeze a newer user-confirmed flow', async () => {
  const f = await fixture();
  let captureReached!: () => void; let releaseCapture!: () => void;
  const captureStarted = new Promise<void>(resolve => { captureReached = resolve; });
  const release = new Promise<void>(resolve => { releaseCapture = resolve; });
  const runner: RuntimeAdapter = { supports: () => true, async submit(run, callbacks) {
    callbacks.accepted('fixture-late-session');
    await writeFile(join(run.workspacePath, 'output.txt'), 'complete\n');
    return { status: 'succeeded', evidence: 'Fixture normal end.' };
  }, async cancel() {} };
  const scheduler = new Scheduler(f.core, f.dataDir, { codex: runner }, { capture: async () => { captureReached(); await release; throw new Error('Delayed old artifact failure.'); } });
  try {
    const project = (await f.post('/api/projects', { name: '迟到成果', path: f.projectPath })).json();
    const task = f.core.createTask({ requestId: 'late-task', projectId: project.id, title: '旧流程', goal: '生成成果', criteria: '文件存在', ownerId: 'codex-implementer' });
    f.core.enqueueTask({ requestId: 'late-start', taskId: task.id, expectedVersion: task.version, workspacePath: join(f.dataDir, 'workspaces', 'late-fixture') });
    scheduler.kick(); await captureStarted;
    const newer = f.core.reworkTask({ requestId: 'new-flow', taskId: task.id, expectedVersion: f.core.getTask(task.id).version, goal: '新目标' });
    releaseCapture(); await scheduler.idle();
    assert.equal(f.core.getTask(task.id).flow, newer.flow);
    assert.equal(f.core.getTask(task.id).status, 'pending');
    assert.equal(f.core.getTask(task.id).frozen, false);
  } finally { releaseCapture(); await scheduler.close(); await f.cleanup(); }
});

test('a second process lease is refused before it can recover or mutate live state', async () => {
  const f = await fixture();
  try {
    const project = f.core.addProject({ name: '活跃任务', path: f.projectPath, baseCommit: git(f.projectPath, 'rev-parse', 'HEAD') });
    const task = f.core.createTask({ requestId: 'lease-task', projectId: project.id, title: '活动执行', goal: '验证互斥', criteria: '不被另一个进程恢复', ownerId: 'codex-implementer' });
    const run = f.core.enqueueTask({ requestId: 'lease-start', taskId: task.id, expectedVersion: task.version, workspacePath: join(f.dataDir, 'workspaces', 'lease-fixture') });
    f.core.claimNext();
    await assert.rejects(buildServer({ dataDir: f.dataDir, port: 3211, probe: async () => [] }), (error: unknown) => (error as { code: string }).code === 'INSTANCE_RUNNING');
    assert.equal(f.core.getRun(run.id).status, 'sending');
    assert.equal(f.core.getTask(task.id).frozen, false);
    await f.app.close();
    const reopened = await buildServer({ dataDir: f.dataDir, probe: async () => [] });
    assert.equal(reopened.core.getRun(run.id).status, 'unverified');
    assert.equal(reopened.core.getTask(task.id).frozen, true);
    await reopened.app.close();
  } finally { await removeFixture(f.root); }
});

test('re-enabling an employee resumes its queued work without requiring an unrelated action', async () => {
  const runner: RuntimeAdapter = { supports: () => true, async submit(run, events) {
    events.accepted('fixture-enabled-session'); await writeFile(join(run.workspacePath, 'result.txt'), 'resumed\n');
    return { status: 'succeeded', evidence: 'Fixture normal end after profile enabled.' };
  }, async cancel() {} };
  const f = await fixture({ codex: runner });
  try {
    const project = (await f.post('/api/projects', { name: '排队任务', path: f.projectPath })).json();
    const task = f.core.createTask({ requestId: 'disabled-task', projectId: project.id, title: '恢复员工', goal: '执行排队任务', criteria: '生成结果', ownerId: 'codex-implementer' });
    f.core.enqueueTask({ requestId: 'disabled-start', taskId: task.id, expectedVersion: task.version, workspacePath: join(f.dataDir, 'workspaces', 'disabled-fixture') });
    const initial = f.core.getProfile('codex-implementer');
    const disabled = f.core.saveProfile({ ...initial, expectedVersion: initial.version, enabled: false });
    f.scheduler.kick(); await f.scheduler.idle();
    assert.equal(f.core.snapshot().runs[0].status, 'queued');
    const enabled = await f.post('/api/profiles', { id: disabled.id, name: disabled.name, role: disabled.role, provider: disabled.provider, instructions: disabled.instructions, enabled: true, expectedVersion: disabled.version });
    assert.equal(enabled.statusCode, 200);
    await f.scheduler.idle();
    assert.equal(f.core.getTask(task.id).status, 'awaiting_acceptance');
  } finally { await f.cleanup(); }
});

test('state returns the final durable event sequence of each snapshot', async () => {
  const f = await fixture();
  try {
    const state = async () => (await f.app.inject({ url: '/api/state', headers: f.headers })).json();
    assert.equal((await state()).lastEventSeq, 0);
    const project = (await f.post('/api/projects', { name: '事件序号', path: f.projectPath })).json();
    const task = f.core.createTask({ requestId: 'cursor', projectId: project.id, title: '快照', goal: '目标', criteria: '条件', ownerId: 'codex-implementer' });
    const before = await state();
    const after = f.core.comment(task.id, '新事件');
    const next = await state();
    assert.equal(before.lastEventSeq, before.events.at(-1).seq);
    assert.equal(next.lastEventSeq, after.seq);
    assert.deepEqual(f.core.eventsAfter(before.lastEventSeq).map(event => event.id), [after.id]);
  } finally { await f.cleanup(); }
});

test('global writes notify connected SSE readers without consuming a task event sequence', { timeout: 15_000 }, async () => {
  const port = await freePort();
  const f = await fixture(undefined, port);
  const abort = new AbortController();
  try {
    await f.app.listen({ host: '127.0.0.1', port });
    const stream = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { authorization: f.headers.authorization },
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8_000)]) });
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    async function frame(): Promise<string> {
      while (!buffer.includes('\n\n')) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      const end = buffer.indexOf('\n\n');
      const value = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      return value;
    }
    assert.equal(await frame(), ': connected');
    const globalWrite = async (url: string, body: Record<string, unknown>) => {
      const response = await f.post(url, body);
      assert.equal(response.statusCode, 200);
      assert.equal(await frame(), 'event: change\ndata: {"global":true}');
      return response.json();
    };
    const project = await globalWrite('/api/projects', { name: '项目', path: f.projectPath });
    const profile = { name: '复核', role: 'reviewer', provider: 'codex' };
    const saved = await globalWrite('/api/profiles', profile);
    await globalWrite('/api/profiles', { ...profile, id: saved.id, expectedVersion: saved.version, enabled: false });
    const rule = { scope: 'global', kind: 'rule', content: '第一版', confirmed: true };
    const revision = await globalWrite('/api/rules', rule);
    await globalWrite('/api/rules', { ...rule, id: revision.id, expectedVersion: revision.version, content: '第二版' });
    await globalWrite('/api/control/pause', { paused: true });
    await globalWrite('/api/control/pause', { paused: false });
    await globalWrite('/api/control/pause', { paused: true });
    assert.deepEqual(await globalWrite('/api/control/stop-all', {}), { groups: [], affectedRuns: 0 });
    assert.deepEqual(f.core.snapshot().stopAll, { intentActive: true, retryableTasks: 0, retryableRuns: 0 });
    assert.deepEqual(f.core.eventsAfter(0), []);
    const task = f.core.createTask({ requestId: 'stream', projectId: project.id, title: 'task', goal: 'goal', criteria: 'done', ownerId: 'codex-implementer' });
    const change = await frame();
    assert.match(change, /^id: 1\nevent: change\n/);
    assert.equal(JSON.parse(change.split('\ndata: ')[1]).taskId, task.id);
  } finally { abort.abort(); await f.cleanup(); }
});

test('SSE resumes after a persisted sequence and active streams close with the server', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'acw-sse-'));
  const port = await freePort();
  const server = await buildServer({ dataDir: root, port, probe: async () => [] });
  const abort = new AbortController();
  let closed = false;
  try {
    const project = server.core.addProject({ name: '事件恢复', path: join(root, 'source'), baseCommit: 'a'.repeat(40) });
    const task = server.core.createTask({ requestId: 'sse-task', projectId: project.id, title: '记录事件', goal: '恢复进度', criteria: '不重复事件', ownerId: 'codex-implementer' });
    const previous = server.core.eventsAfter(0).at(-1)!;
    const next = server.core.comment(task.id, '下一条持久事件');
    await server.app.listen({ host: '127.0.0.1', port });
    const auth = await pairHeaders(server, `127.0.0.1:${port}`);
    const response = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { authorization: auth.authorization, 'Last-Event-ID': String(previous.seq) }, signal: abort.signal });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader(); const decoder = new TextDecoder(); let data = '';
    while (!data.includes('event: change')) {
      const chunk = await reader.read(); assert.equal(chunk.done, false); data += decoder.decode(chunk.value);
    }
    assert.match(data, new RegExp(`^id: ${next.seq}$`, 'm'));
    assert.doesNotMatch(data, new RegExp(`^id: ${previous.seq}$`, 'm'));
    assert.match(data, /下一条持久事件/);
    await server.app.close(); closed = true;
    while (!(await reader.read()).done) { /* drain already-written event bytes */ }
  } finally { abort.abort(); if (!closed) await server.app.close(); await removeFixture(root); }
});

test('stop returns persisted stopping intent even when native cancellation does not respond', { timeout: 10_000 }, async () => {
  let accepted!: () => void; let complete!: () => void;
  const started = new Promise<void>(resolve => { accepted = resolve; });
  const done = new Promise<void>(resolve => { complete = resolve; });
  let cancellations = 0;
  const runner: RuntimeAdapter = { supports: () => true, async submit(_run, events) {
    events.accepted('fixture-stop-session'); accepted(); await done;
    return { status: 'stopped', evidence: 'Fixture observed execution actually ended.' };
  }, cancel() { cancellations++; return new Promise<void>(() => {}); } };
  const f = await fixture({ codex: runner });
  try {
    const project = (await f.post('/api/projects', { name: '停止核对', path: f.projectPath })).json();
    const task = (await f.post('/api/tasks', { requestId: 'stop-task', projectId: project.id, title: '停止请求', goal: '停止不伪造完成', criteria: '保留占用直到确认', ownerId: 'codex-implementer' })).json();
    await f.post(`/api/tasks/${task.id}/start`, { requestId: 'stop-start', version: task.version });
    await started;
    const response = await f.post(`/api/tasks/${task.id}/stop`, {});
    assert.equal(response.statusCode, 200);
    assert.equal(f.core.snapshot().runs[0].status, 'stopping');
    assert.equal(f.core.getTask(task.id).frozen, true);
    const draft = f.core.createTask({ requestId: 'draft', projectId: project.id, title: 'draft', goal: 'later', criteria: 'review', ownerId: 'codex-implementer' });
    const again = await f.post('/api/control/stop-all', {});
    assert.equal(again.statusCode, 200);
    assert.deepEqual(again.json(), { groups: [response.json()], affectedRuns: 1 });
    assert.equal(cancellations, 1);
    assert.deepEqual(f.core.getTask(draft.id), draft);
    complete(); await f.scheduler.idle();
    assert.equal(f.core.snapshot().runs[0].status, 'stopped');
  } finally { complete(); await f.cleanup(); }
});

test('POST /api/runs/:id/reconcile resolves unverified runs with user confirmation and rejects invalid states', async () => {
  const f = await fixture();
  try {
    const project = (await f.post('/api/projects', { name: '恢复核对', path: f.projectPath })).json();
    const task = (await f.post('/api/tasks', { requestId: 'rec-task', projectId: project.id, title: '核对任务', goal: '验证核对路由', criteria: '允许人工确认停止或失败', ownerId: 'codex-implementer' })).json();
    const run = f.core.enqueueTask({ requestId: 'rec-start', taskId: task.id, expectedVersion: task.version, workspacePath: join(f.dataDir, 'workspaces', 'rec-fixture') });
    f.core.claimNext();
    await f.app.close();

    const reopened = await buildServer({ dataDir: f.dataDir, probe: async () => [] });
    try {
      const headers = await pairHeaders(reopened);
      assert.equal(reopened.core.getRun(run.id).status, 'unverified');
      assert.equal(reopened.core.getTask(task.id).frozen, true);

      const badStatus = await reopened.app.inject({ method: 'POST', url: `/api/runs/${run.id}/reconcile`, headers, payload: { status: 'succeeded', evidence: 'cannot bypass' } });
      assert.equal(badStatus.statusCode, 400);
      const emptyEvidence = await reopened.app.inject({ method: 'POST', url: `/api/runs/${run.id}/reconcile`, headers, payload: { status: 'stopped', evidence: '   ' } });
      assert.equal(emptyEvidence.statusCode, 400);

      const ok = await reopened.app.inject({ method: 'POST', url: `/api/runs/${run.id}/reconcile`, headers, payload: { status: 'stopped', evidence: '已在原生工具确认进程退出' } });
      assert.equal(ok.statusCode, 200);
      assert.equal(ok.json().status, 'stopped');
      assert.match(ok.json().evidence, /^\[用户人工核对\] 已在原生工具确认进程退出$/);
      assert.equal(reopened.core.getTask(task.id).frozen, false);

      const duplicate = await reopened.app.inject({ method: 'POST', url: `/api/runs/${run.id}/reconcile`, headers, payload: { status: 'failed', evidence: '再次提交' } });
      assert.equal(duplicate.statusCode, 409);
      assert.equal(duplicate.json().code, 'NOT_UNVERIFIED');

      const latestTask = reopened.core.getTask(task.id);
      const rework = await reopened.app.inject({ method: 'POST', url: `/api/tasks/${task.id}/rework`, headers, payload: { requestId: 'rec-rework', version: latestTask.version } });
      assert.equal(rework.statusCode, 200);
      assert.equal(rework.json().flow, 2);
    } finally { await reopened.app.close(); }
  } finally { await removeFixture(f.root); }
});

test('GET /api/rules/export defaults to latest revisions and supports ?history=true', async () => {
  const f = await fixture();
  try {
    const v1 = (await f.post('/api/rules', { scope: 'global', kind: 'rule', content: '第一版规则内容', confirmed: true })).json();
    await f.post('/api/rules', { id: v1.id, expectedVersion: v1.version, scope: 'global', kind: 'rule', content: '第二版规则内容', confirmed: true });

    const latestOnly = await f.app.inject({ method: 'GET', url: '/api/rules/export', headers: f.headers });
    assert.equal(latestOnly.statusCode, 200);
    assert.match(latestOnly.body, /第二版规则内容/);
    assert.doesNotMatch(latestOnly.body, /第一版规则内容/);

    const fullHistory = await f.app.inject({ method: 'GET', url: '/api/rules/export?history=true', headers: f.headers });
    assert.equal(fullHistory.statusCode, 200);
    assert.match(fullHistory.body, /第一版规则内容/);
    assert.match(fullHistory.body, /第二版规则内容/);
  } finally { await f.cleanup(); }
});

test('a real child process holding the instance lock blocks a second server until it exits', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'acw-lock-'));
  const script = `
    import { acquireInstanceLock } from './apps/server/src/instance-lock.ts';
    const release = acquireInstanceLock(process.argv[1]);
    process.stdout.write('LOCKED\\n');
    process.stdin.resume();
    process.stdin.on('end', () => { release(); process.exit(0); });
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, root], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      let out = '';
      child.stdout.on('data', chunk => { out += String(chunk); if (out.includes('LOCKED')) resolve(); });
      child.once('error', reject);
      child.once('exit', code => reject(new Error(`Lock holder exited early with ${code}`)));
    });
    await assert.rejects(buildServer({ dataDir: root, port: await freePort(), probe: async () => [] }), (error: unknown) => (error as { code: string }).code === 'INSTANCE_RUNNING');
    child.stdin.end();
    await new Promise<void>(resolve => child.once('exit', () => resolve()));
    const server = await buildServer({ dataDir: root, port: await freePort(), probe: async () => [] });
    await server.app.close();
  } finally {
    child.kill();
    await removeFixture(root);
  }
});
