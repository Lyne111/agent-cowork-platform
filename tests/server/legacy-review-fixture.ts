import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Core } from '../../packages/core/src/index.js';
import { Store } from '../../packages/core/src/store.js';
import { captureArtifact, createTaskWorkspace } from '../../packages/workspace/src/index.js';

type Fixture = { core: Core; dataDir: string; projectPath: string };

// Recreate v0.2.0's durable checkpoint after artifact registration, before any review was queued.
export async function legacyHandoff(f: Fixture) {
  const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.projectPath, encoding: 'utf8' }).trim();
  const project = f.core.addProject({ name: '恢复样本', path: f.projectPath, baseCommit });
  const task = f.core.createTask({ requestId: 'create', title: '修改说明', projectId: project.id, goal: '交付说明', criteria: '复核',
    ownerId: 'codex-implementer', reviewerIds: ['harness-reviewer', 'antigravity-checker'] });
  const workspace = await createTaskWorkspace(project.path, baseCommit, join(f.dataDir, 'workspaces'), 'legacy');
  const run = f.core.enqueueTask({ requestId: 'start', taskId: task.id, expectedVersion: task.version, workspacePath: workspace.path });
  assert.equal(f.core.claimNext()?.id, run.id);
  await writeFile(join(workspace.path, 'result.txt'), 'fixture result');
  f.core.confirmResult({ runId: run.id, status: 'succeeded', evidence: 'Fixture finished writing.' });
  const snapshot = await captureArtifact({ workspacePath: workspace.path, baseCommit, artifactRoot: join(f.dataDir, 'artifacts'), artifactId: 'on-disk', runId: run.id });
  for (const id of task.reviewerIds) {
    const profile = f.core.getProfile(id);
    f.core.saveProfile({ ...profile, expectedVersion: profile.version, enabled: false });
  }
  const artifact = f.core.addArtifact({ runId: run.id, baseCommit, path: snapshot.path, hash: snapshot.artifactHash,
    files: snapshot.manifest, diff: await readFile(snapshot.diffPath, 'utf8'), summary: '说明' }, snapshot.snapshotPath);
  return { task, run, artifact, snapshot };
}

export async function legacyVerdictFreeze(f: Fixture, {
  stopped = false, queuedCount = 2, detail = '复核执行没有返回有效意见。', source = 'system',
}: { stopped?: boolean; queuedCount?: number; detail?: string; source?: 'system' | 'agent' } = {}) {
  const { task, run, artifact, snapshot } = await legacyHandoff(f);
  for (const profileId of task.reviewerIds) {
    const profile = f.core.getProfile(profileId);
    f.core.saveProfile({ ...profile, enabled: true, expectedVersion: profile.version });
  }
  const reviewRuns = task.reviewerIds.slice(0, queuedCount).map(profileId =>
    f.core.enqueueReview({ requestId: `review:${run.id}:${profileId}`, taskId: task.id,
      profileId, artifactId: artifact.id, workspacePath: snapshot.snapshotPath }));
  const first = f.core.claimNext()!;
  if (stopped) f.core.requestStop(task.id);
  f.core.recordEvent({ id: 'legacy-result', runId: first.id, source: 'tool', type: 'run.succeeded',
    status: 'succeeded', text: 'Native review ended.', evidence: 'Verified process exit.' });
  // v0.2.0 blockTask wrote these two rows and left the sibling command alone.
  const store = new Store(join(f.dataDir, 'workbench.sqlite'));
  try {
    store.transaction(() => {
      const current = f.core.getTask(task.id);
      store.put('tasks', { ...current, version: current.version + 1, frozen: true, freezeReason: 'error', status: 'blocked' });
      store.event({ id: 'legacy-block', runId: null, taskId: task.id, projectId: task.projectId, nativeId: null,
        type: 'task.blocked', source, text: `成果或复核记录保存失败：${detail}`, createdAt: new Date().toISOString() });
    });
  } finally { store.close(); }
  return { task: f.core.getTask(task.id), artifact, snapshot, reviewRuns };
}
