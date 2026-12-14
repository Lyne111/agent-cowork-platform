import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RuleRevision } from '../../../packages/protocol/src/index.js';
import {
  ApiError,
  apiFetch,
  newRequestId,
  request,
  subscribeToChanges,
  type AppState,
  type Connection,
} from './api.js';
import {
  makeIntentKey,
  PendingRequestIdContext,
  ProjectForm,
  ProfileForm,
  RuleForm,
  TaskForm,
  ReworkForm,
  type Mutate,
  type MutateResult,
  type PendingRequestIdStore,
  type SettledIntentEvent,
} from './forms.js';
import { AcceptanceForm, ContinueArtifactForm, TaskDetail } from './TaskDetail.js';
import { Board } from './Board.js';
import type { ModalState, Page } from './types.js';
import {
  DispatchNotice,
  downloadText,
  Empty,
  Icon,
  kindLabels,
  Modal,
  PathText,
  providerLabels,
  roleLabels,
  scopeLabels,
  time,
} from './ui.js';

function currentPage(): Page {
  const hash = window.location.hash.slice(1);
  if (hash === 'projects') return { view: 'projects' };
  if (hash.startsWith('tasks/')) {
    const [rawId, queryString = ''] = hash.slice(6).split('?');
    try {
      const taskId = decodeURIComponent(rawId);
      if (!taskId) return { view: 'task', taskId: '' };
      const params = new URLSearchParams(queryString);
      const type = params.get('type');
      const id = params.get('id');
      const focus: Page['focus'] =
        id && (type === 'approval' || type === 'question' || type === 'unverified' || type === 'acceptance')
          ? { kind: type, id }
          : undefined;
      return { view: 'task', taskId, focus };
    } catch {
      // 非法百分号编码不崩溃，转由“未找到该任务”视图兜底
      return { view: 'task', taskId: '' };
    }
  }
  return { view: 'board' };
}

function snapshotEventSeq(snapshot: AppState): number {
  if (
    typeof snapshot.lastEventSeq === 'number' &&
    Number.isSafeInteger(snapshot.lastEventSeq) &&
    snapshot.lastEventSeq >= 0
  ) {
    return snapshot.lastEventSeq;
  }
  return snapshot.events.reduce((max, event) => (event.seq > max ? event.seq : max), 0);
}

type PendingWrite = {
  intentKey: string;
  path: string;
  body: unknown;
  requestId: string;
  label: string;
  targetSummary?: string;
  success: string | ((data: unknown) => string);
  error: string;
};

function extractRequestId(body: unknown): string | undefined {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const value = (body as { requestId?: unknown }).requestId;
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function writeActionLabel(path: string): string {
  if (path.endsWith('/comment')) return '保存讨论记录';
  if (path.endsWith('/start')) return '请求启动任务';
  if (path.endsWith('/accept')) return '提交成果验收';
  if (path.endsWith('/rework')) return '确认返工并新建轮次';
  if (path.endsWith('/continue-artifact')) return '继续当前成果';
  if (path === '/api/profiles') return '保存角色档案';
  if (path === '/api/rules') return '保存规则版本';
  if (path === '/api/tasks') return '创建任务';
  return '提交变更';
}

const terminalRunStatuses = new Set(['succeeded', 'failed', 'stopped']);

/** 依据服务端 stop-all 响应中的 affectedRuns 与 groups，区分已停止和仍待结束确认的执行数量。 */
function formatStopAllSuccess(data: unknown): string {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return '已向停止范围内的任务发出停止请求，结束状态将逐项核对';
  }
  const record = data as { affectedRuns?: unknown; groups?: unknown };
  if (typeof record.affectedRuns !== 'number') {
    return '已向停止范围内的任务发出停止请求，结束状态将逐项核对';
  }
  const affectedRuns = record.affectedRuns;
  if (affectedRuns === 0) return '当前停止范围内没有尚未结束的执行';
  if (!Array.isArray(record.groups)) {
    return `已对范围内的 ${affectedRuns} 条未结束执行发出停止请求，结束状态将逐项核对`;
  }
  let pendingRuns = 0;
  for (const group of record.groups) {
    if (!Array.isArray(group)) continue;
    for (const run of group) {
      if (
        typeof run === 'object' &&
        run !== null &&
        typeof (run as { status?: unknown }).status === 'string' &&
        !terminalRunStatuses.has((run as { status: string }).status)
      ) {
        pendingRuns++;
      }
    }
  }
  const stoppedRuns = Math.max(0, affectedRuns - pendingRuns);
  return `已处理范围内的 ${affectedRuns} 条执行：已停止 ${stoppedRuns} 条，还有 ${pendingRuns} 条等待结束确认`;
}

function capabilityLabel(value: unknown): string {
  const state =
    typeof value === 'object' && value !== null && 'state' in value ? (value as { state: unknown }).state : value;
  return state === 'supported' ? '已验证' : state === 'unsupported' ? '不支持' : '未验证';
}

function ConnectionCard({ connection }: { connection: Connection }) {
  const title = connection.dispatchReady ? '可派单' : connection.installed ? '待验证' : '未安装';
  const capabilities: Record<string, string> = {
    installation: '工具安装',
    protocol: '协议连接',
    authentication: '身份认证',
    createSession: '创建会话',
    submit: '派单',
    approval: '原生审批',
    result: '执行结果',
    cancel: '停止',
    inspectRun: '恢复核对',
    readOnlyReview: '只读复核',
    directoryScope: '目录范围',
    childStop: '子执行停止',
    askUser: '用户提问',
    modelSelection: '模型选择',
    usage: '用量',
  };
  return (
    <article className="connection-card">
      <div className="row-between">
        <div className={`provider-mark provider-${connection.id}`}>
          {connection.id === 'codex'
            ? 'C'
            : connection.id === 'antigravity'
              ? 'A'
              : connection.id === 'opencode'
                ? 'O'
                : 'D'}
        </div>
        <span className={`pill ${connection.dispatchReady ? 'teal' : connection.installed ? 'amber' : ''}`}>
          {title}
        </span>
      </div>
      <h3>{connection.name || providerLabels[connection.id]}</h3>
      <p className="connection-version">
        {connection.installed ? connection.version || '已发现工具，版本未知' : '未发现可执行程序'}
      </p>
      <p className="connection-issue">
        {connection.dispatchReady
          ? '所需能力已通过验证，可用于支持的角色。'
          : connection.issues?.[0] || '真实派单、权限与停止能力尚未验证。'}
      </p>
      <details>
        <summary>查看能力与诊断</summary>
        <dl className="capability-list">
          {Object.entries(connection.capabilities || {}).map(([key, value]) => (
            <div key={key}>
              <dt>{capabilities[key] || key}</dt>
              <dd>{capabilityLabel(value)}</dd>
            </div>
          ))}
        </dl>
        {connection.issues?.length > 1 && (
          <ul className="diagnostic-list">
            {connection.issues.slice(1).map((issue, index) => (
              <li key={index}>{issue}</li>
            ))}
          </ul>
        )}
        <small className="muted">
          {connection.platform} · 检查于 {time(connection.checkedAt)}
        </small>
      </details>
    </article>
  );
}

function ProjectPage({
  state,
  busy,
  mutate,
  open,
  onError,
}: {
  state: AppState;
  busy: boolean;
  mutate: Mutate;
  open: (modal: ModalState) => void;
  onError: (message: string) => void;
}) {
  const [ruleScope, setRuleScope] = useState('all');
  const latestRules = Object.values(
    state.rules.reduce<Record<string, RuleRevision>>((all, rule) => {
      if (!all[rule.id] || all[rule.id].version < rule.version) all[rule.id] = rule;
      return all;
    }, {}),
  );
  async function exportRules() {
    try {
      const response = await apiFetch('/api/rules/export');
      const content = await response.text();
      downloadText('agent-cowork-rules.md', content);
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : '导出规则失败，请检查本地服务状态');
    }
  }
  return (
    <div className="page-stack">
      <section>
        <div className="section-heading">
          <div>
            <h2>工具连接</h2>
            <p>连接状态与执行能力分别记录，确认支持后才允许派单。</p>
          </div>
          <button
            className="button subtle small"
            disabled={busy}
            onClick={() => void mutate('/api/connections/probe', {}, '连接检查已更新')}
          >
            <Icon name="refresh" size={15} />
            重新检测
          </button>
        </div>
        <div className="connection-grid">
          {state.connections.map((connection) => (
            <ConnectionCard key={connection.id} connection={connection} />
          ))}
        </div>
        {!state.connections.length && <div className="callout">尚无连接检查记录，请点击“重新检测”。</div>}
      </section>
      <section className="panel">
        <div className="section-heading">
          <div>
            <h2>
              本地项目 <span className="count">{state.projects.length}</span>
            </h2>
            <p>只在你选择的 Git 项目中组织工作。</p>
          </div>
          <button className="button primary small" onClick={() => open({ type: 'project' })}>
            <Icon name="plus" size={16} />
            添加项目
          </button>
        </div>
        {!state.projects.length ? (
          <Empty title="添加第一个项目">填写服务所在电脑上的 Git 仓库路径，开始定义任务和验收条件。</Empty>
        ) : (
          <div className="project-list">
            {state.projects.map((project) => (
              <div className="project-row" key={project.id}>
                <span className="project-icon">
                  <Icon name="folder" size={21} />
                </span>
                <div className="project-description">
                  <strong>{project.name}</strong>
                  <PathText path={project.path} />
                </div>
                <span className="pill mono">{project.baseCommit.slice(0, 8)}</span>
                <small className="muted">{time(project.createdAt)}</small>
              </div>
            ))}
          </div>
        )}
        <div className="storage-note">
          <Icon name="shield" size={16} />
          <span>
            工作台数据目录：
            <PathText path={state.dataDir} />
          </span>
        </div>
      </section>
      <section className="panel">
        <div className="section-heading">
          <div>
            <h2>
              角色档案 <span className="count">{state.profiles.length}</span>
            </h2>
            <p>按职责分工，工具和模型可以更换。</p>
          </div>
          <button className="button subtle small" onClick={() => open({ type: 'profile' })}>
            <Icon name="plus" size={16} />
            新建角色
          </button>
        </div>
        <div className="profile-grid">
          {state.profiles.map((profile) => (
            <article className={`profile-card ${!profile.enabled ? 'disabled-profile' : ''}`} key={profile.id}>
              <div className="row-between">
                <span className="avatar">{profile.name.slice(0, 1)}</span>
                <span className="pill">{profile.enabled ? roleLabels[profile.role] : '已停用'}</span>
              </div>
              <h3>{profile.name}</h3>
              <p>{profile.instructions || '尚未设置额外职责与交付要求。'}</p>
              <div className="row-between">
                <small className="muted">
                  {providerLabels[profile.provider]} · v{profile.version}
                </small>
                <button className="text-button" onClick={() => open({ type: 'profile', profile })}>
                  编辑档案
                </button>
              </div>
            </article>
          ))}
        </div>
      </section>
      <section className="panel">
        <div className="section-heading">
          <div>
            <h2>
              规则与经验 <span className="count">{latestRules.length}</span>
            </h2>
            <p>经过你确认后保存，后续执行记录采用的版本。</p>
          </div>
          <div className="button-row">
            <button
              className="button subtle small"
              disabled={!latestRules.length || busy}
              title={latestRules.length ? '导出当前生效的规则' : '还没有可导出的规则'}
              onClick={() => void exportRules()}
            >
              <Icon name="download" size={15} />
              导出
            </button>
            <button className="button subtle small" onClick={() => open({ type: 'rule' })}>
              <Icon name="plus" size={16} />
              新增 / 导入
            </button>
          </div>
        </div>
        <div className="filter-tabs" aria-label="规则层次筛选">
          {['all', 'global', 'project', 'role'].map((scope) => (
            <button
              key={scope}
              className={ruleScope === scope ? 'selected' : ''}
              aria-pressed={ruleScope === scope}
              onClick={() => setRuleScope(scope)}
            >
              {scope === 'all' ? '全部' : scopeLabels[scope]}
            </button>
          ))}
        </div>
        {!latestRules.filter((rule) => ruleScope === 'all' || rule.scope === ruleScope).length ? (
          <Empty title="还没有这一层的规则">
            手动保存通用要求、项目约定或角色经验。AI 的建议不会自行成为长期规则。
          </Empty>
        ) : (
          <div className="rule-list">
            {latestRules
              .filter((rule) => ruleScope === 'all' || rule.scope === ruleScope)
              .map((rule) => (
                <article key={rule.id} className="rule-card">
                  <div className="row-between">
                    <div className="button-row">
                      <span className="pill teal">{scopeLabels[rule.scope]}</span>
                      <span className="muted small-text">
                        {kindLabels[rule.kind]} · v{rule.version}
                      </span>
                    </div>
                    <button className="text-button" onClick={() => open({ type: 'rule', rule })}>
                      编辑新版本
                    </button>
                  </div>
                  <p className="preserve-text">{rule.content}</p>
                  <small className="muted">
                    {rule.projectId
                      ? state.projects.find((project) => project.id === rule.projectId)?.name
                      : '所有允许的项目'}
                    {rule.profileId
                      ? ` / ${state.profiles.find((profile) => profile.id === rule.profileId)?.name}`
                      : ''}{' '}
                    · 来源：{rule.source} · {time(rule.createdAt)}
                  </small>
                </article>
              ))}
          </div>
        )}
      </section>
    </div>
  );
}

export function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [page, setPage] = useState<Page>(currentPage);
  const [modal, setModal] = useState<ModalState>(null);
  const [error, setError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [online, setOnline] = useState(false);
  const [loading, setLoading] = useState(true);
  const appliedEventSeqRef = useRef<number | null>(null);
  const nextReadIdRef = useRef(0);
  const minReadIdRef = useRef(0);
  const latestStateRef = useRef<AppState | null>(null);
  const disconnectRef = useRef<(() => void) | null>(null);
  const ensureSubscribedRef = useRef<((snapshot: AppState) => void) | null>(null);
  const activeRefreshRef = useRef<Promise<AppState> | null>(null);
  const pendingRefreshRef = useRef<{
    promise: Promise<AppState>;
    resolve: (state: AppState) => void;
    reject: (reason: unknown) => void;
  } | null>(null);
  const disposedRef = useRef(false);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const retryDelayRef = useRef(500);
  const inFlightRef = useRef(false);
  const intentIdsRef = useRef<Map<string, string>>(new Map());
  const settledListenersRef = useRef<Set<(event: SettledIntentEvent) => void>>(new Set());
  const [pendingWrites, setPendingWrites] = useState<PendingWrite[]>([]);

  const clearPendingIntent = useCallback((intentKey: string) => {
    intentIdsRef.current.delete(intentKey);
    setPendingWrites((current) => current.filter((item) => item.intentKey !== intentKey));
  }, []);

  const notifySettled = useCallback((intentKey: string, path: string, body: unknown, result: MutateResult) => {
    const event: SettledIntentEvent = { intentKey, path, body, result };
    for (const listener of settledListenersRef.current) {
      listener(event);
    }
  }, []);

  const pendingStore = useMemo<PendingRequestIdStore>(
    () => ({
      getRequestId: (intentKey: string) => {
        let requestId = intentIdsRef.current.get(intentKey);
        if (!requestId) {
          requestId = newRequestId();
          intentIdsRef.current.set(intentKey, requestId);
        }
        return requestId;
      },
      clearIntent: clearPendingIntent,
      subscribeSettled: (listener: (event: SettledIntentEvent) => void) => {
        settledListenersRef.current.add(listener);
        return () => {
          settledListenersRef.current.delete(listener);
        };
      },
    }),
    [clearPendingIntent],
  );

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== undefined) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = undefined;
    }
  }, []);

  const runSingleFetch = useCallback(async () => {
    const readId = ++nextReadIdRef.current;
    try {
      const latest = await request<AppState>('/api/state');
      if (disposedRef.current) return latest;
      clearRetryTimer();
      retryDelayRef.current = 500;
      const nextSeq = snapshotEventSeq(latest);
      // 写操作完成后忽略此前已发出的旧读请求；同时绝不应用 lastEventSeq 低于当前展示快照的结果
      if (
        readId < minReadIdRef.current ||
        (appliedEventSeqRef.current !== null && nextSeq < appliedEventSeqRef.current)
      ) {
        return latestStateRef.current ?? latest;
      }
      const hadState = latestStateRef.current !== null;
      appliedEventSeqRef.current = nextSeq;
      latestStateRef.current = latest;
      setState(latest);
      if (!hadState) setError('');
      setRefreshError('');
      setLoading(false);
      ensureSubscribedRef.current?.(latest);
      return latest;
    } catch (caught) {
      if (readId < minReadIdRef.current && latestStateRef.current) {
        return latestStateRef.current;
      }
      if (!disposedRef.current && !pendingRefreshRef.current && retryTimerRef.current === undefined) {
        const delay = retryDelayRef.current;
        retryDelayRef.current = Math.min(delay * 2, 4000);
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = undefined;
          if (disposedRef.current) return;
          void refresh().catch((err) => {
            if (!disposedRef.current) {
              const message = err instanceof Error ? err.message : '连接本地服务失败';
              if (latestStateRef.current) {
                setRefreshError(`刷新最新状态失败（${message}），系统将自动重试。`);
              } else {
                setError(`连接本地服务失败（${message}），系统将自动重试。`);
              }
            }
          });
        }, delay);
      }
      throw caught;
    }
  }, [clearRetryTimer]);

  /** 串行化 /api/state 拉取并将并发触发合并为至多 1 个待执行队列，避免乱序覆盖。 */
  const refresh = useCallback((): Promise<AppState> => {
    if (!activeRefreshRef.current) {
      const run = (async () => {
        try {
          return await runSingleFetch();
        } finally {
          activeRefreshRef.current = null;
          const pending = pendingRefreshRef.current;
          if (pending) {
            pendingRefreshRef.current = null;
            if (disposedRef.current) {
              pending.reject(new Error('页面已关闭'));
            } else {
              void refresh().then(pending.resolve, pending.reject);
            }
          }
        }
      })();
      activeRefreshRef.current = run;
      return run;
    }
    if (!pendingRefreshRef.current) {
      let resolve!: (state: AppState) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<AppState>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      pendingRefreshRef.current = { promise, resolve, reject };
    }
    return pendingRefreshRef.current.promise;
  }, [runSingleFetch]);

  useEffect(() => {
    disposedRef.current = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const runRefresh = () => {
      void refresh().catch((caught) => {
        if (!disposedRef.current) {
          const message = caught instanceof Error ? caught.message : '连接本地服务失败';
          if (latestStateRef.current) {
            setRefreshError(`刷新最新状态失败（${message}），系统将自动重试。`);
          } else {
            setError(`连接本地服务失败（${message}），系统将自动重试。`);
          }
        }
      });
    };
    const scheduleRefresh = () => {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        runRefresh();
      }, 120);
    };
    const handshakeRefresh = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      clearRetryTimer();
      retryDelayRef.current = 500;
      runRefresh();
    };
    // 仅在首次拿到有效快照后建立唯一一条 /api/events 订阅，并在每次握手后同步一次快照
    ensureSubscribedRef.current = (snapshot: AppState) => {
      if (disposedRef.current || disconnectRef.current) return;
      disconnectRef.current = subscribeToChanges(
        snapshotEventSeq(snapshot),
        scheduleRefresh,
        setOnline,
        handshakeRefresh,
      );
    };
    async function connect() {
      try {
        await refresh();
      } catch (caught) {
        if (!disposedRef.current) {
          const message = caught instanceof Error ? caught.message : '连接本地服务失败';
          setError(`连接本地服务失败（${message}），系统将自动重试。`);
        }
      } finally {
        if (!disposedRef.current) setLoading(false);
      }
    }
    void connect();
    const updatePage = () => {
      setPage(currentPage());
      setModal((current) =>
        current && (current.type === 'accept' || current.type === 'rework' || current.type === 'continue-artifact')
          ? null
          : current,
      );
    };
    window.addEventListener('hashchange', updatePage);
    return () => {
      disposedRef.current = true;
      disconnectRef.current?.();
      disconnectRef.current = null;
      ensureSubscribedRef.current = null;
      clearTimeout(timer);
      clearRetryTimer();
      window.removeEventListener('hashchange', updatePage);
    };
  }, [refresh, clearRetryTimer]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 4500);
    return () => clearTimeout(timer);
  }, [notice]);
  const mutate: Mutate = async (path, body, success = '操作已保存', options): Promise<MutateResult> => {
    if (inFlightRef.current) {
      return { ok: false, outcome: 'rejected', error: '操作正在提交中，请稍候。' };
    }
    inFlightRef.current = true;
    setBusy(true);
    setError('');
    const requestId = extractRequestId(body);
    const intentKey = requestId ? makeIntentKey(path, body) : undefined;
    if (requestId && intentKey && !intentIdsRef.current.has(intentKey)) {
      intentIdsRef.current.set(intentKey, requestId);
    }
    let data: unknown;
    try {
      data = await request(path, body);
    } catch (caught) {
      inFlightRef.current = false;
      setBusy(false);
      const isRejected = caught instanceof ApiError && caught.status >= 400 && caught.status < 500;
      const message = caught instanceof Error ? caught.message : '操作失败，请检查服务状态';
      if (isRejected) {
        if (intentKey) clearPendingIntent(intentKey);
        setError(message);
      } else if (requestId && intentKey) {
        const label = options?.label ?? writeActionLabel(path);
        const targetSummary = options?.targetSummary;
        setPendingWrites((current) => {
          const nextItem: PendingWrite = {
            intentKey,
            path,
            body,
            requestId,
            label,
            targetSummary,
            success,
            error: message,
          };
          return [...current.filter((item) => item.intentKey !== intentKey), nextItem];
        });
        setError(`无法确认操作是否已保存（${message}）。如重试，系统将沿用同一次请求编号防止重复写入。`);
      } else {
        setError(
          `无法确认操作是否已保存（${message}）。该操作未绑定请求编号，请先刷新记录核对最新状态后再决定是否重新操作。`,
        );
      }
      const outcomeResult: MutateResult = {
        ok: false,
        outcome: isRejected ? 'rejected' : 'unknown',
        error: message,
        status: caught instanceof ApiError ? caught.status : undefined,
        code: caught instanceof ApiError ? caught.code : undefined,
      };
      if (isRejected && intentKey) notifySettled(intentKey, path, body, outcomeResult);
      return outcomeResult;
    }

    // 写请求已确认成功，立即清理对应的幂等重试状态并阻止旧读请求覆盖本次变更
    if (intentKey) clearPendingIntent(intentKey);
    const successText = typeof success === 'function' ? success(data) : success;
    // 写请求已确认成功，阻止此前已发出的旧读请求应用结果，并单独处理状态刷新
    minReadIdRef.current = nextReadIdRef.current + 1;
    try {
      await refresh();
      setRefreshError('');
      setNotice(successText);
      const result: MutateResult = { ok: true, refreshed: true, data };
      if (intentKey) notifySettled(intentKey, path, body, result);
      return result;
    } catch (refreshCaught) {
      const message = refreshCaught instanceof Error ? refreshCaught.message : '刷新最新状态失败';
      const refreshMessage = `${successText}，但刷新最新状态失败（${message}）。请点击「重试刷新」获取最新记录。`;
      setRefreshError(refreshMessage);
      const result: MutateResult = { ok: true, refreshed: false, data, refreshError: refreshMessage };
      if (intentKey) notifySettled(intentKey, path, body, result);
      return result;
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  };
  function go(next: Page) {
    if (next.view === 'task') {
      const base = `tasks/${encodeURIComponent(next.taskId!)}`;
      const query = next.focus
        ? `?${new URLSearchParams({ type: next.focus.kind, id: next.focus.id }).toString()}`
        : '';
      window.location.hash = `${base}${query}`;
      return;
    }
    window.location.hash = next.view === 'projects' ? 'projects' : 'board';
  }
  function open(next: ModalState) {
    setError('');
    setModal(next);
  }
  async function manualRefresh() {
    setBusy(true);
    clearRetryTimer();
    retryDelayRef.current = 500;
    try {
      await refresh();
      setError('');
      setRefreshError('');
      setNotice('已获取最新记录');
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : '刷新失败';
      if (latestStateRef.current) setRefreshError(`刷新最新状态失败（${message}），系统将自动重试。`);
      else setError(`连接本地服务失败（${message}），系统将自动重试。`);
    } finally {
      setBusy(false);
    }
  }
  const task = page.view === 'task' ? state?.tasks.find((task) => task.id === page.taskId) : undefined;
  const dispatchAvailable = !!state?.connections.some((connection) => connection.dispatchReady);
  // 全局停止的可影响数量由服务端 stopAll 范围统计提供，禁止从 runs 客户端推算
  const stopAll = state?.stopAll;
  const modalTitle =
    modal?.type === 'project'
      ? '添加本地项目'
      : modal?.type === 'task'
        ? '创建任务'
        : modal?.type === 'profile'
          ? modal.profile
            ? '编辑角色档案'
            : '新建角色档案'
          : modal?.type === 'rule'
            ? modal.rule
              ? '修改规则版本'
              : '新增规则或导入草稿'
            : modal?.type === 'accept'
              ? '验收固定成果'
              : modal?.type === 'continue-artifact'
                ? '核对并继续当前成果'
                : '确认返工要求';
  return (
    <PendingRequestIdContext.Provider value={pendingStore}>
      <div className="app-shell">
        <aside className="sidebar">
          <a href="#board" className="brand">
            <span className="brand-mark">
              <span />
              <span />
              <span />
            </span>
            <div>
              <strong>
                CoWork<span>工作台</span>
              </strong>
              <small>让不同的 AI，一起做好工作。</small>
            </div>
          </a>
          <span className="nav-label">工作空间</span>
          <nav aria-label="主要导航">
            <button
              className={page.view === 'board' || page.view === 'task' ? 'active' : ''}
              aria-label={state?.tasks.length ? `任务看板 ${state.tasks.length}` : '任务看板'}
              title="任务看板"
              aria-current={page.view === 'board' || page.view === 'task' ? 'page' : undefined}
              onClick={() => go({ view: 'board' })}
            >
              <Icon name="board" />
              <span>任务看板</span>
              {!!state?.tasks.length && <small>{state.tasks.length}</small>}
            </button>
            <button
              className={page.view === 'projects' ? 'active' : ''}
              aria-label="项目与连接"
              title="项目与连接"
              aria-current={page.view === 'projects' ? 'page' : undefined}
              onClick={() => go({ view: 'projects' })}
            >
              <Icon name="folder" />
              <span>项目与连接</span>
            </button>
          </nav>
          <div className="sidebar-note">
            <span className="eyebrow">协作约定</span>
            <p>
              目标清楚，过程可查。
              <br />
              成果固定，由你验收。
            </p>
            <div className="sidebar-rule" />
            <div className="local-indicator">
              <span className={online ? 'online-dot' : 'offline-dot'} />
              {online ? '本地服务已连接' : loading ? '正在连接服务' : '实时连接已断开'}
            </div>
            <small>v0.2.1</small>
          </div>
        </aside>
        <div className="main-shell">
          <header className="topbar">
            <div className="breadcrumb">
              <span className="workspace-dot" />
              个人工作空间
              <Icon name="arrow" size={13} />
              <strong>
                {page.view === 'projects' ? '项目与连接' : page.view === 'task' ? '任务详情' : '任务看板'}
              </strong>
            </div>
            <div className="topbar-actions">
              <span className="local-badge">
                <Icon name="shield" size={14} />
                本机存储
              </span>
              <button
                className="icon-button"
                disabled={busy || loading}
                aria-label="刷新记录"
                title="刷新记录"
                onClick={() => void manualRefresh()}
              >
                <Icon name="refresh" size={17} />
              </button>
              <span className="user-avatar" aria-label="当前用户">
                你
              </span>
            </div>
          </header>
          <main id="main-content">
            <div className="page-heading">
              <div>
                {page.view === 'task' && (
                  <button className="back-button" onClick={() => go({ view: 'board' })}>
                    <Icon name="back" size={16} />
                    返回任务看板
                  </button>
                )}
                <h1>
                  {page.view === 'projects' ? '项目与连接' : page.view === 'task' ? '任务详情' : '任务看板'}
                  {page.view === 'board' && state && <span className="count">{state.tasks.length}</span>}
                </h1>
                <p>
                  {page.view === 'projects'
                    ? '连接执行工具，定义角色，沉淀可复用的工作方式。'
                    : page.view === 'task'
                      ? '跟踪这一次协作的目标、证据与决定。'
                      : '每一份工作都有负责人、执行记录和明确的验收条件。'}
                </p>
              </div>
              {state && (
                <div className="heading-actions">
                  <div className="dispatch-control">
                    <span
                      className={
                        state.paused ? 'paused-caption' : dispatchAvailable ? 'running-caption' : 'off-caption'
                      }
                    >
                      <span />
                      {state.paused ? '派单已暂停' : dispatchAvailable ? '派单未暂停' : '派单入口未启用'}
                    </span>
                    <button
                      className="button subtle small"
                      disabled={busy}
                      onClick={() =>
                        void mutate(
                          '/api/control/pause',
                          { paused: !state.paused },
                          state.paused
                            ? dispatchAvailable
                              ? '已恢复后续派单'
                              : '已解除暂停，AI 派单仍未启用'
                            : '后续派单已暂停，正在执行的任务会继续',
                        )
                      }
                    >
                      <Icon name={state.paused ? 'play' : 'pause'} size={15} />
                      {state.paused ? '恢复派单' : '暂停派单'}
                    </button>
                  </div>
                  {page.view === 'board' && (
                    <button
                      className="button primary"
                      onClick={() => open(state.projects.length ? { type: 'task' } : { type: 'project' })}
                    >
                      <Icon name="plus" size={17} />
                      {state.projects.length ? '新建任务' : '添加项目'}
                    </button>
                  )}
                </div>
              )}
            </div>
            {error && !modal && (
              <div className="alert error" role="alert">
                <div>{error}</div>
                <button className="icon-button" aria-label="关闭错误提示" onClick={() => setError('')}>
                  <Icon name="close" size={16} />
                </button>
              </div>
            )}
            {refreshError && !modal && (
              <div className="alert warning" role="status">
                <span>{refreshError}</span>
                <button className="text-button" disabled={busy} onClick={() => void manualRefresh()}>
                  重试刷新
                </button>
              </div>
            )}
            {pendingWrites.length > 0 &&
              !modal &&
              pendingWrites.map((item) => {
                const description = item.targetSummary ? `${item.label}（${item.targetSummary}）` : item.label;
                return (
                  <div key={item.intentKey} className="alert warning" role="status">
                    <span>
                      未确认操作「{description}」是否已保存（{item.error}），系统已保留原请求编号，可跨页面安全重试。
                    </span>
                    <div className="button-row">
                      <button
                        className="button small subtle"
                        disabled={busy}
                        aria-label={`重试上次提交：${description}`}
                        onClick={() =>
                          void mutate(item.path, item.body, item.success, {
                            label: item.label,
                            targetSummary: item.targetSummary,
                          })
                        }
                      >
                        重试上次提交
                      </button>
                      <button
                        className="text-button"
                        disabled={busy}
                        aria-label={`放弃本次重试：${description}`}
                        onClick={() => {
                          clearPendingIntent(item.intentKey);
                          setError('');
                        }}
                      >
                        放弃本次重试
                      </button>
                    </div>
                  </div>
                );
              })}
            {notice && (
              <div className="toast" role="status">
                <Icon name="check" size={18} />
                {notice}
              </div>
            )}
            {state?.paused && (
              <div className="alert warning">
                <Icon name="pause" size={18} />
                <span>
                  {stopAll
                    ? stopAll.retryableRuns > 0
                      ? stopAll.intentActive
                        ? `新任务、复核和重试暂不派发。停止范围仍包含 ${stopAll.retryableTasks} 个任务共 ${stopAll.retryableRuns} 条未结束执行可再次请求停止（新增复核不受此停止范围影响）。`
                        : `新任务、复核和重试暂不派发。当前有 ${stopAll.retryableTasks} 个任务共 ${stopAll.retryableRuns} 条未结束执行可请求停止；已发送的执行仍需单独确认停止。`
                      : stopAll.intentActive
                        ? '新任务、复核和重试暂不派发。本轮停止范围内的执行已全部处理，新增复核不受先前停止范围影响。'
                        : '新任务、复核和重试暂不派发。当前没有可停止的活动执行。'
                    : '新任务、复核和重试暂不派发；如需停止范围内尚未结束的执行，可点击右侧按钮由服务端核对处理。'}
                </span>
                <button
                  className="text-button"
                  disabled={busy || (stopAll ? stopAll.retryableRuns === 0 : false)}
                  title={stopAll && stopAll.retryableRuns === 0 ? '当前停止范围内没有未结束的执行需要停止' : undefined}
                  onClick={() => {
                    const confirmMessage = stopAll
                      ? `向停止范围内的 ${stopAll.retryableTasks} 个任务共 ${stopAll.retryableRuns} 条未结束执行请求停止？其余未纳入停止范围的复核或没有未结束执行的任务不会被影响；已有改动保留，未确认结束的工作区继续占用。`
                      : '由服务端核对当前停止范围内的未结束执行并请求停止？已有改动保留，未确认结束的工作区继续占用。';
                    if (window.confirm(confirmMessage)) void mutate('/api/control/stop-all', {}, formatStopAllSuccess);
                  }}
                >
                  {stopAll
                    ? stopAll.retryableRuns > 0
                      ? `请求停止全部（${stopAll.retryableTasks} 个任务 / ${stopAll.retryableRuns} 条执行）`
                      : '请求停止全部（0 项）'
                    : '请求停止全部'}
                </button>
              </div>
            )}
            {state && !dispatchAvailable && page.view !== 'task' && (
              <DispatchNotice onShowTools={page.view === 'board' ? () => go({ view: 'projects' }) : undefined} />
            )}
            {state && !online && !loading && (
              <div className="callout warning">实时更新暂不可用。页面保留最近记录，你可以刷新查看最新状态。</div>
            )}
            {loading ? (
              <div className="loading-state">
                <span className="spinner" />
                <h2>正在连接你的工作台</h2>
                <p>读取项目、任务与执行记录…</p>
              </div>
            ) : !state ? (
              <section className="panel">
                <Empty
                  title="暂时无法连接本地服务"
                  action={
                    <button className="button primary" disabled={busy} onClick={() => void manualRefresh()}>
                      重新连接
                    </button>
                  }
                >
                  请确认服务正在运行，并使用服务提供的本机地址打开页面。
                </Empty>
              </section>
            ) : page.view === 'projects' ? (
              <ProjectPage state={state} busy={busy} mutate={mutate} open={open} onError={setError} />
            ) : page.view === 'task' ? (
              task ? (
                <TaskDetail
                  key={task.id}
                  state={state}
                  task={task}
                  focus={page.focus}
                  busy={busy}
                  mutate={mutate}
                  openAccept={() => open({ type: 'accept', task })}
                  openRework={() => open({ type: 'rework', task })}
                  openContinueArtifact={() => open({ type: 'continue-artifact', task })}
                  toProjects={() => go({ view: 'projects' })}
                />
              ) : (
                <section className="panel">
                  <Empty
                    title="未找到该任务"
                    action={
                      <button className="button primary" onClick={() => go({ view: 'board' })}>
                        返回任务看板
                      </button>
                    }
                  >
                    任务可能不属于当前工作台，请从看板重新选择。
                  </Empty>
                </section>
              )
            ) : (
              <Board state={state} go={go} open={open} />
            )}
          </main>
        </div>
        {modal && state && (
          <Modal
            title={modalTitle}
            close={() => {
              if (!busy) setModal(null);
            }}
            error={error}
          >
            {modal.type === 'project' ? (
              <ProjectForm state={state} busy={busy} mutate={mutate} done={() => setModal(null)} />
            ) : modal.type === 'task' ? (
              <TaskForm state={state} busy={busy} mutate={mutate} done={() => setModal(null)} />
            ) : modal.type === 'profile' ? (
              <ProfileForm
                state={state}
                busy={busy}
                mutate={mutate}
                done={() => setModal(null)}
                profile={modal.profile}
              />
            ) : modal.type === 'rule' ? (
              <RuleForm state={state} busy={busy} mutate={mutate} done={() => setModal(null)} rule={modal.rule} />
            ) : modal.type === 'accept' ? (
              <AcceptanceForm
                state={state}
                task={modal.task}
                busy={busy}
                mutate={mutate}
                onRefresh={refresh}
                clearError={() => setError('')}
                done={() => setModal(null)}
              />
            ) : modal.type === 'continue-artifact' ? (
              <ContinueArtifactForm
                state={state}
                task={modal.task}
                busy={busy}
                mutate={mutate}
                done={() => setModal(null)}
              />
            ) : (
              <ReworkForm state={state} task={modal.task} busy={busy} mutate={mutate} done={() => setModal(null)} />
            )}
          </Modal>
        )}
      </div>
    </PendingRequestIdContext.Provider>
  );
}
