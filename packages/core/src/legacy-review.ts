import type { Artifact, Event, Review, Run, Task } from '../../protocol/src/index.js';

// v0.2.0 persisted the reason on the task, without a review run ID.
const missingVerdictErrors = new Set([
  '成果或复核记录保存失败：复核执行没有返回有效意见。',
  '成果或复核记录保存失败：Review must be nonempty text (maximum 100000 characters).',
  '成果或复核记录保存失败：Unknown review verdict.',
]);

export function hasLegacyVerdictFreeze(task: Task, artifact: Artifact | undefined, runs: Run[], reviews: Review[], events: Event[]): boolean {
  if (!task.frozen || task.status !== 'blocked' || task.freezeReason !== 'error' || task.cancelRequested
      || !artifact || artifact.id !== task.artifactId || artifact.taskId !== task.id || artifact.projectId !== task.projectId) return false;
  const flow = runs.filter(run => run.taskId === task.id && run.flow === task.flow && run.ownerGeneration === task.ownerGeneration);
  const writer = flow.find(run => run.id === artifact.runId && run.role === 'implement' && run.profileId === task.ownerId);
  if (writer?.status !== 'succeeded' || writer.context.project.baseCommit !== artifact.baseCommit) return false;
  if (runs.some(run => run.taskId === task.id && !['succeeded', 'failed', 'stopped', 'queued'].includes(run.status))) return false;
  const missing = flow.filter(run => run.role === 'review' && run.status === 'succeeded' && run.evidence?.trim()
    && run.artifactId === artifact.id && task.reviewerIds.includes(run.profileId)
    && !reviews.some(review => review.artifactId === artifact.id && review.profileId === run.profileId));
  if (!missing.length) return false;

  const history = events.filter(event => event.taskId === task.id);
  const flowEvents = history.slice(history.findLastIndex(e => e.type === 'task.rework_requested' && e.source === 'user') + 1);
  if (flowEvents.some(e => e.source === 'user' && ['task.stop_requested', 'task.cancel_requested'].includes(e.type))) return false;
  const block = flowEvents.findLast(e => e.type === 'task.blocked' && e.source === 'system' && e.runId === null);
  const saved = flowEvents.find(e => e.type === 'artifact.saved' && e.source === 'tool' && e.runId === writer.id);
  return !!saved && !!block && missingVerdictErrors.has(block.text) && flowEvents.some(e => e.seq > saved.seq && e.seq < block.seq
    && e.source === 'tool' && ['run.succeeded', 'run.result'].includes(e.type) && missing.some(run => run.id === e.runId));
}
