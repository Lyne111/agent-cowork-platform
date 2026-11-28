import { useCallback, useEffect, useState } from 'react';
import type { RoleProfile, RuleRevision, Task, TaskStatus } from '../../../packages/protocol/src/index.js';
import { apiFetch, request, subscribeToChanges, type AppState, type Connection } from './api.js';
import { ProjectForm, ProfileForm, RuleForm, TaskForm, ReworkForm, type Mutate } from './forms.js';
import { AcceptanceForm, TaskDetail } from './TaskDetail.js';
import { downloadText, Empty, Icon, kindLabels, Modal, providerLabels, roleLabels, scopeLabels, Status, taskLabels, time } from './ui.js';

type Page = { view: 'board' | 'projects' | 'task'; taskId?: string };
type ModalState = { type: 'project' } | { type: 'task' } | { type: 'profile'; profile?: RoleProfile } | { type: 'rule'; rule?: RuleRevision } | { type: 'accept'; task: Task } | { type: 'rework'; task: Task } | null;
function currentPage(): Page { const hash = window.location.hash.slice(1); if (hash === 'projects') return { view: 'projects' }; if (hash.startsWith('tasks/')) return { view: 'task', taskId: decodeURIComponent(hash.slice(6)) }; return { view: 'board' }; }
const statuses = Object.keys(taskLabels) as TaskStatus[];

function capabilityLabel(value: unknown): string {
  const state = typeof value === 'object' && value !== null && 'state' in value ? (value as { state: unknown }).state : value;
  return state === 'supported' ? '已验证' : state === 'unsupported' ? '不支持' : '未验证';
}

function ConnectionCard({ connection }: { connection: Connection }) {
  const title = connection.dispatchReady ? '可派单' : connection.installed ? '待验证' : '未安装';
  const capabilities: Record<string, string> = { installation: '工具安装', protocol: '协议连接', authentication: '身份认证', createSession: '创建会话', submit: '派单', approval: '原生审批', result: '执行结果', cancel: '停止', inspectRun: '恢复核对', readOnlyReview: '只读复核', directoryScope: '目录范围', childStop: '子执行停止', askUser: '用户提问', modelSelection: '模型选择', usage: '用量' };
  return <article className="connection-card"><div className="row-between"><div className={`provider-mark provider-${connection.id}`}>{connection.id === 'codex' ? 'C' : connection.id === 'antigravity' ? 'A' : 'D'}</div><span className={`pill ${connection.dispatchReady ? 'teal' : connection.installed ? 'amber' : ''}`}>{title}</span></div><h3>{connection.name || providerLabels[connection.id]}</h3><p className="connection-version">{connection.installed ? connection.version || '已发现工具，版本未知' : '未发现可执行程序'}</p>
    <p className="connection-issue">{connection.dispatchReady ? '所需能力已通过验证，可用于支持的角色。' : connection.issues?.[0] || '真实派单、权限与停止能力尚未验证。'}</p><details><summary>查看能力与诊断</summary><dl className="capability-list">{Object.entries(connection.capabilities || {}).map(([key, value]) => <div key={key}><dt>{capabilities[key] || key}</dt><dd>{capabilityLabel(value)}</dd></div>)}</dl>{connection.issues?.length > 1 && <ul className="diagnostic-list">{connection.issues.slice(1).map((issue, index) => <li key={index}>{issue}</li>)}</ul>}<small className="muted">{connection.platform} · 检查于 {time(connection.checkedAt)}</small></details></article>;
}

function ProjectPage({ state, busy, mutate, open, onError }: { state: AppState; busy: boolean; mutate: Mutate; open: (modal: ModalState) => void; onError: (message: string) => void }) {
  const [ruleScope, setRuleScope] = useState('all');
  const latestRules = Object.values(state.rules.reduce<Record<string, RuleRevision>>((all, rule) => { if (!all[rule.id] || all[rule.id].version < rule.version) all[rule.id] = rule; return all; }, {}));
  async function exportRules() {
    try {
      const response = await apiFetch('/api/rules/export');
      const content = await response.text();
      downloadText('agent-cowork-rules.md', content);
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : '导出规则失败，请检查本地服务状态');
    }
  }
  return <div className="page-stack"><section><div className="section-heading"><div><h2>工具连接</h2><p>连接状态与执行能力分别记录，确认支持后才允许派单。</p></div><button className="button subtle small" disabled={busy} onClick={() => void mutate('/api/connections/probe', {}, '连接检查已更新')}><Icon name="refresh" size={15} />重新检测</button></div><div className="connection-grid">{state.connections.map((connection) => <ConnectionCard key={connection.id} connection={connection} />)}</div>{!state.connections.length && <div className="callout">尚无连接检查记录，请点击“重新检测”。</div>}</section>
    <section className="panel"><div className="section-heading"><div><h2>本地项目 <span className="count">{state.projects.length}</span></h2><p>只在你选择的 Git 项目中组织工作。</p></div><button className="button primary small" onClick={() => open({ type: 'project' })}><Icon name="plus" size={16} />添加项目</button></div>{!state.projects.length ? <Empty title="添加第一个项目">填写服务所在电脑上的 Git 仓库路径，开始定义任务和验收条件。</Empty> : <div className="project-list">{state.projects.map((project) => <div className="project-row" key={project.id}><span className="project-icon"><Icon name="folder" size={21} /></span><div className="project-description"><strong>{project.name}</strong><code>{project.path}</code></div><span className="pill mono">{project.baseCommit.slice(0, 8)}</span><small className="muted">{time(project.createdAt)}</small></div>)}</div>}<div className="storage-note"><Icon name="shield" size={16} /><span>工作台数据目录：<code>{state.dataDir}</code></span></div></section>
    <section className="panel"><div className="section-heading"><div><h2>角色档案 <span className="count">{state.profiles.length}</span></h2><p>按职责分工，工具和模型可以更换。</p></div><button className="button subtle small" onClick={() => open({ type: 'profile' })}><Icon name="plus" size={16} />新建角色</button></div><div className="profile-grid">{state.profiles.map((profile) => <article className={`profile-card ${!profile.enabled ? 'disabled-profile' : ''}`} key={profile.id}><div className="row-between"><span className="avatar">{profile.name.slice(0, 1)}</span><span className="pill">{profile.enabled ? roleLabels[profile.role] : '已停用'}</span></div><h3>{profile.name}</h3><p>{profile.instructions || '尚未设置额外职责与交付要求。'}</p><div className="row-between"><small className="muted">{providerLabels[profile.provider]} · v{profile.version}</small><button className="text-button" onClick={() => open({ type: 'profile', profile })}>编辑档案</button></div></article>)}</div></section>
    <section className="panel"><div className="section-heading"><div><h2>规则与经验 <span className="count">{latestRules.length}</span></h2><p>经过你确认后保存，后续执行记录采用的版本。</p></div><div className="button-row"><button className="button subtle small" disabled={!latestRules.length || busy} onClick={() => void exportRules()}><Icon name="download" size={15} />导出</button><button className="button subtle small" onClick={() => open({ type: 'rule' })}><Icon name="plus" size={16} />新增 / 导入</button></div></div><div className="filter-tabs" aria-label="规则层次筛选">{['all', 'global', 'project', 'role'].map((scope) => <button key={scope} className={ruleScope === scope ? 'selected' : ''} onClick={() => setRuleScope(scope)}>{scope === 'all' ? '全部' : scopeLabels[scope]}</button>)}</div>{!latestRules.filter((rule) => ruleScope === 'all' || rule.scope === ruleScope).length ? <Empty title="还没有这一层的规则">手动保存通用要求、项目约定或角色经验。AI 的建议不会自行成为长期规则。</Empty> : <div className="rule-list">{latestRules.filter((rule) => ruleScope === 'all' || rule.scope === ruleScope).map((rule) => <article key={rule.id} className="rule-card"><div className="row-between"><div className="button-row"><span className="pill teal">{scopeLabels[rule.scope]}</span><span className="muted small-text">{kindLabels[rule.kind]} · v{rule.version}</span></div><button className="text-button" onClick={() => open({ type: 'rule', rule })}>编辑新版本</button></div><p className="preserve-text">{rule.content}</p><small className="muted">{rule.projectId ? state.projects.find((project) => project.id === rule.projectId)?.name : '所有允许的项目'}{rule.profileId ? ` / ${state.profiles.find((profile) => profile.id === rule.profileId)?.name}` : ''} · 来源：{rule.source} · {time(rule.createdAt)}</small></article>)}</div>}</section>
  </div>;
}

function Board({ state, go, open }: { state: AppState; go: (page: Page) => void; open: (modal: ModalState) => void }) {
  const [filter, setFilter] = useState<TaskStatus | 'all'>('all'); const [query, setQuery] = useState(''); const [project, setProject] = useState('all');
  const tasks = state.tasks.filter((task) => (filter === 'all' || task.status === filter) && (project === 'all' || task.projectId === project) && `${task.title} ${task.goal}`.toLowerCase().includes(query.toLowerCase())).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const inbox = [
    ...state.approvals.filter((item) => item.status === 'pending').map((item) => ({ id: item.id, taskId: item.taskId, title: '原生审批', text: item.prompt, kind: 'approval' })),
    ...state.questions.filter((item) => item.status === 'pending').map((item) => ({ id: item.id, taskId: item.taskId, title: '等待回答', text: item.prompt, kind: 'question' })),
    ...state.runs.filter((run) => run.status === 'unverified').map((run) => ({ id: run.id, taskId: run.taskId, title: '执行待核实', text: '原执行的结果不明确，后续派单已冻结。', kind: 'unverified' })),
    ...state.tasks.filter((task) => task.status === 'awaiting_acceptance').map((task) => ({ id: task.id, taskId: task.id, title: '成果待验收', text: task.title, kind: 'acceptance' })),
  ];
  const counts = { active: state.tasks.filter((task) => task.status === 'running').length, pending: state.tasks.filter((task) => task.status === 'pending').length, attention: inbox.length, completed: state.tasks.filter((task) => task.status === 'completed').length };
  return <div className="page-stack"><div className="stats-grid">{[{ title: '执行中的任务', value: counts.active, icon: 'activity', className: 'teal' }, { title: '待分配任务', value: counts.pending, icon: 'clock', className: 'gray' }, { title: '需要你处理', value: counts.attention, icon: 'inbox', className: 'amber' }, { title: '已验收完成', value: counts.completed, icon: 'check', className: 'gray' }].map((item) => <div className="stat" key={item.title}><span className={`stat-icon ${item.className}`}><Icon name={item.icon} size={20} /></span><div><span>{item.title}</span><strong>{item.value.toString().padStart(2, '0')}</strong></div></div>)}</div>
    {inbox.length > 0 && <section className="panel inbox-panel"><div className="section-heading"><h2><Icon name="inbox" />待处理事项</h2><span className="count">{inbox.length}</span></div><div className="inbox-list">{inbox.map((item) => <button key={`${item.kind}:${item.id}`} className="inbox-item" onClick={() => go({ view: 'task', taskId: item.taskId })}><span className={`inbox-mark ${item.kind}`} /><div><strong>{item.title}<small>{state.tasks.find((task) => task.id === item.taskId)?.title}</small></strong><p>{item.text}</p></div><Icon name="arrow" size={16} /></button>)}</div></section>}
    <section className="tasks-section"><div className="section-heading"><div><h2>任务看板 <span className="count">{state.tasks.length}</span></h2><p>每一份工作都有负责人、执行记录和明确的验收条件。</p></div><button className="button primary" onClick={() => open(state.projects.length ? { type: 'task' } : { type: 'project' })}><Icon name="plus" size={17} />{state.projects.length ? '新建任务' : '添加项目'}</button></div>
    <div className="board-toolbar"><div className="filter-tabs" aria-label="任务状态筛选"><button className={filter === 'all' ? 'selected' : ''} onClick={() => setFilter('all')}>全部</button>{statuses.map((status) => <button key={status} className={filter === status ? 'selected' : ''} onClick={() => setFilter(status)}>{taskLabels[status]}<small>{state.tasks.filter((task) => task.status === status).length}</small></button>)}</div><div className="toolbar-inputs"><label className="search-input"><Icon name="search" size={16} /><input aria-label="搜索任务" placeholder="搜索任务…" value={query} onChange={(e) => setQuery(e.target.value)} /></label><select aria-label="筛选项目" value={project} onChange={(e) => setProject(e.target.value)}><option value="all">所有项目</option>{state.projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></div></div>
    {!state.tasks.length ? <div className="welcome-panel"><div className="welcome-art" aria-hidden="true"><div className="art-card"><span /><span /><i /></div><div className="art-check"><Icon name="check" size={23} /></div></div><span className="eyebrow">从一个明确的小任务开始</span><h2>把协作交给流程，把决定留给你。</h2><p>添加 Git 项目，为任务指定实现者和复核者。<br />成果、证据和每次决定，都保存在这里。</p><button className="button primary" onClick={() => open(state.projects.length ? { type: 'task' } : { type: 'project' })}><Icon name="plus" size={16} />{state.projects.length ? '创建第一个任务' : '添加第一个项目'}</button><button className="text-button" onClick={() => go({ view: 'projects' })}>先查看工具与角色 <Icon name="arrow" size={13} /></button></div> : !tasks.length ? <div className="panel"><Empty title="没有匹配的任务">试着调整状态、项目或搜索关键词。</Empty></div> : <div className="task-grid">{tasks.map((task) => { const owner = state.profiles.find((profile) => profile.id === task.ownerId); return <button key={task.id} className="task-card" onClick={() => go({ view: 'task', taskId: task.id })}><div className="row-between"><span className="task-project">{state.projects.find((project) => project.id === task.projectId)?.name || '项目'}</span><Status value={task.status} /></div><h3>{task.title}</h3><p>{task.goal}</p><div className="task-footer"><span className="task-owner"><span className="mini-avatar">{owner?.name.slice(0, 1) || '?'}</span>{owner?.name || '未指定'}</span><span>{task.reviewerIds.length ? `${task.reviewerIds.length} 位复核者` : '人工验收'}</span></div><div className="task-update"><span>{time(task.updatedAt)} 更新</span><Icon name="arrow" size={15} /></div></button>; })}</div>}
    </section>
    <div className="board-footnote"><Icon name="shield" size={16} />任务完成须由你确认。工具结束执行、AI 自述完成与用户验收会分别记录。</div>
  </div>;
}

export function App() {
  const [state, setState] = useState<AppState | null>(null); const [page, setPage] = useState<Page>(currentPage); const [modal, setModal] = useState<ModalState>(null);
  const [error, setError] = useState(''); const [notice, setNotice] = useState(''); const [busy, setBusy] = useState(false); const [online, setOnline] = useState(false); const [loading, setLoading] = useState(true);
  const refresh = useCallback(async () => { const latest = await request<AppState>('/api/state'); setState(latest); return latest; }, []);
  useEffect(() => {
    let disposed = false;
    let disconnect: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function connect() {
      try {
        const latest = await refresh();
        if (disposed) return;
        setError('');
        const scheduleRefresh = () => {
          if (timer !== undefined) return;
          timer = setTimeout(() => {
            timer = undefined;
            void refresh().catch(caught => setError(caught.message));
          }, 120);
        };
        disconnect = subscribeToChanges(latest.events.at(-1)?.seq ?? 0, scheduleRefresh, setOnline);
      } catch (caught) {
        if (!disposed) setError(caught instanceof Error ? caught.message : '连接本地服务失败');
      } finally { if (!disposed) setLoading(false); }
    }
    void connect();
    const updatePage = () => setPage(currentPage());
    window.addEventListener('hashchange', updatePage);
    return () => { disposed = true; disconnect?.(); clearTimeout(timer); window.removeEventListener('hashchange', updatePage); };
  }, [refresh]);
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(''), 4500); return () => clearTimeout(timer); }, [notice]);
  const mutate: Mutate = async (path, body, success = '操作已保存') => {
    setBusy(true); setError(''); try { await request(path, body); await refresh(); setNotice(success); return true; } catch (caught) { setError(caught instanceof Error ? caught.message : '操作失败，请检查服务状态'); return false; } finally { setBusy(false); }
  };
  function go(next: Page) { window.location.hash = next.view === 'task' ? `tasks/${encodeURIComponent(next.taskId!)}` : next.view === 'projects' ? 'projects' : 'board'; }
  function open(next: ModalState) { setError(''); setModal(next); }
  async function manualRefresh() { setBusy(true); try { await refresh(); setError(''); setNotice('已获取最新记录'); } catch (caught) { setError(caught instanceof Error ? caught.message : '刷新失败'); } finally { setBusy(false); } }
  const task = page.view === 'task' ? state?.tasks.find((task) => task.id === page.taskId) : undefined;
  const modalTitle = modal?.type === 'project' ? '添加本地项目' : modal?.type === 'task' ? '创建任务' : modal?.type === 'profile' ? (modal.profile ? '编辑角色档案' : '新建角色档案') : modal?.type === 'rule' ? (modal.rule ? '修改规则版本' : '新增规则或导入草稿') : modal?.type === 'accept' ? '验收固定成果' : '确认返工要求';
  return <div className="app-shell"><aside className="sidebar"><a href="#board" className="brand"><span className="brand-mark"><span /><span /><span /></span><div><strong>CoWork<span>工作台</span></strong><small>让不同的 AI，一起做好工作。</small></div></a><span className="nav-label">工作空间</span><nav aria-label="主要导航"><button className={page.view === 'board' || page.view === 'task' ? 'active' : ''} onClick={() => go({ view: 'board' })}><Icon name="board" /><span>任务看板</span>{!!state?.tasks.length && <small>{state.tasks.length}</small>}</button><button className={page.view === 'projects' ? 'active' : ''} onClick={() => go({ view: 'projects' })}><Icon name="folder" /><span>项目与连接</span></button></nav><div className="sidebar-note"><span className="eyebrow">协作约定</span><p>目标清楚，过程可查。<br />成果固定，由你验收。</p><div className="sidebar-rule" /><div className="local-indicator"><span className={online ? 'online-dot' : 'offline-dot'} />{online ? '本地服务已连接' : loading ? '正在连接服务' : '实时连接已断开'}</div><small>v0.2.0</small></div></aside>
    <div className="main-shell"><header className="topbar"><div className="breadcrumb"><span className="workspace-dot" />个人工作空间<Icon name="arrow" size={13} /><strong>{page.view === 'projects' ? '项目与连接' : page.view === 'task' ? '任务详情' : '任务看板'}</strong></div><div className="topbar-actions"><span className="local-badge"><Icon name="shield" size={14} />本机存储</span><button className="icon-button" disabled={busy || loading} aria-label="刷新记录" title="刷新记录" onClick={() => void manualRefresh()}><Icon name="refresh" size={17} /></button><span className="user-avatar" aria-label="当前用户">你</span></div></header>
      <main id="main-content"><div className="page-heading"><div>{page.view === 'task' && <button className="back-button" onClick={() => go({ view: 'board' })}><Icon name="back" size={16} />返回任务看板</button>}<span className="eyebrow">{page.view === 'projects' ? 'WORKSPACE & CONNECTIONS' : page.view === 'task' ? 'TASK WORKSPACE' : 'YOUR WORK, IN FOCUS'}</span><h1>{page.view === 'projects' ? '项目与连接' : page.view === 'task' ? '任务详情' : '把工作有序推进。'}</h1><p>{page.view === 'projects' ? '连接执行工具，定义角色，沉淀可复用的工作方式。' : page.view === 'task' ? '跟踪这一次协作的目标、证据与决定。' : '清楚每个任务走到哪里，知道下一步该由谁处理。'}</p></div>{state && <div className="dispatch-control"><span className={state.paused ? 'paused-caption' : 'running-caption'}><span />{state.paused ? '派单已暂停' : '派单未暂停'}</span><button className="button subtle small" disabled={busy} onClick={() => void mutate('/api/control/pause', { paused: !state.paused }, state.paused ? '已恢复后续派单' : '后续派单已暂停，正在执行的任务会继续')}><Icon name={state.paused ? 'play' : 'pause'} size={15} />{state.paused ? '恢复派单' : '暂停派单'}</button></div>}</div>
        {error && !modal && <div className="alert error" role="alert"><div>{error}</div><button className="icon-button" aria-label="关闭错误提示" onClick={() => setError('')}><Icon name="close" size={16} /></button></div>}{notice && <div className="toast" role="status"><Icon name="check" size={18} />{notice}</div>}
        {state?.paused && <div className="alert warning"><Icon name="pause" size={18} /><span>新任务、复核和重试暂不派发。已发送的执行仍需单独确认停止。</span><button className="text-button" disabled={busy} onClick={() => { if (window.confirm('向本工作台的所有活动任务请求停止？已有改动保留，未确认结束的工作区继续占用。')) void mutate('/api/control/stop-all', {}, '已向活动任务请求停止，结束状态将逐项核对'); }}>请求停止全部</button></div>}
        {state && !online && !loading && <div className="callout warning">实时更新暂不可用。页面保留最近记录，你可以刷新查看最新状态。</div>}
        {loading ? <div className="loading-state"><span className="spinner" /><h2>正在连接你的工作台</h2><p>读取项目、任务与执行记录…</p></div> : !state ? <section className="panel"><Empty title="暂时无法连接本地服务" action={<button className="button primary" onClick={() => window.location.reload()}>重新连接</button>}>请确认服务正在运行，并使用服务提供的本机地址打开页面。</Empty></section> : page.view === 'projects' ? <ProjectPage state={state} busy={busy} mutate={mutate} open={open} onError={setError} /> : page.view === 'task' ? task ? <TaskDetail key={task.id} state={state} task={task} busy={busy} mutate={mutate} openAccept={() => open({ type: 'accept', task })} openRework={() => open({ type: 'rework', task })} toProjects={() => go({ view: 'projects' })} /> : <section className="panel"><Empty title="未找到该任务" action={<button className="button primary" onClick={() => go({ view: 'board' })}>返回任务看板</button>}>任务可能不属于当前工作台，请从看板重新选择。</Empty></section> : <Board state={state} go={go} open={open} />}
      </main>
    </div>
    {modal && state && <Modal title={modalTitle} close={() => { if (!busy) setModal(null); }} error={error}>{modal.type === 'project' ? <ProjectForm state={state} busy={busy} mutate={mutate} done={() => setModal(null)} /> : modal.type === 'task' ? <TaskForm state={state} busy={busy} mutate={mutate} done={() => setModal(null)} /> : modal.type === 'profile' ? <ProfileForm state={state} busy={busy} mutate={mutate} done={() => setModal(null)} profile={modal.profile} /> : modal.type === 'rule' ? <RuleForm state={state} busy={busy} mutate={mutate} done={() => setModal(null)} rule={modal.rule} /> : modal.type === 'accept' ? <AcceptanceForm state={state} task={modal.task} busy={busy} mutate={mutate} done={() => setModal(null)} /> : <ReworkForm state={state} task={modal.task} busy={busy} mutate={mutate} done={() => setModal(null)} />}</Modal>}
  </div>;
}
