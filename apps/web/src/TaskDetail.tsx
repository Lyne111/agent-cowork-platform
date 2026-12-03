import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { Artifact, Question, Run, Task } from '../../../packages/protocol/src/index.js';
import { apiFetch, type AppState, type QueueBlock, type WebTask } from './api.js';
import { formatTaskTarget, shortTaskId, summarizeExcerpt, useIdempotentIntent, type Mutate } from './forms.js';
import type { TaskFocusTarget } from './types.js';
import {
  downloadBlob,
  Empty,
  Field,
  Icon,
  providerLabels,
  queueBlockLabels,
  runLabels,
  sourceLabels,
  Status,
  taskLabels,
  time,
} from './ui.js';

const LARGE_DIFF_BYTES = 100 * 1024;
const LARGE_DIFF_LINES = 1500;
const DIFF_PREVIEW_LINES = 200;

function measureDiff(diff: string): { bytes: number; lines: number; preview: string } {
  if (!diff) return { bytes: 0, lines: 0, preview: '' };
  const bytes = new TextEncoder().encode(diff).length;
  let lines = 1;
  let previewEnd = diff.length;
  for (let index = 0; index < diff.length; index++) {
    if (diff.charCodeAt(index) === 10) {
      lines++;
      if (lines === DIFF_PREVIEW_LINES + 1 && previewEnd === diff.length) previewEnd = index;
    }
  }
  return { bytes, lines, preview: previewEnd < diff.length ? diff.slice(0, previewEnd) : diff };
}

export function startBlockReason(state: AppState, task: Task): string | null {
  if (state.paused) return '全局派单已暂停，恢复后才能开始新的执行。';
  if (task.frozen) return '此任务已冻结派单，请先核对执行状态。';
  const people = [task.ownerId, ...task.reviewerIds].map((id) => state.profiles.find((profile) => profile.id === id));
  if (people.some((profile) => !profile?.enabled)) return '流程中有已停用或不存在的角色，请先调整角色配置。';
  const unavailable = people.filter(
    (profile) => !state.connections.find((connection) => connection.id === profile?.provider)?.dispatchReady,
  );
  if (unavailable.length)
    return `${[...new Set(unavailable.map((profile) => providerLabels[profile!.provider]))].join('、')} 尚未通过所需能力验证，暂不能启动真实任务。`;
  return null;
}

function QuestionBox({
  question,
  busy,
  mutate,
  focused = false,
}: {
  question: Question;
  busy: boolean;
  mutate: Mutate;
  focused?: boolean;
}) {
  const intent = useIdempotentIntent();
  const [submitting, setSubmitting] = useState(false);
  const [answer, setAnswer] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!intent.begin()) return;
    const submittedAnswer = answer;
    setSubmitting(true);
    try {
      const result = await mutate(
        `/api/questions/${question.id}/respond`,
        { answer: submittedAnswer },
        '回答已保存并提交回传',
      );
      if (result.ok) {
        setAnswer((current) => (current === submittedAnswer ? '' : current));
      }
    } finally {
      setSubmitting(false);
      intent.end();
    }
  }
  return (
    <form
      className={`decision-card${focused ? ' focused-target' : ''}`}
      data-focus-id={`question:${question.id}`}
      onSubmit={submit}
    >
      <span className="eyebrow">等待你的回答</span>
      <p>{question.prompt}</p>
      <Field label="回答">
        <textarea required rows={3} value={answer} onChange={(e) => setAnswer(e.target.value)} maxLength={16000} />
      </Field>
      <button className="button primary small" type="submit" disabled={busy || submitting || !answer.trim()}>
        提交回答
      </button>
    </form>
  );
}

function ReconcileRunBox({
  run,
  busy,
  mutate,
  focused = false,
}: {
  run: Run;
  busy: boolean;
  mutate: Mutate;
  focused?: boolean;
}) {
  const intent = useIdempotentIntent();
  const [submitting, setSubmitting] = useState(false);
  const [evidence, setEvidence] = useState('');
  const trimmed = evidence.trim();
  const invalid = busy || submitting || !trimmed || trimmed.length > 2000;
  async function reconcile(status: 'stopped' | 'failed') {
    if (invalid || !intent.begin()) return;
    setSubmitting(true);
    try {
      const result = await mutate(
        `/api/runs/${encodeURIComponent(run.id)}/reconcile`,
        { status, evidence: trimmed },
        status === 'stopped' ? '已核对并确认原执行已停止' : '已核对并将原执行标记为失败',
      );
      if (result.ok) {
        setEvidence((current) => (current.trim() === trimmed ? '' : current));
      }
    } finally {
      setSubmitting(false);
      intent.end();
    }
  }
  return (
    <form
      className={`decision-card${focused ? ' focused-target' : ''}`}
      data-focus-id={`unverified:${run.id}`}
      onSubmit={(event) => event.preventDefault()}
    >
      <span className="eyebrow">
        执行待核实 · {run.role === 'implement' ? '实现执行' : '复核执行'}（{providerLabels[run.provider]}）
      </span>
      <p>
        原执行结果不明确，后续派单已冻结。请先到对应原生工具（{providerLabels[run.provider]}
        ）核实原执行已停止并确认工作区状态，再填写核对说明。
      </p>
      <dl className="compact-meta">
        <dt>执行编号</dt>
        <dd>
          <code>{run.id}</code>
        </dd>
        {run.nativeSessionId && (
          <>
            <dt>原生会话</dt>
            <dd>
              <code>{run.nativeSessionId}</code>
            </dd>
          </>
        )}
        <dt>工作区</dt>
        <dd className="break-all">{run.workspacePath || '尚未分配'}</dd>
      </dl>
      {run.error && <div className="callout warning">{run.error}</div>}
      <Field
        label="核对说明"
        hint={`必填，最多 2000 字（当前 ${evidence.length}/2000）。核对结果会记入执行证据，不会自动重跑或换人。`}
      >
        <textarea
          required
          rows={3}
          maxLength={2000}
          value={evidence}
          onChange={(e) => setEvidence(e.target.value)}
          placeholder="例如：已在原生工具中确认对应会话已退出，工作区无残留运行进程。"
        />
      </Field>
      <div className="button-row">
        <button
          type="button"
          className="button primary small"
          disabled={invalid}
          onClick={() => void reconcile('stopped')}
        >
          确认已停止
        </button>
        <button
          type="button"
          className="button danger-subtle small"
          disabled={invalid}
          onClick={() => void reconcile('failed')}
        >
          标记为失败
        </button>
      </div>
    </form>
  );
}

type SkipDraft = {
  version: number;
  artifactId: string;
  artifactVersion?: number;
  profileId: string;
  reason: string;
};

function SkipReviewBox({
  task,
  artifactVersion,
  profileId,
  name,
  queuedRun,
  queueBlock,
  endedStatus,
  busy,
  mutate,
}: {
  task: Task;
  artifactVersion?: number;
  profileId: string;
  name: string;
  queuedRun?: Run;
  queueBlock?: QueueBlock;
  endedStatus?: 'succeeded' | 'failed' | 'stopped';
  busy: boolean;
  mutate: Mutate;
}) {
  const intent = useIdempotentIntent();
  const [submitting, setSubmitting] = useState(false);
  /** 将跳过原因与展开时锁定的任务版本/成果/复核者绑定；收起即整份丢弃，避免旧草稿串用到新成果。 */
  const [draft, setDraft] = useState<SkipDraft | null>(null);

  const expanded = draft !== null;
  const artifactChanged = draft !== null && draft.artifactId !== task.artifactId;
  const versionChanged = draft !== null && draft.version !== task.version;
  const reviewerChanged = draft !== null && draft.profileId !== profileId;
  const stale = artifactChanged || versionChanged || reviewerChanged;

  function toggleExpand() {
    if (draft) {
      setDraft(null);
    } else if (task.artifactId) {
      setDraft({
        version: task.version,
        artifactId: task.artifactId,
        artifactVersion,
        profileId,
        reason: '',
      });
    }
  }

  function reconfirmTarget() {
    if (!task.artifactId) return;
    setDraft({
      version: task.version,
      artifactId: task.artifactId,
      artifactVersion,
      profileId,
      reason: '',
    });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!draft || stale || !intent.begin()) return;
    setSubmitting(true);
    try {
      const submittedReason = draft.reason;
      const result = await mutate(
        `/api/tasks/${task.id}/skip-review`,
        {
          version: draft.version,
          profileId: draft.profileId,
          artifactId: draft.artifactId,
          reason: submittedReason,
        },
        '已记录跳过复核的决定，仍需用户验收成果',
      );
      if (result.ok) {
        setDraft(null);
      }
    } finally {
      setSubmitting(false);
      intent.end();
    }
  }
  const heading = queuedRun
    ? queueBlock
      ? `${name} 的复核执行正在排队，当前无法领取`
      : `${name} 的复核执行正在排队等待派发`
    : endedStatus === 'succeeded'
      ? `${name} 的复核执行已结束，但未返回复核意见`
      : endedStatus
        ? `${name} 的复核执行${endedStatus === 'failed' ? '失败' : '已停止'}，未能提交复核意见`
        : `${name} 尚未提交当前成果的复核`;
  return (
    <div className="decision-card">
      <div className="row-between">
        <div>
          <strong className="small-text">{heading}</strong>
          <div>
            <small className="muted">
              当前成果 v{artifactVersion ?? '?'} · 任务 v{task.version}
            </small>
          </div>
        </div>
        <button type="button" className="text-button" onClick={toggleExpand}>
          {expanded ? '收起' : '记录跳过决定'}
        </button>
      </div>
      {queueBlock && (
        <div className="callout warning">
          暂不能领取（{queueBlockLabels[queueBlock.code] || queueBlock.code}）：{queueBlock.message}
        </div>
      )}
      {expanded && draft && (
        <form onSubmit={submit}>
          <fieldset className="form-fieldset" disabled={busy || submitting}>
            <p className="form-intro">
              本次跳过将固定记录针对 <strong>成果 v{draft.artifactVersion ?? '?'}</strong>（任务 v{draft.version}
              ）的决定
              {queuedRun ? '。该复核仍在排队中、尚未发送给工具；确认跳过将同时结束该排队执行，' : '，'}
              不会标记为复核通过，也不会自动验收成果。
            </p>
            {stale && (
              <div className="callout warning" role="alert">
                <div>
                  {artifactChanged
                    ? `成果已更新为 v${artifactVersion ?? '?'}（任务 v${task.version}），此前针对成果 v${draft.artifactVersion ?? '?'} 的跳过决定已失效，请重新确认并填写原因。`
                    : reviewerChanged
                      ? '目标复核者已变更，原跳过决定已失效，请重新确认并填写原因。'
                      : `任务版本已从 v${draft.version} 变更为 v${task.version}（成果 v${artifactVersion ?? '?'}），原跳过决定已失效，请重新确认并填写原因。`}
                </div>
                <div className="diff-guard-actions">
                  <button type="button" className="button small subtle" onClick={reconfirmTarget}>
                    {artifactChanged ? `按最新成果 v${artifactVersion ?? '?'} 重新填写` : '按最新任务状态重新填写'}
                  </button>
                </div>
              </div>
            )}
            <Field label="跳过原因">
              <textarea
                rows={2}
                required
                disabled={busy || submitting || stale}
                value={draft.reason}
                onChange={(e) => setDraft((current) => (current ? { ...current, reason: e.target.value } : null))}
                maxLength={2000}
                placeholder="说明为何在缺少该复核意见的情况下继续进入验收，或建议改用「确认返工」。"
              />
            </Field>
            <button
              type="submit"
              className="button small subtle"
              disabled={busy || submitting || stale || !draft.reason.trim()}
            >
              确认跳过这位复核者
            </button>
          </fieldset>
        </form>
      )}
    </div>
  );
}

function ArtifactCard({
  artifact,
  current,
  focused = false,
}: {
  artifact: Artifact;
  current: boolean;
  focused?: boolean;
}) {
  const [showDiff, setShowDiff] = useState(false);
  const [diffMode, setDiffMode] = useState<'collapsed' | 'preview' | 'full'>('collapsed');
  const [preview, setPreview] = useState<{ path: string; text: string } | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const diffStats = useMemo(() => measureDiff(artifact.diff), [artifact.diff]);
  const isLargeDiff = diffStats.bytes > LARGE_DIFF_BYTES || diffStats.lines > LARGE_DIFF_LINES;

  function toggleDiff() {
    if (showDiff) {
      setShowDiff(false);
      setDiffMode('collapsed');
    } else {
      setShowDiff(true);
    }
  }

  const fileUrl = (path: string) =>
    `/api/artifacts/${encodeURIComponent(artifact.id)}/file?path=${encodeURIComponent(path)}`;
  async function downloadFile(path: string) {
    setError('');
    try {
      const response = await apiFetch(fileUrl(path));
      downloadBlob(path.split('/').at(-1)!, await response.blob());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '下载成果失败');
    }
  }

  async function openFile(path: string) {
    setLoading(true);
    setError('');
    try {
      const response = await apiFetch(fileUrl(path));
      const content = new Uint8Array(await response.arrayBuffer());
      if (content.length > 1024 * 1024) throw new Error('此文件超过 1 MB，请下载后查看。');
      if (content.includes(0)) throw new Error('此文件为二进制内容，请下载后查看。');
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(content);
      } catch {
        throw new Error('此文件不是 UTF-8 文本，请下载后查看。');
      }
      setPreview({ path, text });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '读取文件失败');
    } finally {
      setLoading(false);
    }
  }
  return (
    <article
      className={`artifact-card${focused ? ' focused-target' : ''}`}
      data-focus-id={`acceptance:${artifact.id}`}
      tabIndex={-1}
    >
      <div className="row-between">
        <h4>
          <Icon name="document" />
          成果 v{artifact.version}
        </h4>
        <span className={`pill ${current ? 'teal' : ''}`}>{current ? '当前成果' : '历史版本'}</span>
      </div>
      <p className="preserve-text">{artifact.summary || '未提供成果摘要'}</p>
      <dl className="compact-meta">
        <dt>基准</dt>
        <dd>
          <code>{artifact.baseCommit.slice(0, 12)}</code>
        </dd>
        <dt>哈希</dt>
        <dd>
          <code title={artifact.hash}>{artifact.hash.slice(0, 20)}…</code>
        </dd>
        <dt>保存</dt>
        <dd>{time(artifact.createdAt)}</dd>
      </dl>
      <div className="artifact-actions">
        <button className="button small subtle" onClick={toggleDiff}>
          {showDiff ? '收起补丁' : '查看补丁'}
        </button>
        <span className="muted">
          {artifact.files.length} 个文件
          {isLargeDiff
            ? ` · 补丁约 ${(diffStats.bytes / 1024).toFixed(1)} KB / ${diffStats.lines.toLocaleString()} 行（已默认折叠）`
            : ''}
        </span>
      </div>
      {showDiff &&
        (!isLargeDiff ? (
          <pre className="code-preview">{artifact.diff || '没有记录文本补丁。请检查文件清单及执行证据。'}</pre>
        ) : (
          <>
            <div className="callout warning">
              <strong>超大补丁保护</strong>
              <p>
                当前补丁约 {(diffStats.bytes / 1024).toFixed(1)} KB（共 {diffStats.lines.toLocaleString()} 行），已超过
                100 KB 或 1,500 行上限。为避免卡顿浏览器已默认折叠，建议优先在下方“文件清单”按单文件预览或下载查看。
              </p>
              <div className="button-row diff-guard-actions">
                {diffMode !== 'preview' && (
                  <button type="button" className="button small subtle" onClick={() => setDiffMode('preview')}>
                    仅预览前 {DIFF_PREVIEW_LINES} 行
                  </button>
                )}
                {diffMode !== 'full' && (
                  <button type="button" className="button small subtle" onClick={() => setDiffMode('full')}>
                    展开完整补丁
                  </button>
                )}
                {diffMode !== 'collapsed' && (
                  <button type="button" className="button small subtle" onClick={() => setDiffMode('collapsed')}>
                    折叠补丁内容
                  </button>
                )}
              </div>
            </div>
            {diffMode === 'preview' && (
              <pre className="code-preview">
                {diffStats.preview}
                {'\n\n'}…（仅显示前 {DIFF_PREVIEW_LINES} 行，完整内容共 {diffStats.lines.toLocaleString()} 行）
              </pre>
            )}
            {diffMode === 'full' && <pre className="code-preview">{artifact.diff}</pre>}
          </>
        ))}
      <details>
        <summary>文件清单</summary>
        <ul className="file-list">
          {artifact.files.map((file) => (
            <li key={file.path}>
              <button className="text-button file-name" disabled={loading} onClick={() => void openFile(file.path)}>
                {file.path}
              </button>
              <small>{file.size.toLocaleString()} B</small>
              <button
                type="button"
                className="icon-button"
                aria-label={`下载 ${file.path}`}
                onClick={() => void downloadFile(file.path)}
              >
                <Icon name="download" size={15} />
              </button>
            </li>
          ))}
        </ul>
      </details>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      {preview && (
        <div>
          <div className="row-between">
            <strong>{preview.path}</strong>
            <button className="text-button" onClick={() => setPreview(null)}>
              关闭预览
            </button>
          </div>
          <pre className="code-preview">{preview.text}</pre>
        </div>
      )}
    </article>
  );
}

/** 对齐服务端 Core.skipReview 范围：仅匹配当前流程、负责人代次与成果版本的复核执行。 */
function isCurrentReviewRun(run: Run, task: Task): boolean {
  return (
    run.role === 'review' &&
    run.flow === task.flow &&
    run.ownerGeneration === task.ownerGeneration &&
    run.artifactId === task.artifactId
  );
}

export function TaskDetail({
  state,
  task,
  focus,
  busy,
  mutate,
  openAccept,
  openRework,
  openContinueArtifact,
  toProjects,
}: {
  state: AppState;
  task: WebTask;
  focus?: TaskFocusTarget;
  busy: boolean;
  mutate: Mutate;
  openAccept: () => void;
  openRework: () => void;
  openContinueArtifact: () => void;
  toProjects: () => void;
}) {
  const [tab, setTab] = useState<'activity' | 'artifacts' | 'context'>('activity');
  const [dismissedFocusKey, setDismissedFocusKey] = useState('');
  const lastAutoTabKeyRef = useRef('');
  const handledFocusKeyRef = useRef('');
  const [comment, setComment] = useState('');
  const commentIntent = useIdempotentIntent();
  const startIntent = useIdempotentIntent();
  const [commentSubmitting, setCommentSubmitting] = useState(false);
  const [startSubmitting, setStartSubmitting] = useState(false);
  const project = state.projects.find((project) => project.id === task.projectId);
  const owner = state.profiles.find((profile) => profile.id === task.ownerId);
  const runs = state.runs.filter((run) => run.taskId === task.id);
  const events = state.events.filter((event) => event.taskId === task.id).sort((a, b) => b.seq - a.seq);
  const artifacts = state.artifacts
    .filter((artifact) => artifact.taskId === task.id)
    .sort((a, b) => b.version - a.version);
  const reviews = state.reviews.filter((review) => review.taskId === task.id);
  const approvals = state.approvals.filter((approval) => approval.taskId === task.id && approval.status === 'pending');
  const questions = state.questions.filter((question) => question.taskId === task.id && question.status === 'pending');
  const unverifiedRuns = runs.filter((run) => run.status === 'unverified');
  const stoppingRuns = runs.filter((run) => run.status === 'stopping');
  const currentFlowRuns = runs.filter((run) => run.flow === task.flow);
  const blockedQueuedReviews = currentFlowRuns.filter(
    (run) => isCurrentReviewRun(run, task) && run.status === 'queued' && Boolean(state.queueBlocks?.[run.id]),
  );
  const failedReviewRuns = currentFlowRuns.filter(
    (run) =>
      isCurrentReviewRun(run, task) &&
      ['succeeded', 'failed', 'stopped'].includes(run.status) &&
      !reviews.some((review) => review.artifactId === task.artifactId && review.profileId === run.profileId),
  );
  const changesRequestedReviews = reviews.filter(
    (review) => review.artifactId === task.artifactId && !review.skipped && review.verdict === 'changes_requested',
  );
  const pausedReviewers = task.reviewerIds.filter(
    (id) =>
      !state.profiles.find((profile) => profile.id === id)?.enabled &&
      !reviews.some((review) => review.artifactId === task.artifactId && review.profileId === id),
  );
  const freezeMessage = task.freezeReason === 'error' && events.find((event) => event.type === 'task.blocked')?.text;
  const currentArtifact = task.artifactId ? artifacts.find((artifact) => artifact.id === task.artifactId) : undefined;
  /** 提取当前成果实现执行对应的最新系统级 task.blocked 说明，避免误展示实现未交付兜底文案。 */
  const artifactBlockedMessage =
    !task.frozen && task.status === 'blocked' && currentArtifact
      ? events.find(
          (event) =>
            event.type === 'task.blocked' && event.source === 'system' && event.runId === currentArtifact.runId,
        )?.text
      : undefined;
  const blocked = startBlockReason(state, task);
  const hasActive = runs.some((run) => !['succeeded', 'failed', 'stopped'].includes(run.status));
  const canStart = task.status === 'pending' && !hasActive;
  const canContinueArtifact =
    task.continuable === true && Boolean(task.artifactId) && !['completed', 'cancelled'].includes(task.status);
  const attentionCount = approvals.length + questions.length + unverifiedRuns.length;

  const focusKey = focus ? `${focus.kind}:${focus.id}` : '';
  const focusState = useMemo<{ valid: boolean; notice?: string; openArtifacts?: boolean }>(() => {
    if (!focus) return { valid: false };
    if (focus.kind === 'approval') {
      const record = state.approvals.find((item) => item.taskId === task.id && item.id === focus.id);
      if (!record) return { valid: false, notice: '该原生审批请求已不存在，可能已被清理或不属于当前任务。' };
      if (record.status === 'answered') return { valid: false, notice: '该原生审批请求已处理完成，无需重复操作。' };
      if (record.status === 'expired')
        return { valid: false, notice: '该原生审批请求已过期失效，对应执行可能已结束或待核实。' };
      return { valid: true };
    }
    if (focus.kind === 'question') {
      const record = state.questions.find((item) => item.taskId === task.id && item.id === focus.id);
      if (!record) return { valid: false, notice: '该提问请求已不存在，可能已被清理或不属于当前任务。' };
      if (record.status === 'answered') return { valid: false, notice: '该提问已经回答，无需重复提交。' };
      if (record.status === 'expired')
        return { valid: false, notice: '该提问已过期失效，对应执行可能已停止、结束或待核实。' };
      return { valid: true };
    }
    if (focus.kind === 'unverified') {
      const record = runs.find((item) => item.id === focus.id);
      if (!record) return { valid: false, notice: '对应的待核实执行记录已不存在。' };
      if (record.status !== 'unverified') {
        return {
          valid: false,
          notice: `该执行记录不再处于待核实状态（当前状态：${runLabels[record.status] || record.status}）。`,
        };
      }
      return { valid: true };
    }
    const artifactRecord = artifacts.find((item) => item.id === focus.id);
    const openArtifacts = Boolean(artifactRecord);
    if (task.status === 'awaiting_acceptance' && task.artifactId === focus.id && artifactRecord) {
      return { valid: true, openArtifacts: true };
    }
    if (task.status === 'completed') {
      return { valid: false, openArtifacts, notice: '该成果已完成验收，任务已关闭。' };
    }
    if (task.artifactId && task.artifactId !== focus.id) {
      return { valid: false, openArtifacts, notice: '指向的成果版本已被新版成果替代，请核对当前最新成果。' };
    }
    if (!artifactRecord) {
      return { valid: false, notice: '指向的成果记录不存在或尚未提交。' };
    }
    return {
      valid: false,
      openArtifacts,
      notice: `当前任务状态（${taskLabels[task.status]}）暂不处于该成果待验收阶段。`,
    };
  }, [focus, state.approvals, state.questions, task.id, task.status, task.artifactId, runs, artifacts]);

  useEffect(() => {
    if (!focusKey) {
      lastAutoTabKeyRef.current = '';
      handledFocusKeyRef.current = '';
      return;
    }
    if (focusState.openArtifacts && lastAutoTabKeyRef.current !== focusKey) {
      lastAutoTabKeyRef.current = focusKey;
      if (tab !== 'artifacts') {
        setTab('artifacts');
        return;
      }
    }
    if (!focusState.valid || handledFocusKeyRef.current === focusKey) return;
    const container = document.querySelector<HTMLElement>(`[data-focus-id="${CSS.escape(focusKey)}"]`);
    if (!container) return;
    handledFocusKeyRef.current = focusKey;
    container.scrollIntoView({ block: 'center', behavior: 'smooth' });
    const target =
      focus?.kind === 'question' || focus?.kind === 'unverified'
        ? container.querySelector<HTMLElement>('textarea')
        : focus?.kind === 'approval'
          ? container.querySelector<HTMLElement>('button')
          : container;
    target?.focus({ preventScroll: true });
  }, [focusKey, focus?.kind, focusState.valid, focusState.openArtifacts, tab]);

  // 无论是页面按钮直接重提，还是通过工作台横幅重试确认成功，均仅在输入仍等于已提交正文时清稿
  useEffect(() => {
    const commentPath = `/api/tasks/${task.id}/comment`;
    return commentIntent.subscribeSettled(({ path, body, result }) => {
      if (!result.ok || path !== commentPath || !body || typeof body !== 'object') return;
      const submittedText = (body as { text?: unknown }).text;
      if (typeof submittedText !== 'string') return;
      setComment((current) => (current === submittedText ? '' : current));
    });
  }, [commentIntent.subscribeSettled, task.id]);

  async function addComment(event: FormEvent) {
    event.preventDefault();
    if (!commentIntent.begin()) return;
    const submittedText = comment;
    setCommentSubmitting(true);
    try {
      const path = `/api/tasks/${task.id}/comment`;
      const payload = { text: submittedText };
      const excerpt = summarizeExcerpt(submittedText);
      const result = await mutate(
        path,
        { ...payload, requestId: commentIntent.requestIdForPayload(path, payload) },
        '讨论记录已保存',
        {
          label: '保存讨论记录',
          targetSummary: excerpt ? `${formatTaskTarget(state, task)}：“${excerpt}”` : formatTaskTarget(state, task),
        },
      );
      if (result.ok) {
        commentIntent.clear();
        // 仅当输入框内容仍与本次已提交内容一致时清空，保留发送期间继续输入的新草稿
        setComment((current) => (current === submittedText ? '' : current));
      } else if (result.outcome === 'rejected') {
        commentIntent.clear();
      }
    } finally {
      setCommentSubmitting(false);
      commentIntent.end();
    }
  }
  async function start() {
    if (!startIntent.begin()) return;
    setStartSubmitting(true);
    try {
      const path = `/api/tasks/${task.id}/start`;
      const payload = { version: task.version };
      const result = await mutate(
        path,
        { ...payload, requestId: startIntent.requestIdForPayload(path, payload) },
        '已请求启动，执行状态以工具回执为准',
        { label: '请求启动任务', targetSummary: `${formatTaskTarget(state, task)}（v${task.version}）` },
      );
      if (result.ok || result.outcome === 'rejected') {
        startIntent.clear();
      }
    } finally {
      setStartSubmitting(false);
      startIntent.end();
    }
  }
  return (
    <div className="detail-layout">
      <div className="detail-main">
        <section className="panel task-brief">
          <div className="row-between">
            <span className="eyebrow">
              {project?.name || '项目'} / 第 {task.flow} 轮
            </span>
            <Status value={task.status} />
          </div>
          <h2>{task.title}</h2>
          <p className="preserve-text">{task.goal}</p>
          <div className="acceptance-criteria">
            <span className="eyebrow">
              <Icon name="check" size={15} />
              验收条件
            </span>
            <p className="preserve-text">{task.criteria}</p>
          </div>
          <div className="detail-actions">
            {canStart && (
              <button
                className="button primary"
                onClick={() => void start()}
                disabled={busy || startSubmitting || !!blocked}
                title={blocked || undefined}
              >
                <Icon name="play" size={16} />
                启动任务
              </button>
            )}
            {hasActive && (
              <button
                className="button danger-subtle"
                disabled={busy}
                onClick={() => void mutate(`/api/tasks/${task.id}/stop`, {}, '已请求停止，请等待结束确认')}
              >
                <Icon name="stop" size={16} />
                请求停止
              </button>
            )}
            {task.status === 'awaiting_acceptance' && task.artifactId && (
              <button className="button primary" disabled={busy} onClick={openAccept}>
                <Icon name="check" size={17} />
                验收当前成果
              </button>
            )}
            {canContinueArtifact && (
              <button className="button primary" disabled={busy} onClick={openContinueArtifact}>
                <Icon name="check" size={17} />
                核对并继续当前成果
              </button>
            )}
            {!hasActive && ['pending', 'blocked', 'awaiting_acceptance'].includes(task.status) && (
              <button className="button subtle" disabled={busy} onClick={openRework}>
                {task.status === 'pending' ? '调整任务' : '确认返工'}
              </button>
            )}
            {!['completed', 'cancelled'].includes(task.status) && (
              <button
                className="button subtle"
                disabled={busy}
                onClick={() => {
                  if (window.confirm('确认取消此任务？已有改动会保留，活动执行确认结束前会继续显示待核实。'))
                    void mutate(`/api/tasks/${task.id}/stop`, { cancel: true }, '已记录取消请求');
                }}
              >
                取消任务
              </button>
            )}
          </div>
          {canStart && !blocked && (
            <p className="muted small-text detail-hint">
              计划已保存，点击「启动任务」后将按当前分工创建隔离工作区并开始执行。
            </p>
          )}
          {canStart && blocked && (
            <div className="callout warning">
              {blocked}{' '}
              <button className="text-button" onClick={toProjects}>
                查看项目与连接
              </button>
            </div>
          )}
          {task.frozen && (
            <div className="callout warning">
              {freezeMessage ||
                (unverifiedRuns.length > 0
                  ? '存在待核实执行，后续派单已冻结。请先在下方“需要你处理”区域核对原执行状态；确认结束前，工作区占用将继续保留。'
                  : '后续派单已冻结。确认执行结束前，工作区占用将继续保留。')}
              {canContinueArtifact && ' 若确认保留当前成果，可点击「核对并继续当前成果」核对并解除此次错误冻结。'}
            </div>
          )}
          {stoppingRuns.length > 0 && !unverifiedRuns.length && (
            <div className="callout warning">
              正在向原生工具请求停止当前执行；收到工具终态回执或人工核对前，不会发起新的派单。
            </div>
          )}
          {task.status === 'blocked' && !task.frozen && artifactBlockedMessage && (
            <div className="callout warning">
              {artifactBlockedMessage}{' '}
              <button type="button" className="text-button" onClick={() => setTab('artifacts')}>
                前往成果与复核
              </button>
            </div>
          )}
          {!hasActive &&
            task.status === 'blocked' &&
            !task.frozen &&
            !artifactBlockedMessage &&
            failedReviewRuns.length > 0 && (
              <div className="callout warning">
                复核执行已结束但缺少意见（
                {failedReviewRuns
                  .map((run) => state.profiles.find((profile) => profile.id === run.profileId)?.name || '复核者')
                  .join('、')}
                ）。请前往「成果与复核」记录跳过决定以继续验收，或点击「确认返工」开启新一轮执行。{' '}
                <button type="button" className="text-button" onClick={() => setTab('artifacts')}>
                  前往成果与复核
                </button>
              </div>
            )}
          {task.artifactId && !task.frozen && !artifactBlockedMessage && pausedReviewers.length > 0 && (
            <div className="callout warning">
              指定的复核者已停用。可以重新启用角色继续复核，或在“成果与复核”中记录跳过原因。{' '}
              <button className="text-button" onClick={toProjects}>
                查看角色
              </button>
            </div>
          )}
          {!hasActive &&
            task.status === 'blocked' &&
            !task.frozen &&
            !artifactBlockedMessage &&
            pausedReviewers.length === 0 &&
            failedReviewRuns.length === 0 && (
              <div className="callout warning">
                本轮实现执行未能成功交付成果。请查看「执行与上下文」中的失败原因与证据，确认后可点击「确认返工」调整要求或重新派单。{' '}
                <button type="button" className="text-button" onClick={() => setTab('context')}>
                  查看执行与上下文
                </button>
              </div>
            )}
          {!task.frozen && blockedQueuedReviews.length > 0 && (
            <div className="callout warning">
              <div>
                有 {blockedQueuedReviews.length} 项排队中的复核暂时无法被领取：
                {blockedQueuedReviews
                  .map((run) => {
                    const block = state.queueBlocks?.[run.id];
                    const reviewerName =
                      state.profiles.find((profile) => profile.id === run.profileId)?.name || '复核者';
                    return `${reviewerName}（${queueBlockLabels[block?.code || ''] || block?.code || '不可领取'}：${block?.message || ''}）`;
                  })
                  .join('；')}
                。
              </div>
              <button type="button" className="text-button" onClick={() => setTab('artifacts')}>
                前往成果与复核处理
              </button>
            </div>
          )}
          {task.status === 'awaiting_acceptance' && changesRequestedReviews.length > 0 && (
            <div className="callout warning">
              已有复核者给出“建议修改”意见。请先查看「成果与复核」中的具体反馈；若采纳修改意见请点击「确认返工」，若确认可接受仍可直接点击「验收当前成果」。{' '}
              <button type="button" className="text-button" onClick={() => setTab('artifacts')}>
                查看复核意见
              </button>
            </div>
          )}
          {focusState.notice && dismissedFocusKey !== focusKey && (
            <div className="callout warning" role="status">
              <div className="row-between">
                <span>{focusState.notice}</span>
                <button type="button" className="text-button" onClick={() => setDismissedFocusKey(focusKey)}>
                  关闭提示
                </button>
              </div>
            </div>
          )}
        </section>
        {attentionCount > 0 && (
          <section className="panel">
            <div className="section-heading">
              <h3>
                <Icon name="inbox" />
                需要你处理
              </h3>
              <span className="count">{attentionCount}</span>
            </div>
            {unverifiedRuns.map((run) => (
              <ReconcileRunBox
                key={run.id}
                run={run}
                busy={busy}
                mutate={mutate}
                focused={focus?.kind === 'unverified' && focus.id === run.id}
              />
            ))}
            {approvals.map((approval) => (
              <div
                className={`decision-card${focus?.kind === 'approval' && focus.id === approval.id ? ' focused-target' : ''}`}
                data-focus-id={`approval:${approval.id}`}
                key={approval.id}
              >
                <span className="eyebrow">原生审批 · {approval.kind}</span>
                <p className="preserve-text">{approval.prompt}</p>
                <div className="button-row">
                  {approval.options.map((option) => (
                    <button
                      key={option}
                      className="button small subtle"
                      disabled={busy}
                      onClick={() =>
                        void mutate(
                          `/api/approvals/${approval.id}/respond`,
                          { answer: option },
                          '审批决定已保存并提交回传',
                        )
                      }
                    >
                      {option}
                    </button>
                  ))}
                </div>
                <small className="muted">此决定只回应当前审批请求，不代表任务验收。</small>
              </div>
            ))}
            {questions.map((question) => (
              <QuestionBox
                key={question.id}
                question={question}
                busy={busy}
                mutate={mutate}
                focused={focus?.kind === 'question' && focus.id === question.id}
              />
            ))}
          </section>
        )}
        <section className="panel detail-tabs">
          <div className="tabs" role="tablist" aria-label="任务内容">
            {(
              [
                ['activity', '活动与讨论', events.length],
                ['artifacts', '成果与复核', artifacts.length],
                ['context', '执行与上下文', runs.length],
              ] as const
            ).map(([id, name, count]) => (
              <button
                key={id}
                role="tab"
                aria-selected={tab === id}
                onClick={() => setTab(id)}
                className={tab === id ? 'selected' : ''}
              >
                {name}
                <span>{count}</span>
              </button>
            ))}
          </div>
          {tab === 'activity' && (
            <div className="tab-content">
              <form className="comment-form" onSubmit={addComment}>
                <label htmlFor="task-comment" className="sr-only">
                  补充任务讨论
                </label>
                <textarea
                  id="task-comment"
                  rows={3}
                  maxLength={16000}
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                  placeholder="补充背景或记录决定。讨论与 @ 提及不会自动派单。"
                />
                <div className="row-between">
                  <small className="muted">任务变更请通过明确的返工或派单操作确认。</small>
                  <button
                    type="submit"
                    className="button small subtle"
                    disabled={busy || commentSubmitting || !comment.trim()}
                    title={comment.trim() ? undefined : '先输入讨论内容'}
                  >
                    记录讨论
                  </button>
                </div>
              </form>
              {!events.length ? (
                <Empty title="还没有活动记录">开始工作后，用户操作、AI 汇报和工具回执会分别标明来源。</Empty>
              ) : (
                <ol className="timeline">
                  {events.map((event) => (
                    <li key={event.id}>
                      <div className={`timeline-marker source-${event.source}`} />
                      <div className="timeline-body">
                        <div className="row-between">
                          <span className={`source-label source-${event.source}`}>{sourceLabels[event.source]}</span>
                          <time>{time(event.createdAt)}</time>
                        </div>
                        <p className="preserve-text">{event.text || event.type}</p>
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}
          {tab === 'artifacts' && (
            <div className="tab-content">
              {!artifacts.length ? (
                <Empty title="成果尚未提交">成果将保存为固定版本，连同文件清单、哈希与执行证据一起交给复核者。</Empty>
              ) : (
                artifacts.map((artifact) => (
                  <ArtifactCard
                    key={artifact.id}
                    artifact={artifact}
                    current={artifact.id === task.artifactId}
                    focused={focus?.kind === 'acceptance' && focus.id === artifact.id}
                  />
                ))
              )}
              {reviews.length > 0 && (
                <div className="reviews">
                  <h3>复核意见</h3>
                  {reviews.map((review) => (
                    <article className="review-card" key={review.id}>
                      <div className="row-between">
                        <strong>
                          {state.profiles.find((profile) => profile.id === review.profileId)?.name || '复核者'}
                        </strong>
                        <span className={`pill ${review.verdict === 'pass' ? 'teal' : 'amber'}`}>
                          {review.skipped ? '用户已跳过' : review.verdict === 'pass' ? '建议通过' : '建议修改'}
                        </span>
                      </div>
                      <small className="muted">
                        成果 v{state.artifacts.find((artifact) => artifact.id === review.artifactId)?.version || '?'} ·{' '}
                        {review.artifactId === task.artifactId ? '当前版本' : '历史版本'} · {time(review.createdAt)}
                      </small>
                      <p className="preserve-text">{review.text}</p>
                    </article>
                  ))}
                </div>
              )}
              {task.artifactId &&
                !task.frozen &&
                !['completed', 'cancelled'].includes(task.status) &&
                task.reviewerIds
                  .filter(
                    (id) =>
                      !reviews.some((review) => review.profileId === id && review.artifactId === task.artifactId) &&
                      !runs.some(
                        (run) =>
                          run.profileId === id &&
                          run.flow === task.flow &&
                          !['succeeded', 'failed', 'stopped'].includes(run.status) &&
                          !(run.status === 'queued' && isCurrentReviewRun(run, task)),
                      ),
                  )
                  .map((id) => {
                    const queuedRun = currentFlowRuns.find(
                      (run) => run.profileId === id && isCurrentReviewRun(run, task) && run.status === 'queued',
                    );
                    const endedRun = currentFlowRuns.find(
                      (run) =>
                        run.profileId === id &&
                        isCurrentReviewRun(run, task) &&
                        ['succeeded', 'failed', 'stopped'].includes(run.status),
                    );
                    const queueBlock = queuedRun ? state.queueBlocks?.[queuedRun.id] : undefined;
                    return (
                      <SkipReviewBox
                        key={id}
                        task={task}
                        artifactVersion={artifacts.find((artifact) => artifact.id === task.artifactId)?.version}
                        profileId={id}
                        name={state.profiles.find((profile) => profile.id === id)?.name || '复核者'}
                        queuedRun={queuedRun}
                        queueBlock={queueBlock}
                        endedStatus={endedRun?.status as 'succeeded' | 'failed' | 'stopped' | undefined}
                        busy={busy}
                        mutate={mutate}
                      />
                    );
                  })}
              {state.acceptances
                .filter((acceptance) => acceptance.taskId === task.id)
                .map((acceptance) => (
                  <div className="callout success" key={acceptance.id}>
                    <strong>
                      用户已验收成果 v
                      {state.artifacts.find((artifact) => artifact.id === acceptance.artifactId)?.version}
                    </strong>
                    <p>{acceptance.comment || '未填写附加意见'}</p>
                    <small>{time(acceptance.createdAt)} · 代码未自动合并或推送</small>
                  </div>
                ))}
            </div>
          )}
          {tab === 'context' && (
            <div className="tab-content">
              {!runs.length ? (
                <Empty title="还没有执行记录">派单时将保存本轮角色、规则、目标、成果引用及权限配置。</Empty>
              ) : (
                [...runs].reverse().map((run) => (
                  <article className="run-card" key={run.id}>
                    <div className="row-between">
                      <strong>
                        {run.role === 'implement' ? '实现执行' : '复核执行'} · 第 {run.flow} 轮
                      </strong>
                      <Status value={run.status} run />
                    </div>
                    <p className="muted">
                      {providerLabels[run.provider]} · {run.model || '模型未知 / 沿用工具配置'}
                    </p>
                    <dl className="compact-meta">
                      <dt>开始</dt>
                      <dd>{time(run.createdAt)}</dd>
                      <dt>用量</dt>
                      <dd>
                        {run.usage
                          ? `${run.usage.inputTokens ?? '未知'} 输入 / ${run.usage.outputTokens ?? '未知'} 输出 token · ${run.usage.complete ? '完整' : '不完整'}记录`
                          : '未知（未收到工具用量）'}
                      </dd>
                      <dt>工作区</dt>
                      <dd className="break-all">{run.workspacePath || '尚未分配'}</dd>
                    </dl>
                    {run.status === 'queued' && state.queueBlocks?.[run.id] && (
                      <div className="callout warning">
                        暂不能领取（{queueBlockLabels[state.queueBlocks[run.id].code] || state.queueBlocks[run.id].code}
                        ）：{state.queueBlocks[run.id].message}
                      </div>
                    )}
                    {run.status === 'unverified' && (
                      <div className="callout warning">
                        此执行结果待核实，请在上方“需要你处理”区域填写核对说明并确认原执行状态。
                      </div>
                    )}
                    {run.error && <div className="callout warning">{run.error}</div>}
                    {run.evidence && (
                      <details>
                        <summary>工具执行证据</summary>
                        <pre className="code-preview">{run.evidence}</pre>
                      </details>
                    )}
                    <details>
                      <summary>本轮上下文快照</summary>
                      <div className="context-snapshot">
                        <h4>目标与验收条件</h4>
                        <p className="preserve-text">{run.context.goal}</p>
                        <p className="preserve-text">{run.context.criteria}</p>
                        <h4>
                          角色 v{run.context.profile.version} · {run.context.profile.name}
                        </h4>
                        <p className="preserve-text">{run.context.profile.instructions || '无额外职责说明'}</p>
                        <h4>采用的规则</h4>
                        {run.context.rules.length ? (
                          run.context.rules.map((rule) => (
                            <div className="snapshot-rule" key={rule.revisionId}>
                              <small>
                                v{rule.version} · {rule.source}
                              </small>
                              <p className="preserve-text">{rule.content}</p>
                            </div>
                          ))
                        ) : (
                          <p className="muted">无适用的已确认规则</p>
                        )}
                        <h4>已确认决定</h4>
                        {run.context.decisions.length ? (
                          <ul>
                            {run.context.decisions.map((decision, index) => (
                              <li key={index}>{decision}</li>
                            ))}
                          </ul>
                        ) : (
                          <p className="muted">未附加决定</p>
                        )}
                        <small className="break-all muted">快照哈希：{run.context.hash}</small>
                      </div>
                    </details>
                  </article>
                ))
              )}
            </div>
          )}
        </section>
      </div>
      <aside className="detail-aside">
        <section className="panel">
          <h3>本次分工</h3>
          <div className="person-row">
            <span className="avatar">{owner?.name.slice(0, 1) || '?'}</span>
            <div>
              <strong>{owner?.name || '未指定'}</strong>
              <small>实现负责人 · {owner ? providerLabels[owner.provider] : '未知工具'}</small>
            </div>
          </div>
          {task.reviewerIds.map((id) => {
            const profile = state.profiles.find((profile) => profile.id === id);
            return (
              <div className="person-row" key={id}>
                <span className="avatar reviewer">{profile?.name.slice(0, 1) || '?'}</span>
                <div>
                  <strong>{profile?.name || '未知角色'}</strong>
                  <small>独立复核 · {profile ? providerLabels[profile.provider] : '未知工具'}</small>
                </div>
              </div>
            );
          })}
          {!task.reviewerIds.length && <p className="muted small-text">未指定复核者；实现结束后仍需你验收。</p>}
          <div className="divider" />
          <dl className="compact-meta vertical">
            <dt>所属项目</dt>
            <dd>{project?.name || '未知项目'}</dd>
            <dt>任务编号</dt>
            <dd>
              <code title={task.id}>#{shortTaskId(task.id)}</code>
            </dd>
            <dt>基准版本</dt>
            <dd>
              <code>{project?.baseCommit.slice(0, 12) || '未知'}</code>
            </dd>
            <dt>任务版本</dt>
            <dd>v{task.version}</dd>
            <dt>最近更新</dt>
            <dd>{time(task.updatedAt)}</dd>
          </dl>
        </section>
        <section className="info-card">
          <Icon name="shield" size={22} />
          <h4>由你决定完成</h4>
          <p>工具结束执行后，还需要检查成果与复核意见。验收只接受这一版成果，不会自动合并代码。</p>
        </section>
        {unverifiedRuns.length > 0 && (
          <div className="callout warning">
            存在 {unverifiedRuns.length}{' '}
            条待核实执行。请先检查原工具确认已停止，并在“需要你处理”区域提交核对说明；当前不会自动重跑或换人。
          </div>
        )}
      </aside>
    </div>
  );
}

export function AcceptanceForm({
  state,
  task,
  busy,
  mutate,
  onRefresh,
  clearError,
  done,
}: {
  state: AppState;
  task: WebTask;
  busy: boolean;
  mutate: Mutate;
  onRefresh: () => Promise<AppState>;
  clearError: () => void;
  done: () => void;
}) {
  const intent = useIdempotentIntent();
  const [targetTask, setTargetTask] = useState(task);
  const [submitting, setSubmitting] = useState(false);
  const [refreshingLatest, setRefreshingLatest] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const [staleConflict, setStaleConflict] = useState(false);
  const [comment, setComment] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const liveTask = state.tasks.find((item) => item.id === targetTask.id);
  const liveChanged = Boolean(
    liveTask && (liveTask.version !== targetTask.version || liveTask.artifactId !== targetTask.artifactId),
  );
  const stale = staleConflict || liveChanged;
  const notAwaiting = targetTask.status !== 'awaiting_acceptance';
  const artifact = state.artifacts.find((artifact) => artifact.id === targetTask.artifactId);

  async function viewLatestArtifact() {
    setRefreshingLatest(true);
    setRefreshError('');
    try {
      const latest = await onRefresh();
      const nextTask = latest.tasks.find((item) => item.id === targetTask.id);
      if (nextTask) setTargetTask(nextTask);
      setStaleConflict(false);
      setConfirmed(false);
      intent.clear();
      clearError();
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : '连接本地服务失败';
      setRefreshError(`刷新最新成果失败（${message}），请重试。`);
    } finally {
      setRefreshingLatest(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (stale || notAwaiting || !intent.begin()) return;
    setSubmitting(true);
    try {
      const path = `/api/tasks/${targetTask.id}/accept`;
      const payload = { version: targetTask.version, artifactId: targetTask.artifactId, comment };
      const result = await mutate(
        path,
        { ...payload, requestId: intent.requestIdForPayload(path, payload) },
        '已验收指定成果版本',
        {
          label: '提交成果验收',
          targetSummary: `${formatTaskTarget(state, targetTask)} 成果 v${artifact?.version ?? '?'}`,
        },
      );
      if (result.ok) {
        intent.clear();
        done();
      } else if (result.outcome === 'rejected') {
        intent.clear();
        if (result.code === 'STALE_VERSION' || result.code === 'STALE_ARTIFACT') {
          setStaleConflict(true);
          setConfirmed(false);
        }
      }
    } finally {
      setSubmitting(false);
      intent.end();
    }
  }
  return (
    <form onSubmit={submit}>
      <fieldset className="form-fieldset" disabled={busy || submitting}>
        <p className="form-intro">
          你正在验收 <strong>{targetTask.title}</strong>（<code>#{shortTaskId(targetTask.id)}</code>）的成果{' '}
          <strong>v{artifact?.version ?? '?'}</strong>
          。如成果在打开此页面后发生变化，服务会拒绝过期的验收。
        </p>
        {stale && (
          <div className="callout warning" role="alert">
            <div>
              任务版本或固定成果已更新，当前弹窗中的成果（v{artifact?.version ?? '?'}，任务 v{targetTask.version}
              ）已过期。原验收意见已保留，请先查看最新成果后再重新确认。
            </div>
            <div className="diff-guard-actions">
              <button
                type="button"
                className="button small subtle"
                disabled={busy || submitting || refreshingLatest}
                onClick={() => void viewLatestArtifact()}
              >
                {refreshingLatest ? '正在刷新…' : '查看最新成果'}
              </button>
            </div>
          </div>
        )}
        {refreshError && (
          <div className="inline-error" role="alert">
            {refreshError}
          </div>
        )}
        {!stale && notAwaiting && (
          <div className="callout warning" role="alert">
            当前任务状态已变更为「{taskLabels[targetTask.status]}」，不再处于该成果待验收阶段。
          </div>
        )}
        <div className="callout">
          <strong>成果摘要</strong>
          <p className="preserve-text">{artifact?.summary || '无摘要'}</p>
          <small className="break-all">哈希：{artifact?.hash}</small>
        </div>
        <Field label="验收意见（可选）">
          <textarea autoFocus rows={4} value={comment} onChange={(e) => setComment(e.target.value)} maxLength={16000} />
        </Field>
        <label className="check-row">
          <input
            type="checkbox"
            required
            disabled={stale || notAwaiting}
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
          />
          我已检查对应成果、证据和复核意见，确认接受这一版
        </label>
        <div className="form-actions">
          <button
            type="submit"
            className="button primary"
            disabled={busy || submitting || refreshingLatest || stale || notAwaiting || !confirmed || !artifact}
          >
            确认通过验收
          </button>
        </div>
      </fieldset>
    </form>
  );
}

export function ContinueArtifactForm({
  state,
  task,
  busy,
  mutate,
  done,
}: {
  state: AppState;
  task: WebTask;
  busy: boolean;
  mutate: Mutate;
  done: () => void;
}) {
  const intent = useIdempotentIntent();
  const [submitting, setSubmitting] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const artifact = state.artifacts.find((item) => item.id === task.artifactId);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!task.artifactId || !intent.begin()) return;
    setSubmitting(true);
    try {
      const path = `/api/tasks/${encodeURIComponent(task.id)}/continue-artifact`;
      const payload = { version: task.version, artifactId: task.artifactId };
      const result = await mutate(
        path,
        { requestId: intent.requestIdForPayload(path, payload), ...payload },
        '已核对当前成果并解除此次错误冻结，可继续处理缺失的复核意见',
        {
          label: '继续当前成果',
          targetSummary: `${formatTaskTarget(state, task)} 成果 v${artifact?.version ?? '?'}`,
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
  return (
    <form onSubmit={submit}>
      <fieldset className="form-fieldset" disabled={busy || submitting}>
        <p className="form-intro">
          正在核对任务 <strong>{task.title}</strong>（<code>#{shortTaskId(task.id)}</code> · 任务 v{task.version}
          ）的当前成果 <strong>v{artifact?.version ?? '?'}</strong>
          。服务端将重新验证当前流程、负责人代次、成果哈希与历史错误证据；核对通过后仅解除这一次错误冻结，保留其他复核者的已有执行，不影响主动停止造成的冻结。
        </p>
        <div className="callout">
          <strong>成果摘要</strong>
          <p className="preserve-text">{artifact?.summary || '无摘要'}</p>
          <small className="break-all">哈希：{artifact?.hash || '未找到对应成果记录'}</small>
        </div>
        <label className="check-row">
          <input type="checkbox" required checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
          我已核对当前成果信息，确认解除此次错误冻结并继续处理
        </label>
        <div className="form-actions">
          <button type="submit" className="button primary" disabled={busy || submitting || !confirmed || !artifact}>
            确认核对并继续
          </button>
        </div>
      </fieldset>
    </form>
  );
}
