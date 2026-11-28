import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const vite = resolve(root, 'node_modules/vite/bin/vite.js');
const tsx = resolve(root, 'node_modules/tsx/dist/cli.mjs');
const config = resolve(root, 'apps/web/vite.config.ts');
const first = spawnSync(process.execPath, [vite, 'build', '--config', config], { cwd: root, stdio: 'inherit' });
if (first.status !== 0) process.exit(first.status ?? 1);
const children = [
  spawn(process.execPath, [vite, 'build', '--watch', '--config', config], { cwd: root, stdio: 'inherit' }),
  spawn(process.execPath, [tsx, 'watch', 'apps/server/src/main.ts'], { cwd: root, stdio: 'inherit' }),
];

let stopping = false;
function terminateChildTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // 进程可能已退出
  }
  if (process.platform === 'win32' && child.pid) {
    // Windows 下 SIGTERM 不清理孙进程树；延迟后如仍存活则通过 taskkill /T 强制清理
    const pid = child.pid;
    const timer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
    }, 1500);
    timer.unref();
  }
}

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) terminateChildTree(child);
  process.exitCode = code;
}

for (const child of children) {
  child.on('error', error => { console.error(error.message); stop(1); });
  child.on('exit', code => { if (!stopping) stop(code ?? 1); });
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
