import { useState } from 'react';
import type { Task, TaskStatus } from '../../../packages/protocol/src/index.js';
import type { AppState } from './api.js';
import type { ModalState, Page } from './types.js';
import { Empty, Icon, Status, taskLabels, time } from './ui.js';

const statuses = Object.keys(taskLabels) as TaskStatus[];
/** Kanban columns. Cancelled tasks are left out of the board and reached through the list view. */
const boardColumns: TaskStatus[] = ['pending', 'running', 'blocked', 'awaiting_acceptance', 'completed'];

type BoardView = 'kanban' | 'list';
const VIEW_KEY = 'agent-cowork.board-view';
function readView(): BoardView {
  try {
    return window.localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'kanban';
  } catch {
    return 'kanban';
  }
}
function saveView(view: BoardView) {
  try {
    window.localStorage.setItem(VIEW_KEY, view);
  } catch {
    // Storage can be unavailable (private mode, blocked site data); the choice then lasts for this visit only.
  }
}

export function TaskCard({
  state,
  task,
  open,
  compact = false,
}: {
  state: AppState;
  task: Task;
  open: () => void;
  compact?: boolean;
}) {
  const owner = state.profiles.find((profile) => profile.id === task.ownerId);
  return (
    <button className={compact ? 'task-card compact' : 'task-card'} onClick={open}>
      <div className="row-between">
        <span className="task-project">
          {state.projects.find((project) => project.id === task.projectId)?.name || '项目'}
        </span>
        {!compact && <Status value={task.status} />}
      </div>
      <h3>{task.title}</h3>
      {!compact && <p>{task.goal}</p>}
      <div className="task-footer">
        <span className="task-owner">
          <span className="mini-avatar">{owner?.name.slice(0, 1) || '?'}</span>
          {owner?.name || '未指定'}
        </span>
        <span>{task.reviewerIds.length ? `${task.reviewerIds.length} 位复核者` : '人工验收'}</span>
      </div>
      <div className="task-update">
        <span>{time(task.updatedAt)} 更新</span>
        <Icon name="arrow" size={15} />
      </div>
    </button>
  );
}

function TaskList({
  state,
  tasks,
  openTask,
}: {
  state: AppState;
  tasks: Task[];
  openTask: (task: Task) => () => void;
}) {
  return (
    <div className="task-list">
      <div className="task-list-head" aria-hidden="true">
        <span>任务</span>
        <span>状态</span>
        <span>负责人</span>
        <span>复核</span>
        <span>最近更新</span>
      </div>
      {tasks.map((task) => {
        const owner = state.profiles.find((profile) => profile.id === task.ownerId);
        const projectName = state.projects.find((project) => project.id === task.projectId)?.name || '项目';
        const ownerName = owner?.name || '未指定';
        return (
          <button key={task.id} className="task-row" onClick={openTask(task)}>
            <span className="task-row-title">
              <strong title={task.title}>{task.title}</strong>
              <small title={projectName}>{projectName}</small>
            </span>
            <span className="task-row-status">
              <Status value={task.status} />
            </span>
            <span className="task-row-owner" title={ownerName}>
              {ownerName}
            </span>
            <span className="task-row-reviewers">
              {task.reviewerIds.length ? `${task.reviewerIds.length} 位复核者` : '人工验收'}
            </span>
            <span className="task-row-time">{time(task.updatedAt)}</span>
          </button>
        );
      })}
    </div>
  );
}

export function Board({
  state,
  go,
  open,
}: {
  state: AppState;
  go: (page: Page) => void;
  open: (modal: ModalState) => void;
}) {
  const [view, setViewState] = useState<BoardView>(readView);
  const [filter, setFilter] = useState<TaskStatus | 'all'>('all');
  const [query, setQuery] = useState('');
  const [project, setProject] = useState('all');
  function setView(next: BoardView) {
    setViewState(next);
    saveView(next);
  }
  // Search and project apply to both views; the status filter only to the list (the board shows every status).
  const visible = state.tasks
    .filter(
      (task) =>
        (project === 'all' || task.projectId === project) &&
        `${task.title} ${task.goal}`.toLowerCase().includes(query.toLowerCase()),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const tasks = view === 'list' ? visible.filter((task) => filter === 'all' || task.status === filter) : visible;
  const cancelled = visible.filter((task) => task.status === 'cancelled').length;
  const openTask = (task: Task) => () => go({ view: 'task', taskId: task.id });
  const inbox = [
    ...state.approvals
      .filter((item) => item.status === 'pending')
      .map((item) => ({
        id: item.id,
        taskId: item.taskId,
        title: '原生审批',
        text: item.prompt,
        kind: 'approval' as const,
      })),
    ...state.questions
      .filter((item) => item.status === 'pending')
      .map((item) => ({
        id: item.id,
        taskId: item.taskId,
        title: '等待回答',
        text: item.prompt,
        kind: 'question' as const,
      })),
    ...state.runs
      .filter((run) => run.status === 'unverified')
      .map((run) => ({
        id: run.id,
        taskId: run.taskId,
        title: '执行待核实',
        text: '原执行的结果不明确，后续派单已冻结。',
        kind: 'unverified' as const,
      })),
    ...state.tasks
      .filter((task) => task.status === 'awaiting_acceptance')
      .map((task) => ({
        id: task.artifactId || task.id,
        taskId: task.id,
        title: '成果待验收',
        text: '成果已固定，等待你检查并验收。',
        kind: 'acceptance' as const,
      })),
  ];
  return (
    <div className="page-stack">
      {inbox.length > 0 && (
        <section className="panel inbox-panel">
          <div className="section-heading">
            <h2>
              <Icon name="inbox" />
              待处理事项
            </h2>
            <span className="count">{inbox.length}</span>
          </div>
          <div className="inbox-list">
            {inbox.map((item) => (
              <button
                key={`${item.kind}:${item.id}`}
                className="inbox-item"
                onClick={() => go({ view: 'task', taskId: item.taskId, focus: { kind: item.kind, id: item.id } })}
              >
                <span className={`inbox-mark ${item.kind}`} />
                <div>
                  <strong>
                    {item.title}
                    <small>{state.tasks.find((task) => task.id === item.taskId)?.title}</small>
                  </strong>
                  <p>{item.text}</p>
                </div>
                <Icon name="arrow" size={16} />
              </button>
            ))}
          </div>
        </section>
      )}
      <section className="tasks-section">
        <div className="board-toolbar">
          <div className="toolbar-views">
            <div className="view-switch" role="group" aria-label="任务视图">
              <button aria-pressed={view === 'kanban'} onClick={() => setView('kanban')}>
                <Icon name="board" size={15} />
                看板
              </button>
              <button aria-pressed={view === 'list'} onClick={() => setView('list')}>
                <Icon name="list" size={15} />
                列表
              </button>
            </div>
            {view === 'list' && (
              <div className="filter-tabs" aria-label="任务状态筛选">
                <button
                  className={filter === 'all' ? 'selected' : ''}
                  aria-pressed={filter === 'all'}
                  onClick={() => setFilter('all')}
                >
                  全部
                </button>
                {statuses.map((status) => (
                  <button
                    key={status}
                    className={filter === status ? 'selected' : ''}
                    aria-pressed={filter === status}
                    onClick={() => setFilter(status)}
                  >
                    {taskLabels[status]}
                    <small>{visible.filter((task) => task.status === status).length}</small>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="toolbar-inputs">
            <label className="search-input">
              <Icon name="search" size={16} />
              <input
                aria-label="搜索任务"
                placeholder="搜索任务…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <select aria-label="筛选项目" value={project} onChange={(e) => setProject(e.target.value)}>
              <option value="all">所有项目</option>
              {state.projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        {!state.tasks.length ? (
          <div className="welcome-panel">
            <div className="welcome-art" aria-hidden="true">
              <div className="art-card">
                <span />
                <span />
                <i />
              </div>
              <div className="art-check">
                <Icon name="check" size={23} />
              </div>
            </div>
            <span className="eyebrow">从一个明确的小任务开始</span>
            <h2>把协作交给流程，把决定留给你。</h2>
            <p>
              添加 Git 项目，为任务指定实现者和复核者。
              <br />
              成果、证据和每次决定，都保存在这里。
            </p>
            <button
              className="button primary"
              onClick={() => open(state.projects.length ? { type: 'task' } : { type: 'project' })}
            >
              <Icon name="plus" size={16} />
              {state.projects.length ? '创建第一个任务' : '添加第一个项目'}
            </button>
            <button className="text-button" onClick={() => go({ view: 'projects' })}>
              先查看工具与角色 <Icon name="arrow" size={13} />
            </button>
          </div>
        ) : !tasks.length ? (
          <div className="panel">
            <Empty title="没有匹配的任务">试着调整状态、项目或搜索关键词。</Empty>
          </div>
        ) : view === 'kanban' ? (
          <>
            <div className="kanban">
              {boardColumns.map((status) => {
                const items = visible.filter((task) => task.status === status);
                return (
                  <section className="kanban-column" key={status} aria-label={taskLabels[status]}>
                    <header className="kanban-column-head">
                      <Status value={status} />
                      <span className="count">{items.length}</span>
                    </header>
                    <div className="kanban-cards">
                      {items.length ? (
                        items.map((task) => (
                          <TaskCard key={task.id} state={state} task={task} open={openTask(task)} compact />
                        ))
                      ) : (
                        <p className="kanban-empty">暂无</p>
                      )}
                    </div>
                  </section>
                );
              })}
            </div>
            {cancelled > 0 && (
              <button
                className="text-button kanban-cancelled"
                onClick={() => {
                  setFilter('cancelled');
                  setView('list');
                }}
              >
                已取消 {cancelled} 个 · 在列表中查看 <Icon name="arrow" size={13} />
              </button>
            )}
          </>
        ) : (
          <TaskList state={state} tasks={tasks} openTask={openTask} />
        )}
      </section>
      <div className="board-footnote">
        <Icon name="shield" size={16} />
        任务完成须由你确认。工具结束执行、AI 自述完成与用户验收会分别记录。
      </div>
    </div>
  );
}
