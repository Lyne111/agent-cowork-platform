import { createContext, useCallback, useContext, useId, useRef, useState, type FormEvent } from 'react';
import type { RoleProfile, RuleRevision, Task } from '../../../packages/protocol/src/index.js';
import { newRequestId, type AppState } from './api.js';
import { Field, kindLabels, providerLabels, roleLabels, scopeLabels } from './ui.js';

export type MutateResult =
  | { ok: true; refreshed: true; data: unknown }
  | { ok: true; refreshed: false; data: unknown; refreshError: string }
  | { ok: false; outcome: 'rejected' | 'unknown'; error: string; status?: number; code?: string };

export type MutateOptions = { label?: string; targetSummary?: string };

/** 压缩空白并截断文本，用于在跨页重试横幅中展示简洁可读的目标摘要。 */
export function summarizeExcerpt(text: string, max = 24): string {
  const normalized = text.trim().replace(/\s+/g, ' ');
  if (!normalized) return '';
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
}

/** 截取可在任务详情核对的任务短编号，用于在同类重名任务间消除歧义。 */
export function shortTaskId(taskId: string): string {
  return taskId.slice(0, 8);
}

/** 构造提交时冻结的任务目标摘要，包含所属项目、标题与可核对的短编号。 */
export function formatTaskTarget(state: AppState, task: Pick<Task, 'id' | 'projectId' | 'title'>): string {
  const projectName = state.projects.find((project) => project.id === task.projectId)?.name;
  const label = `任务「${task.title}」#${shortTaskId(task.id)}`;
  return projectName ? `${projectName} / ${label}` : label;
}

export type Mutate = (
  path: string,
  body: unknown,
  success?: string | ((data: unknown) => string),
  options?: MutateOptions,
) => Promise<MutateResult>;

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = canonicalize(entry);
    }
    return sorted;
  }
  return value;
}

/** 生成对键顺序稳定的请求意图键（剔除 requestId），供跨路由/弹窗持久化同一请求编号。 */
export function makeIntentKey(path: string, body: unknown): string {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const { requestId: _ignored, ...rest } = body as Record<string, unknown>;
    return `${path}::${JSON.stringify(canonicalize(rest))}`;
  }
  return `${path}::${JSON.stringify(canonicalize(body))}`;
}

export type PendingRequestIdStore = {
  getRequestId: (intentKey: string) => string;
  clearIntent: (intentKey: string) => void;
  subscribeSettled: (listener: (event: SettledIntentEvent) => void) => () => void;
};

export type SettledIntentEvent = {
  intentKey: string;
  path: string;
  body: unknown;
  result: MutateResult;
};

export const PendingRequestIdContext = createContext<PendingRequestIdStore | null>(null);

/** 锁定进行中的提交意图，并在外层持久化请求编号，避免切换页面或关闭弹窗后丢失。 */
export function useIdempotentIntent() {
  const store = useContext(PendingRequestIdContext);
  const localMapRef = useRef<Map<string, string>>(new Map());
  const lastKeyRef = useRef<string | null>(null);
  const submittingRef = useRef(false);

  function begin(): boolean {
    if (submittingRef.current) return false;
    submittingRef.current = true;
    return true;
  }

  function end(): void {
    submittingRef.current = false;
  }

  function requestIdForPayload(path: string, payload: unknown): string {
    const key = makeIntentKey(path, payload);
    lastKeyRef.current = key;
    if (store) return store.getRequestId(key);
    let existing = localMapRef.current.get(key);
    if (!existing) {
      existing = newRequestId();
      localMapRef.current.set(key, existing);
    }
    return existing;
  }

  function clear(key?: string): void {
    const targetKey = key ?? lastKeyRef.current;
    if (!targetKey) return;
    if (store) store.clearIntent(targetKey);
    else localMapRef.current.delete(targetKey);
    if (targetKey === lastKeyRef.current) lastKeyRef.current = null;
  }

  const subscribeSettled = useCallback(
    (listener: (event: SettledIntentEvent) => void) => {
      if (store) return store.subscribeSettled(listener);
      return () => {};
    },
    [store],
  );

  return { begin, end, requestIdForPayload, clear, subscribeSettled };
}

type Common = { state: AppState; busy: boolean; mutate: Mutate; done: () => void };
function actions(busy: boolean, label: string, disabled = false) {
  return (
    <div className="form-actions">
      <button type="submit" className="button primary" disabled={busy || disabled}>
        {busy ? '正在保存…' : label}
      </button>
    </div>
  );
}

function stripWrappingQuotes(value: string, trimUnquoted = false): string {
  // 兼容 Windows 资源管理器“复制文件地址”自带的首尾成对引号
  let current = value.trim();
  while (
    current.length >= 2 &&
    ((current.startsWith('"') && current.endsWith('"')) || (current.startsWith("'") && current.endsWith("'")))
  ) {
    current = current.slice(1, -1).trim();
  }
  if (!trimUnquoted && current === value.trim()) return value;
  return current;
}

export function ProjectForm({ busy, mutate, done }: Common) {
  const pathInputId = useId();
  const intent = useIdempotentIntent();
  const [submitting, setSubmitting] = useState(false);
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [pickingDir, setPickingDir] = useState(false);
  const [dirError, setDirError] = useState('');
  const canSelectDirectory =
    typeof window !== 'undefined' && typeof window.agentCoworkDesktop?.selectDirectory === 'function';

  async function handleSelectDirectory() {
    const desktopApi = window.agentCoworkDesktop;
    if (!desktopApi?.selectDirectory) return;
    setDirError('');
    setPickingDir(true);
    try {
      const selected = await desktopApi.selectDirectory();
      if (typeof selected === 'string') {
        const normalized = stripWrappingQuotes(selected, true);
        if (normalized) setPath(normalized);
      }
    } catch (error) {
      const detail = error instanceof Error && error.message ? `：${error.message}` : '';
      setDirError(`打开文件夹选择框失败，请手动输入路径${detail}`);
    } finally {
      setPickingDir(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const normalizedPath = stripWrappingQuotes(path, true);
    setPath(normalizedPath);
    if (!normalizedPath || !intent.begin()) return;
    setSubmitting(true);
    try {
      const result = await mutate('/api/projects', { name, path: normalizedPath }, '项目已添加');
      if (result.ok) done();
    } finally {
      setSubmitting(false);
      intent.end();
    }
  }
  return (
    <form onSubmit={submit}>
      <fieldset className="form-fieldset" disabled={busy || submitting}>
        <p className="form-intro">选择本地服务所在电脑上的 Git 仓库。工作台会检查目录和已提交的基准版本。</p>
        <Field label="项目名称">
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            maxLength={120}
            placeholder="例如：客户管理系统"
          />
        </Field>
        <div className="field">
          <label htmlFor={pathInputId}>仓库绝对路径</label>
          <div className="input-with-action">
            <input
              id={pathInputId}
              aria-describedby={`${pathInputId}-hint`}
              value={path}
              onChange={(e) => {
                setDirError('');
                setPath(stripWrappingQuotes(e.target.value));
              }}
              onBlur={() => setPath((prev) => stripWrappingQuotes(prev, true))}
              required
              placeholder="C:\Projects\my-project"
              autoComplete="off"
              spellCheck={false}
            />
            {canSelectDirectory && (
              <button
                type="button"
                className="button subtle"
                disabled={busy || pickingDir}
                onClick={() => void handleSelectDirectory()}
              >
                {pickingDir ? '选择中…' : '选择文件夹'}
              </button>
            )}
          </div>
          <small id={`${pathInputId}-hint`}>
            请输入运行本地服务的电脑上的 Git 仓库绝对路径，例如 C:\Projects\my-project（粘贴时会自动去除首尾成对引号）。
          </small>
          {dirError && (
            <div className="inline-error" role="alert">
              {dirError}
            </div>
          )}
        </div>
        <div className="callout">项目须已有 Git 提交。工作台会保留你的未提交修改；开始写任务前需要先处理这些修改。</div>
        {actions(busy || submitting, '检查并添加项目')}
      </fieldset>
    </form>
  );
}

export function ProfileForm({ state, busy, mutate, done, profile }: Common & { profile?: RoleProfile }) {
  const intent = useIdempotentIntent();
  const [submitting, setSubmitting] = useState(false);
  const [name, setName] = useState(profile?.name || '');
  const [role, setRole] = useState<RoleProfile['role']>(profile?.role || 'implementer');
  const [provider, setProvider] = useState<RoleProfile['provider']>(profile?.provider || 'codex');
  const [model, setModel] = useState(profile?.model || '');
  const [instructions, setInstructions] = useState(profile?.instructions || '');
  const [enabled, setEnabled] = useState(profile?.enabled ?? true);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!intent.begin()) return;
    setSubmitting(true);
    try {
      const payload = {
        id: profile?.id,
        expectedVersion: profile?.version,
        name,
        role,
        provider,
        model: model || null,
        instructions,
        enabled,
      };
      const path = '/api/profiles';
      const trimmedName = name.trim();
      const result = await mutate(
        path,
        { ...payload, requestId: intent.requestIdForPayload(path, payload) },
        '角色档案已保存',
        { label: '保存角色档案', targetSummary: trimmedName ? `角色「${trimmedName}」` : undefined },
      );
      if (result.ok) {
        intent.clear();
        done();
      } else if (result.outcome === 'rejected') {
        intent.clear();
      }
    } finally {
      setSubmitting(false);
      intent.end();
    }
  }
  return (
    <form onSubmit={submit}>
      <fieldset className="form-fieldset" disabled={busy || submitting}>
        <p className="form-intro">身份和职责可以复用。修改默认配置只影响后续执行，已开始的任务保留原来的版本。</p>
        <Field label="角色名称">
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            maxLength={100}
            placeholder="例如：实现工程师"
          />
        </Field>
        <div className="form-grid">
          <Field label="职责">
            <select value={role} onChange={(e) => setRole(e.target.value as RoleProfile['role'])}>
              {Object.entries(roleLabels).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="默认工具">
            <select value={provider} onChange={(e) => setProvider(e.target.value as RoleProfile['provider'])}>
              {Object.entries(providerLabels).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Field label="模型（可选）" hint="留空沿用工具配置。模型是否可用由工具实际能力决定。">
          <input
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder="沿用工具默认模型"
            maxLength={100}
          />
        </Field>
        <Field label="职责边界与交付要求">
          <textarea
            rows={5}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            maxLength={16000}
            placeholder="说明职责、交付清单与表达偏好。实际权限仍由工具配置落实。"
          />
        </Field>
        <label className="check-row">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          允许给该角色派发新执行
        </label>
        {!state.connections.find((connection) => connection.id === provider)?.dispatchReady && (
          <div className="callout">该工具尚未通过真实执行验证。你可以先保存角色，接入完成后再派单。</div>
        )}
        {actions(busy || submitting, '保存角色档案')}
      </fieldset>
    </form>
  );
}

export function RuleForm({ state, busy, mutate, done, rule }: Common & { rule?: RuleRevision }) {
  const intent = useIdempotentIntent();
  const [submitting, setSubmitting] = useState(false);
  const [scope, setScope] = useState<RuleRevision['scope']>(rule?.scope || 'project');
  const [projectId, setProjectId] = useState(rule ? (rule.projectId ?? '') : state.projects[0]?.id || '');
  const [profileId, setProfileId] = useState(rule?.profileId || state.profiles[0]?.id || '');
  const [kind, setKind] = useState<RuleRevision['kind']>(rule?.kind || 'rule');
  const [content, setContent] = useState(rule?.content || '');
  const [source, setSource] = useState(rule?.source || '用户编辑');
  const [confirmed, setConfirmed] = useState(false);
  const [importError, setImportError] = useState('');
  const history = rule
    ? state.rules
        .filter((item) => item.id === rule.id && item.version < rule.version)
        .sort((a, b) => b.version - a.version)
    : [];
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!intent.begin()) return;
    setSubmitting(true);
    try {
      const payload = {
        id: rule?.id,
        expectedVersion: rule?.version,
        scope,
        projectId: scope === 'global' ? null : projectId || null,
        profileId: scope === 'role' ? profileId : null,
        kind,
        content,
        source,
        confirmed: true,
      };
      const path = '/api/rules';
      const excerpt = summarizeExcerpt(content);
      const result = await mutate(
        path,
        { ...payload, requestId: intent.requestIdForPayload(path, payload) },
        '规则新版本已保存，后续执行采用',
        {
          label: '保存规则版本',
          targetSummary: excerpt ? `${scopeLabels[scope]}规则：“${excerpt}”` : `${scopeLabels[scope]}规则`,
        },
      );
      if (result.ok) {
        intent.clear();
        done();
      } else if (result.outcome === 'rejected') {
        intent.clear();
      }
    } finally {
      setSubmitting(false);
      intent.end();
    }
  }
  async function importFile(file?: File) {
    if (!file) return;
    if (file.size > 64 * 1024) {
      setImportError('文件超过 64 KB，请缩减为当前任务所需的规则。');
      return;
    }
    setImportError('');
    const imported = await file.text();
    if (imported.length > 20000) {
      setImportError('单条规则最多 20,000 个字符，请拆分后导入。');
      return;
    }
    setContent(imported);
    setSource(`Markdown 导入：${file.name}`);
    setConfirmed(false);
  }
  return (
    <form onSubmit={submit}>
      <fieldset className="form-fieldset" disabled={busy || submitting}>
        <p className="form-intro">规则、经验和偏好须由你确认保存。导入文件会先填入下方草稿，已有执行不受修改影响。</p>
        <div className="form-grid">
          <Field label="作用层次">
            <select
              value={scope}
              onChange={(e) => {
                setScope(e.target.value as RuleRevision['scope']);
                setConfirmed(false);
              }}
              disabled={!!rule}
            >
              {Object.entries(scopeLabels).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="内容类型">
            <select value={kind} onChange={(e) => setKind(e.target.value as RuleRevision['kind'])}>
              {Object.entries(kindLabels).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
        </div>
        {scope !== 'global' && (
          <Field
            label={scope === 'role' ? '限制到项目' : '所属项目'}
            hint={scope === 'role' ? '项目经验默认只用于原项目。跨项目共享请明确选择“所有项目”。' : undefined}
          >
            <select
              value={projectId}
              onChange={(e) => {
                setProjectId(e.target.value);
                setConfirmed(false);
              }}
              required={scope === 'project'}
            >
              <option value="">{scope === 'role' ? '所有项目（明确允许共享）' : '请选择项目'}</option>
              {state.projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        {scope === 'role' && (
          <Field label="所属角色">
            <select
              value={profileId}
              onChange={(e) => {
                setProfileId(e.target.value);
                setConfirmed(false);
              }}
              required
            >
              {state.profiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        <Field label="规则内容">
          <textarea
            autoFocus
            rows={7}
            required
            value={content}
            onChange={(e) => {
              setContent(e.target.value);
              setConfirmed(false);
            }}
            maxLength={20000}
            placeholder="例如：文档使用简体中文，结论必须附对应证据。"
          />
        </Field>
        {rule && (
          <details className="original-rule">
            <summary>查看修改前的版本 v{rule.version}</summary>
            <pre>{rule.content}</pre>
          </details>
        )}
        {history.length > 0 && (
          <Field label="从历史版本恢复内容" hint="仅填入草稿，确认后生成新版本，不覆盖旧记录。">
            <select
              defaultValue=""
              onChange={(e) => {
                const previous = history.find((item) => item.revisionId === e.target.value);
                if (previous) {
                  setContent(previous.content);
                  setSource(`用户选择恢复 v${previous.version}；原来源：${previous.source}`);
                  setConfirmed(false);
                }
              }}
            >
              <option value="">选择历史版本…</option>
              {history.map((previous) => (
                <option key={previous.revisionId} value={previous.revisionId}>
                  v{previous.version} · {previous.source}
                </option>
              ))}
            </select>
          </Field>
        )}
        <Field label="来源">
          <input value={source} onChange={(e) => setSource(e.target.value)} required maxLength={500} />
        </Field>
        <label className="import-file">
          导入 Markdown 草稿
          <input
            type="file"
            accept=".md,.markdown,text/markdown,text/plain"
            onChange={(e) => void importFile(e.target.files?.[0])}
          />
        </label>
        {importError && (
          <div className="alert error" role="alert">
            {importError}
          </div>
        )}
        <label className="check-row">
          <input required type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
          我已检查内容与作用范围，确认将其保存为正式规则
        </label>
        {actions(busy || submitting, rule ? '确认保存新版本' : '确认保存规则', !confirmed)}
      </fieldset>
    </form>
  );
}

export function TaskForm({ state, busy, mutate, done }: Common) {
  const intent = useIdempotentIntent();
  const [submitting, setSubmitting] = useState(false);
  const [projectId, setProjectId] = useState(state.projects[0]?.id || '');
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const [criteria, setCriteria] = useState('');
  const [ownerId, setOwnerId] = useState(
    state.profiles.find((profile) => profile.role === 'implementer' && profile.enabled)?.id || '',
  );
  const [reviewerIds, setReviewerIds] = useState<string[]>([]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!intent.begin()) return;
    setSubmitting(true);
    try {
      const payload = { projectId, title, goal, criteria, ownerId, reviewerIds };
      const path = '/api/tasks';
      const trimmedTitle = title.trim();
      const projectName = state.projects.find((project) => project.id === projectId)?.name;
      const targetSummary = trimmedTitle
        ? projectName
          ? `${projectName} / 任务「${trimmedTitle}」`
          : `任务「${trimmedTitle}」`
        : undefined;
      const result = await mutate(
        path,
        { ...payload, requestId: intent.requestIdForPayload(path, payload) },
        '任务已创建，可在详情中检查流程并启动',
        { label: '创建任务', targetSummary },
      );
      if (result.ok) {
        intent.clear();
        done();
      } else if (result.outcome === 'rejected') {
        intent.clear();
      }
    } finally {
      setSubmitting(false);
      intent.end();
    }
  }
  return (
    <form onSubmit={submit}>
      <fieldset className="form-fieldset" disabled={busy || submitting}>
        <Field label="所属项目">
          <select value={projectId} onChange={(e) => setProjectId(e.target.value)} required>
            <option value="">请选择项目</option>
            {state.projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="任务标题">
          <input
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            required
            maxLength={160}
            placeholder="例如：增加 CSV 导出功能"
          />
        </Field>
        <Field label="目标">
          <textarea
            rows={3}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            required
            maxLength={16000}
            placeholder="希望完成什么？请说明范围和必要背景。"
          />
        </Field>
        <Field label="验收条件">
          <textarea
            rows={3}
            value={criteria}
            onChange={(e) => setCriteria(e.target.value)}
            required
            maxLength={16000}
            placeholder="例如：中文不乱码；筛选条件生效；附上测试命令与结果。"
          />
        </Field>
        <Field label="实现负责人">
          <select
            value={ownerId}
            onChange={(e) => {
              setOwnerId(e.target.value);
              setReviewerIds(reviewerIds.filter((id) => id !== e.target.value));
            }}
            required
          >
            <option value="">请选择角色</option>
            {state.profiles
              .filter((profile) => profile.enabled && profile.role === 'implementer')
              .map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name} · {providerLabels[profile.provider]}
                </option>
              ))}
          </select>
        </Field>
        <fieldset className="reviewer-field">
          <legend>
            复核者 <span>可选，最多两位</span>
          </legend>
          {state.profiles
            .filter((profile) => profile.enabled && profile.id !== ownerId && profile.role !== 'implementer')
            .map((profile) => (
              <label key={profile.id} className="check-row">
                <input
                  type="checkbox"
                  checked={reviewerIds.includes(profile.id)}
                  disabled={!reviewerIds.includes(profile.id) && reviewerIds.length >= 2}
                  onChange={(e) =>
                    setReviewerIds(
                      e.target.checked ? [...reviewerIds, profile.id] : reviewerIds.filter((id) => id !== profile.id),
                    )
                  }
                />
                <span>
                  {profile.name}
                  <small>{providerLabels[profile.provider]}</small>
                </span>
              </label>
            ))}
        </fieldset>
        <div className="callout">
          创建任务仅保存计划。启动时会检查目录、角色和工具能力；流程最多包含一次实现与两次复核。
        </div>
        {actions(busy || submitting, '创建任务')}
      </fieldset>
    </form>
  );
}

export function ReworkForm({ state, task, busy, mutate, done }: Common & { task: Task }) {
  const intent = useIdempotentIntent();
  const [submitting, setSubmitting] = useState(false);
  const [goal, setGoal] = useState(task.goal);
  const [criteria, setCriteria] = useState(task.criteria);
  const [ownerId, setOwnerId] = useState(task.ownerId);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!intent.begin()) return;
    setSubmitting(true);
    try {
      const payload = { version: task.version, goal, criteria, ownerId };
      const path = `/api/tasks/${task.id}/rework`;
      const result = await mutate(
        path,
        { ...payload, requestId: intent.requestIdForPayload(path, payload) },
        '返工要求已保存，新一轮执行需重新启动',
        { label: '确认返工并新建轮次', targetSummary: formatTaskTarget(state, task) },
      );
      if (result.ok) {
        intent.clear();
        done();
      } else if (result.outcome === 'rejected') {
        intent.clear();
      }
    } finally {
      setSubmitting(false);
      intent.end();
    }
  }
  return (
    <form onSubmit={submit}>
      <fieldset className="form-fieldset" disabled={busy || submitting}>
        <p className="form-intro">确认后建立新一轮工作。旧成果与复核保留为历史，无法确认停止的执行必须先核实。</p>
        <Field label="本轮实现负责人">
          <select required value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
            <option value="">请选择启用的实现者</option>
            {state.profiles
              .filter(
                (profile) =>
                  profile.enabled && profile.role === 'implementer' && !task.reviewerIds.includes(profile.id),
              )
              .map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name} · {providerLabels[profile.provider]}
                </option>
              ))}
          </select>
        </Field>
        <Field label="本轮目标">
          <textarea rows={5} required value={goal} onChange={(e) => setGoal(e.target.value)} maxLength={16000} />
        </Field>
        <Field label="本轮验收条件">
          <textarea
            rows={4}
            required
            value={criteria}
            onChange={(e) => setCriteria(e.target.value)}
            maxLength={16000}
          />
        </Field>
        {actions(busy || submitting, '确认新一轮要求')}
      </fieldset>
    </form>
  );
}
