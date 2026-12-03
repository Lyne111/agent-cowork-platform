import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { initializeSession, pairSession, sessionExpired } from './api.js';

export function SessionGate({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<'loading' | 'pair' | 'ready' | 'error'>('loading');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let disposed = false;
    const restart = () => {
      setPhase('loading');
      setError('');
      setAttempt((n) => n + 1);
    };
    window.addEventListener(sessionExpired, restart);
    void initializeSession()
      .then((ready) => {
        if (!disposed) setPhase(ready ? 'ready' : 'pair');
      })
      .catch((cause) => {
        if (!disposed) {
          setError(cause instanceof Error ? cause.message : '工作台连接失败');
          setPhase('error');
        }
      });
    return () => {
      disposed = true;
      window.removeEventListener(sessionExpired, restart);
    };
  }, [attempt]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await pairSession(code.trim());
      setCode('');
      setPhase('ready');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '配对失败');
    } finally {
      setBusy(false);
    }
  }
  if (phase === 'ready') return <>{children}</>;
  return (
    <main className="session-gate panel">
      {phase === 'pair' ? (
        <form onSubmit={submit}>
          <h1>连接本机工作台</h1>
          <p>输入启动终端或可信启动器提供的配对码。终端中按回车可获取新码。</p>
          <label>
            一次性配对码
            <input
              autoFocus
              inputMode="numeric"
              autoComplete="off"
              maxLength={8}
              required
              pattern="[0-9]{8}"
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
          </label>
          <button className="button primary" disabled={busy}>
            配对并进入
          </button>
        </form>
      ) : phase === 'error' ? (
        <button
          className="button subtle"
          onClick={() => {
            setPhase('loading');
            setError('');
            setAttempt((n) => n + 1);
          }}
        >
          重新连接
        </button>
      ) : (
        <p role="status">正在连接工作台…</p>
      )}
      {error && (
        <p role="alert" className="inline-error">
          {error}
        </p>
      )}
    </main>
  );
}
