import { useState } from 'react';
import type { Task, TaskStatus } from '../../../packages/protocol/src/index.js';
import type { AppState } from './api.js';
import type { ModalState, Page } from './types.js';
import { Empty, Icon, Status, taskLabels, time } from './ui.js';

const statuses = Object.keys(taskLabels) as TaskStatus[];

export function TaskCard({ state, task, open }: { state: AppState; task: Task; open: () => void }) {
  const owner = state.profiles.find((profile) => profile.id === task.ownerId);
  return (
    <button className="task-card" onClick={open}>
      <div className="row-between">
        <span className="task-project">
          {state.projects.find((project) => project.id === task.projectId)?.name || '项目'}
        </span>
        <Status value={task.status} />
      </div>
      <h3>{task.title}</h3>
      <p>{task.goal}</p>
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

export function Board({
  state,
  go,
  open,
}: {
  state: AppState;
  go: (page: Page) => void;
  open: (modal: ModalState) => void;
}) {
  const [filter, setFilter] = useState<TaskStatus | 'all'>('all');
  const [query, setQuery] = useState('');
  const [project, setProject] = useState('all');
  const tasks = state.tasks
    .filter(
      (task) =>
        (filter === 'all' || task.status === filter) &&
        (project === 'all' || task.projectId === project) &&
        `${task.title} ${task.goal}`.toLowerCase().includes(query.toLowerCase()),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const inbox = [
    ...state.approvals
      .filter((item) => item.status === 'pending')
      .map((item) => ({ id: item.id, taskId: item.taskId, title: '原生审批', text: item.prompt, kind: 'approval' })),
    ...state.questions
      .filter((item) => item.status === 'pending')
      .map((item) => ({ id: item.id, taskId: item.taskId, title: '等待回答', text: item.prompt, kind: 'question' })),
    ...state.runs
      .filter((run) => run.status === 'unverified')
      .map((run) => ({
        id: run.id,
        taskId: run.taskId,
        title: '执行待核实',
        text: '原执行的结果不明确，后续派单已冻结。',
        kind: 'unverified',
      })),
    ...state.tasks
      .filter((task) => task.status === 'awaiting_acceptance')
      .map((task) => ({ id: task.id, taskId: task.id, title: '成果待验收', text: task.title, kind: 'acceptance' })),
  ];
  const counts = {
    active: state.tasks.filter((task) => task.status === 'running').length,
    pending: state.tasks.filter((task) => task.status === 'pending').length,
    attention: inbox.length,
    completed: state.tasks.filter((task) => task.status === 'completed').length,
  };
  return (
    <div className="page-stack">
      <div className="stats-grid">
        {[
          { title: '执行中的任务', value: counts.active, icon: 'activity', className: 'teal' },
          { title: '待分配任务', value: counts.pending, icon: 'clock', className: 'gray' },
          { title: '需要你处理', value: counts.attention, icon: 'inbox', className: 'amber' },
          { title: '已验收完成', value: counts.completed, icon: 'check', className: 'gray' },
        ].map((item) => (
          <div className="stat" key={item.title}>
            <span className={`stat-icon ${item.className}`}>
              <Icon name={item.icon} size={20} />
            </span>
            <div>
              <span>{item.title}</span>
              <strong>{item.value.toString().padStart(2, '0')}</strong>
            </div>
          </div>
        ))}
      </div>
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
                onClick={() => go({ view: 'task', taskId: item.taskId })}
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
        <div className="section-heading">
          <div>
            <h2>
              任务看板 <span className="count">{state.tasks.length}</span>
            </h2>
            <p>每一份工作都有负责人、执行记录和明确的验收条件。</p>
          </div>
          <button
            className="button primary"
            onClick={() => open(state.projects.length ? { type: 'task' } : { type: 'project' })}
          >
            <Icon name="plus" size={17} />
            {state.projects.length ? '新建任务' : '添加项目'}
          </button>
        </div>
        <div className="board-toolbar">
          <div className="filter-tabs" aria-label="任务状态筛选">
            <button className={filter === 'all' ? 'selected' : ''} onClick={() => setFilter('all')}>
              全部
            </button>
            {statuses.map((status) => (
              <button key={status} className={filter === status ? 'selected' : ''} onClick={() => setFilter(status)}>
                {taskLabels[status]}
                <small>{state.tasks.filter((task) => task.status === status).length}</small>
              </button>
            ))}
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
        ) : (
          <div className="task-grid">
            {tasks.map((task) => (
              <TaskCard key={task.id} state={state} task={task} open={() => go({ view: 'task', taskId: task.id })} />
            ))}
          </div>
        )}
      </section>
      <div className="board-footnote">
        <Icon name="shield" size={16} />
        任务完成须由你确认。工具结束执行、AI 自述完成与用户验收会分别记录。
      </div>
    </div>
  );
}
