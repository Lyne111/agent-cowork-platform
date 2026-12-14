import {
  cloneElement,
  isValidElement,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import type { RunStatus, TaskStatus } from '../../../packages/protocol/src/index.js';

export const taskLabels: Record<TaskStatus, string> = {
  pending: '待分配',
  running: '执行中',
  blocked: '被阻塞',
  awaiting_acceptance: '待验收',
  completed: '已完成',
  cancelled: '已取消',
};
export const runLabels: Record<RunStatus, string> = {
  queued: '排队',
  sending: '发送中',
  accepted: '已接受',
  running: '运行中',
  waiting_user: '等待用户',
  stopping: '停止中',
  succeeded: '执行成功',
  failed: '执行失败',
  stopped: '已停止',
  unverified: '待核实',
};
export const providerLabels: Record<string, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  'deepseek-harness': 'DeepSeek Harness',
  opencode: 'OpenCode',
};
export const roleLabels: Record<string, string> = {
  implementer: '实现者',
  reviewer: '代码复核者',
  acceptance: '验收检查者',
};
export const sourceLabels: Record<string, string> = {
  user: '用户发出',
  agent: 'AI 汇报',
  tool: '工具确认',
  system: '系统记录',
};
export const scopeLabels: Record<string, string> = { global: '全局', project: '项目', role: '角色' };
export const kindLabels: Record<string, string> = {
  rule: '规则',
  preference: '偏好',
  fact: '事实',
  experience: '经验',
};
export const queueBlockLabels: Record<string, string> = {
  paused: '全局派单已暂停',
  profile_disabled: '角色已停用',
  provider_unavailable: '工具暂不可派单',
  task_frozen: '任务已冻结',
  cancel_requested: '任务已请求取消',
};

export function time(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf())
    ? value
    : new Intl.DateTimeFormat('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(parsed);
}
export function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const paths: Record<string, ReactNode> = {
    copy: (
      <>
        <rect x="9" y="9" width="12" height="12" rx="2" />
        <path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" />
      </>
    ),
    list: (
      <>
        <path d="M9 6h11M9 12h11M9 18h11" />
        <path d="M4 6h.01M4 12h.01M4 18h.01" />
      </>
    ),
    board: (
      <>
        <rect x="3" y="3" width="7" height="18" rx="2" />
        <rect x="14" y="3" width="7" height="10" rx="2" />
        <path d="M14 17h7M14 21h7" />
      </>
    ),
    folder: <path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />,
    plus: <path d="M12 5v14M5 12h14" />,
    arrow: <path d="m9 5 7 7-7 7" />,
    back: <path d="m14 5-7 7 7 7M7 12h14" />,
    search: (
      <>
        <circle cx="10.5" cy="10.5" r="6.5" />
        <path d="m16 16 5 5" />
      </>
    ),
    play: <path d="m8 4 12 8-12 8V4Z" />,
    pause: (
      <>
        <path d="M8 5v14M16 5v14" />
      </>
    ),
    refresh: (
      <>
        <path d="M20 11a8 8 0 0 0-14-5L3 9m0-6v6h6M4 13a8 8 0 0 0 14 5l3-3m0 6v-6h-6" />
      </>
    ),
    check: <path d="m5 12 4 4L19 6" />,
    close: <path d="m6 6 12 12M6 18 18 6" />,
    activity: <path d="M3 12h4l3-8 4 16 3-8h4" />,
    shield: (
      <>
        <path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Z" />
        <path d="m8 12 3 3 5-6" />
      </>
    ),
    document: (
      <>
        <path d="M14 3H5v18h14V8l-5-5Zm0 0v5h5M8 12h8M8 16h6" />
      </>
    ),
    clock: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </>
    ),
    stop: <rect x="5" y="5" width="14" height="14" rx="2" />,
    inbox: (
      <>
        <path d="m6 3-3 9v8h18v-8l-3-9H6Z" />
        <path d="M3 12h5l2 3h4l2-3h5" />
      </>
    ),
    download: (
      <>
        <path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5" />
      </>
    ),
  };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name] || paths.document}
    </svg>
  );
}

export function Status({ value, run = false }: { value: TaskStatus | RunStatus; run?: boolean }) {
  return (
    <span className={`status status-${value}`}>
      <span className="status-dot" />
      {run ? runLabels[value as RunStatus] : taskLabels[value as TaskStatus]}
    </span>
  );
}

/** Shortens a long path in the middle, keeping its root and as many trailing folders as fit. */
export function shortenPath(path: string, max = 48): string {
  if (path.length <= max) return path;
  const sep = path.includes('\\') && !path.includes('/') ? '\\' : '/';
  const parts = path.split(sep);
  const absolute = parts[0] === '';
  const head = absolute ? sep + (parts[1] ?? '') : parts[0];
  const first = absolute ? 2 : 1;
  if (parts.length - first < 2) return path;
  let tail = parts[parts.length - 1];
  for (let i = parts.length - 2; i >= first; i--) {
    const next = parts[i] + sep + tail;
    if (head.length + next.length + 3 > max) break;
    tail = next;
  }
  return `${head}${sep}…${sep}${tail}`;
}

/** A path shown shortened, with the full path on hover and a copy button. If copying fails, the full path is shown for manual selection. */
export function PathText({ path }: { path: string }) {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (copy !== 'copied') return;
    const timer = setTimeout(() => setCopy('idle'), 1800);
    return () => clearTimeout(timer);
  }, [copy]);
  async function copyPath() {
    try {
      await navigator.clipboard.writeText(path);
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  }
  return (
    <span className={copy === 'failed' ? 'path-text expanded' : 'path-text'}>
      <code title={path}>{copy === 'failed' ? path : shortenPath(path)}</code>
      <button
        type="button"
        className="icon-button copy-button"
        aria-label="复制完整路径"
        title="复制完整路径"
        onClick={() => void copyPath()}
      >
        <Icon name={copy === 'copied' ? 'check' : 'copy'} size={14} />
      </button>
      <span className="copy-status" role="status">
        {copy === 'copied' ? '已复制' : copy === 'failed' ? '无法访问剪贴板，请手动选择路径' : ''}
      </span>
    </span>
  );
}

/** Shown while no connected tool has passed dispatch verification, so the UI never implies agents will run. */
export function DispatchNotice({ onShowTools }: { onShowTools?: () => void }) {
  return (
    <div className="dispatch-notice" role="note">
      <Icon name="shield" size={18} />
      <p>
        <strong>AI 自动派单在此版本尚未启用。</strong>
        你可以创建和整理任务，但不会有 AI 实际执行。
      </p>
      {onShowTools && (
        <button className="text-button" onClick={onShowTools}>
          查看工具状态 <Icon name="arrow" size={13} />
        </button>
      )}
    </div>
  );
}

export function Empty({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-symbol">
        <Icon name="folder" size={29} />
      </div>
      <h3>{title}</h3>
      <p>{children}</p>
      {action}
    </div>
  );
}

export function Modal({
  title,
  children,
  close,
  error,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  error: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="modal"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className="modal-body">
        <div className="modal-title">
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="icon-button" onClick={close} aria-label="关闭弹窗">
            <Icon name="close" />
          </button>
        </div>
        {error && (
          <div className="alert error" role="alert">
            {error}
          </div>
        )}
        {children}
      </div>
    </dialog>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  const generatedId = useId();
  const child = children as ReactElement<{ id?: string; 'aria-describedby'?: string }>;
  const id = isValidElement(child) ? child.props.id || generatedId : generatedId;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {isValidElement(child)
        ? cloneElement(child, { id, 'aria-describedby': hint ? `${id}-hint` : child.props['aria-describedby'] })
        : children}
      {hint && <small id={`${id}-hint`}>{hint}</small>}
    </div>
  );
}

export function downloadText(name: string, text: string) {
  downloadBlob(name, new Blob([text], { type: 'text/markdown;charset=utf-8' }));
}

export function downloadBlob(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
