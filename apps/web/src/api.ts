import type { Snapshot, Task } from '../../../packages/protocol/src/index.js';

export type Connection = {
  id: string;
  name: string;
  command: string;
  installed: boolean;
  version: string | null;
  platform: string;
  checkedAt: string;
  dispatchReady: boolean;
  capabilities: Record<string, unknown>;
  issues: string[];
};
export type QueueBlockCode =
  'paused' | 'profile_disabled' | 'provider_unavailable' | 'task_frozen' | 'cancel_requested';
export type QueueBlock = { code: QueueBlockCode; message: string };
export type WebTask = Task & { continuable?: boolean };
export type AppState = Omit<Snapshot, 'tasks'> & {
  tasks: WebTask[];
  connections: Connection[];
  dataDir: string;
  lastEventSeq?: number;
  queueBlocks?: Record<string, QueueBlock>;
};

/** 接口返回的结构化错误，保留 HTTP 状态码与业务错误码供界面分支判断。 */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const sessionKey = 'agent-cowork.user-session';
export const sessionExpired = 'cowork-session-expired';
let csrfToken = '';

async function checked(response: Response): Promise<Response> {
  if (response.ok) return response;
  const data = (await response.json().catch(() => ({}))) as { error?: unknown; code?: unknown };
  const message = typeof data.error === 'string' && data.error ? data.error : `请求未完成（${response.status}）`;
  const code = typeof data.code === 'string' && data.code ? data.code : undefined;
  throw new ApiError(message, response.status, code);
}

export async function pairSession(code: string): Promise<void> {
  const response = await checked(
    await fetch('/api/session/pair', {
      method: 'POST',
      mode: 'same-origin',
      credentials: 'omit',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    }),
  );
  const session = await response.json();
  sessionStorage.setItem(sessionKey, session.token);
  csrfToken = session.csrfToken;
}

export async function initializeSession(): Promise<boolean> {
  const token = sessionStorage.getItem(sessionKey);
  if (token) {
    const response = await fetch('/api/session', {
      mode: 'same-origin',
      credentials: 'omit',
      redirect: 'error',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (response.status !== 401) {
      await checked(response);
      csrfToken = (await response.json()).csrfToken;
      return true;
    }
    sessionStorage.removeItem(sessionKey);
    csrfToken = '';
  }
  if (!window.agentCoworkDesktop) return false;
  await pairSession(await window.agentCoworkDesktop.requestPairingCode());
  return true;
}

export async function apiFetch(path: string, options: RequestInit = {}): Promise<Response> {
  const token = sessionStorage.getItem(sessionKey);
  const headers = new Headers(options.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (options.method === 'POST') headers.set('X-CSRF-Token', csrfToken);
  const response = await fetch(path, {
    ...options,
    mode: 'same-origin',
    credentials: 'omit',
    redirect: 'error',
    headers,
  });
  if (response.status === 401 && sessionStorage.getItem(sessionKey) === token) {
    sessionStorage.removeItem(sessionKey);
    csrfToken = '';
    window.dispatchEvent(new Event(sessionExpired));
  }
  return checked(response);
}

export async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await apiFetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return response.json() as Promise<T>;
}

/** The service emits one change per SSE frame. A partial frame is replayed after reconnection. */
export function subscribeToChanges(
  after: number,
  onChange: () => void,
  onConnection: (online: boolean) => void,
  onReconnect?: () => void,
): () => void {
  const controller = new AbortController();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let cursor = after;
  let hasDisconnected = false;
  async function connect() {
    try {
      const response = await apiFetch('/api/events', {
        headers: { 'Last-Event-ID': String(cursor) },
        signal: controller.signal,
      });
      if (!response.body) throw new Error('无法读取事件流。');
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      onConnection(true);
      if (hasDisconnected) {
        hasDisconnected = false;
        onReconnect?.();
      }
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer = (buffer + value).replaceAll('\r\n', '\n');
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const lines = frame.split('\n');
          let eventName = '';
          let eventId: string | undefined;
          const dataLines: string[] = [];
          for (const line of lines) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('id:')) eventId = line.slice(3).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
          }
          if (eventName !== 'change') continue;
          let isGlobal = eventId === undefined;
          const dataText = dataLines.join('\n');
          if (dataText) {
            try {
              const parsed = JSON.parse(dataText) as { global?: unknown };
              if (parsed && parsed.global === true) isGlobal = true;
            } catch {
              // 忽略非 JSON 载荷，仍按序号是否存在处理
            }
          }
          if (isGlobal) {
            // 全局通知不携带序号且不得推进客户端事件游标
            onChange();
            continue;
          }
          const id = Number(eventId);
          if (Number.isSafeInteger(id) && id > cursor) {
            cursor = id;
            onChange();
          }
        }
      }
    } catch {
      /* Reconnect with the last fully received sequence. */
    }
    if (!controller.signal.aborted) {
      hasDisconnected = true;
      onConnection(false);
      retry = setTimeout(() => void connect(), 1000);
    }
  }
  void connect();
  return () => {
    controller.abort();
    clearTimeout(retry);
  };
}

export function newRequestId(): string {
  return crypto.randomUUID();
}

const requests = new Map<string, string>();
export function requestIdFor(action: string, payload: unknown): string {
  const key = action + JSON.stringify(payload);
  if (!requests.has(key)) requests.set(key, newRequestId());
  return requests.get(key)!;
}
