import type { RoleProfile, RuleRevision } from '../../../packages/protocol/src/index.js';
import type { WebTask } from './api.js';

export type TaskFocusKind = 'approval' | 'question' | 'unverified' | 'acceptance';
export type TaskFocusTarget = { kind: TaskFocusKind; id: string };
export type Page = { view: 'board' | 'projects' | 'task'; taskId?: string; focus?: TaskFocusTarget };
export type ModalState =
  | { type: 'project' }
  | { type: 'task' }
  | { type: 'profile'; profile?: RoleProfile }
  | { type: 'rule'; rule?: RuleRevision }
  | { type: 'accept'; task: WebTask }
  | { type: 'rework'; task: WebTask }
  | { type: 'continue-artifact'; task: WebTask }
  | null;
