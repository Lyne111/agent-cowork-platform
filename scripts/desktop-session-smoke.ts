import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright';

const temporary = await mkdtemp(join(tmpdir(), 'cowork-electron-session-'));
const reservation = createServer();
const listen = (port: number) => new Promise<void>((accept, reject) => {
  reservation.once('error', reject);
  reservation.listen(port, '127.0.0.1', () => { reservation.off('error', reject); accept(); });
});
const release = () => new Promise<void>((accept, reject) => reservation.close(error => error ? reject(error) : accept()));

try {
  await listen(0);
  const address = reservation.address();
  assert(address && typeof address === 'object');
  const preferred = address.port;
  await release();
  for (const fallback of [false, true]) {
    if (fallback) await listen(preferred);
    const desktop = await electron.launch({
      cwd: resolve(import.meta.dirname, '..'), args: [`--user-data-dir=${join(temporary, 'profile')}`, '.'],
      env: { ...process.env, AGENT_COWORK_PORT: String(preferred), AGENT_COWORK_DATA_DIR: join(temporary, 'data') },
      timeout: 45_000,
    });
    try {
      const page = await desktop.firstWindow();
      await page.waitForURL(url => url.protocol === 'http:' && url.hostname === '127.0.0.1');
      assert.equal(new URL(page.url()).port === String(preferred), !fallback);
      await page.getByRole('button', { name: /^任务看板/ }).waitFor();
      if (!fallback) await page.getByRole('button', { name: '暂停派单', exact: true }).click();
      await page.getByRole('button', { name: '恢复派单', exact: true }).waitFor();
      const restored = page.waitForResponse(response => new URL(response.url()).pathname === '/api/session' && response.status() === 200);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await restored;
      await page.getByRole('button', { name: '恢复派单', exact: true }).waitFor();
    } finally {
      await desktop.close();
    }
  }
  console.log('Electron session smoke passed on preferred and fallback ports, including close, reopen and reload.');
} finally {
  if (reservation.listening) await release();
  await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
