import type { RoleProfile, RuleRevision, Task } from '../../../packages/protocol/src/index.js';

export type Page = { view: 'board' | 'projects' | 'task'; taskId?: string };
export type ModalState =
  | { type: 'project' }
  | { type: 'task' }
  | { type: 'profile'; profile?: RoleProfile }
  | { type: 'rule'; rule?: RuleRevision }
  | { type: 'accept'; task: Task }
  | { type: 'rework'; task: Task }
  | null;
