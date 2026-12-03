import type { RoleProfile, Run, Task } from '../../protocol/src/index.js';

export interface QueueBlock {
  code: 'paused' | 'profile_disabled' | 'provider_unavailable' | 'task_frozen' | 'cancel_requested';
  message: string;
}

export function dispatchBlock(run: Run, task: Task, profile: RoleProfile, paused: boolean, available?: (run: Run) => boolean): QueueBlock | undefined {
  if (task.cancelRequested) return { code: 'cancel_requested', message: '用户已请求取消任务。' };
  if (task.frozen || ['completed', 'cancelled'].includes(task.status)) return { code: 'task_frozen', message: '任务已冻结或结束。' };
  if (run.flow !== task.flow || run.ownerGeneration !== task.ownerGeneration || (run.role === 'review' && run.artifactId !== task.artifactId)) {
    return { code: 'task_frozen', message: '执行已不属于当前流程、负责人代次或成果。' };
  }
  if (paused) return { code: 'paused', message: '全局派单已暂停。' };
  if (!profile.enabled) return { code: 'profile_disabled', message: '该执行的角色已停用。' };
  if (available && !available(run)) return { code: 'provider_unavailable', message: '当前工具无法领取这类执行。' };
}
