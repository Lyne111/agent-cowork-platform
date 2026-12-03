import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createServer } from 'node:net';
import { chromium, type Page } from 'playwright';
import { buildServer } from '../apps/server/src/index.js';
import { captureArtifact, createTaskWorkspace, verifyArtifact } from '../packages/workspace/src/index.js';
import { legacyVerdictFreeze } from '../tests/server/legacy-review-fixture.js';

/** 探测本机已安装的 Chromium / Chrome / Edge 可执行文件，优先使用 CHROMIUM_PATH。 */
function findBrowserExecutable(): string | undefined {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe') : '',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Microsoft\\Edge\\Application\\msedge.exe') : '',
      ].filter(Boolean)
    : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  return candidates.find(candidate => existsSync(candidate));
}

/** 递归解除目录与文件只读属性，避免 Windows 清理临时 .git 或只读快照时触发 EPERM。 */
async function makeTreeWritable(target: string): Promise<void> {
  let stat;
  try {
    stat = await lstat(target);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    await chmod(target, 0o700).catch(() => {});
    const entries = await readdir(target).catch(() => []);
    for (const entry of entries) {
      await makeTreeWritable(join(target, entry));
    }
    return;
  }
  await chmod(target, 0o600).catch(() => {});
}

function failureScreenshot(page: Page, path?: string) {
  return page.screenshot({ path, fullPage: true, mask: [page.getByLabel('一次性配对码', { exact: true })] });
}

const root = resolve(import.meta.dirname, '..');
const temporary = await mkdtemp(join(tmpdir(), 'cowork-browser-'));
const projectPath = join(temporary, '中文 project');
await mkdir(projectPath);
const git = (...args: string[]) => execFileSync('git', args, { cwd: projectPath, stdio: 'pipe' });
git('init'); git('config', 'user.name', 'Browser Fixture'); git('config', 'user.email', 'fixture@example.invalid');
await writeFile(join(projectPath, 'README.md'), '# Browser fixture\n');
git('add', '.'); git('commit', '-m', 'Initial browser fixture');
const reservation = createServer();
await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
const address = reservation.address();
assert(address && typeof address === 'object');
const port = address.port;
await new Promise<void>(resolve => reservation.close(() => resolve()));
const server = await buildServer({ dataDir: join(temporary, 'data'), port });
await server.app.listen({ host: '127.0.0.1', port });
const executablePath = findBrowserExecutable();
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let diagnosticPage: Awaited<ReturnType<NonNullable<typeof browser>['newPage']>> | undefined;
const errors: string[] = [];
try {
  try {
    browser = await chromium.launch({ executablePath, headless: true });
  } catch (launchError) {
    const hint = executablePath
      ? `已尝试浏览器路径 ${executablePath}`
      : '未探测到本机 Chrome/Edge/Chromium；请设置 CHROMIUM_PATH 或运行 npx playwright install chromium';
    throw new Error(`无法启动无头浏览器（${hint}）：${(launchError as Error).message}`);
  }
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
  diagnosticPage = page;
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${port}`, { waitUntil: 'domcontentloaded' });
  const pairingField = page.getByLabel('一次性配对码', { exact: true });
  await pairingField.fill('11111111');
  const firstDiagnostic = await failureScreenshot(page);
  await pairingField.fill('88888888');
  assert.equal(firstDiagnostic.equals(await failureScreenshot(page)), true, 'Pairing values must be masked in failure screenshots.');
  await pairingField.fill(server.issuePairingCode());
  await page.getByRole('button', { name: '配对并进入' }).click();
  await page.getByRole('button', { name: '项目与连接', exact: true }).click();
  await page.getByRole('button', { name: '添加项目', exact: true }).click();
  await page.getByLabel('项目名称', { exact: true }).fill('浏览器验证项目');
  await page.getByLabel('仓库绝对路径', { exact: false }).fill(projectPath);
  await page.getByRole('button', { name: '检查并添加项目', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.project-row').count(), 1);

  await page.getByRole('button', { name: '新增 / 导入', exact: true }).click();
  await page.getByLabel('规则内容', { exact: true }).fill('输出先给结论，并附上可核对的证据。');
  await page.getByLabel('我已检查内容与作用范围，确认将其保存为正式规则').check();
  await page.getByRole('button', { name: '确认保存规则', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '编辑新版本', exact: true }).click();
  await page.getByLabel('规则内容', { exact: true }).fill('使用中文，先给结论，再附可核对的证据。');
  await page.getByLabel('我已检查内容与作用范围，确认将其保存为正式规则').check();
  await page.getByRole('button', { name: '确认保存新版本', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(server.core.snapshot().rules.length, 2);
  const ruleDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出', exact: true }).click();
  const rulesFile = await ruleDownload;
  assert.match(await readFile((await rulesFile.path())!, 'utf8'), /使用中文，先给结论/);

  await page.getByRole('button', { name: '新建角色', exact: true }).click();
  await page.getByLabel('角色名称', { exact: true }).fill('文档检查员');
  await page.getByLabel('职责', { exact: true }).selectOption('reviewer');
  await page.getByLabel('职责边界与交付要求', { exact: true }).fill('只读检查文档准确性。');
  await page.getByRole('button', { name: '保存角色档案', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(server.core.snapshot().profiles.length, 4);

  await page.getByRole('button', { name: /^任务看板/ }).click();
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.getByRole('button', { name: '新建任务', exact: true }).click();
    await page.getByLabel('任务标题', { exact: true }).fill('补充使用文档');
    await page.getByLabel('目标', { exact: true }).fill('记录本地安装步骤和文件位置。');
    await page.getByLabel('验收条件', { exact: true }).fill('路径清楚，命令可复现，限制如实说明。');
    await page.getByRole('button', { name: '创建任务', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
  }
  assert.equal(server.core.snapshot().tasks.length, 2, 'Two separate user intentions may have identical content.');
  // No tool is dispatch-ready, so the board must say so instead of implying agents will run.
  await page.getByRole('note').filter({ hasText: 'AI 自动派单在此版本尚未启用' }).waitFor();
  assert.equal(await page.locator('.stats-grid').count(), 0, 'Stat cards were replaced by status columns.');
  assert.equal(await page.locator('.kanban-column').count(), 5, 'Board view shows one column per active status.');
  await page.getByRole('button', { name: '列表', exact: true }).click();
  assert.equal(await page.locator('.task-row').count(), 2, 'List view shows one row per task.');
  await page.getByRole('button', { name: '看板', exact: true }).click();
  await page.locator('.task-card').first().click();
  assert(await page.getByRole('button', { name: '启动任务', exact: true }).isDisabled());
  await page.getByLabel('补充任务讨论', { exact: true }).fill('@实现者 这是一条讨论，不授权执行。');
  await page.getByRole('button', { name: '记录讨论', exact: true }).click();
  await page.getByText('@实现者 这是一条讨论，不授权执行。', { exact: true }).waitFor();
  assert.equal(server.core.snapshot().runs.length, 0, 'Discussion must never dispatch a task.');
  await page.getByRole('button', { name: '暂停派单', exact: true }).click();
  await page.getByRole('button', { name: '恢复派单', exact: true }).waitFor();
  // End one stream after a complete frame, then observe the browser resume the real stream.
  let interruptedAt: number | undefined;
  await page.route('**/api/events', async route => {
    if (interruptedAt !== undefined) { await route.continue(); return; }
    const task = server.core.snapshot().tasks[0];
    const event = server.core.comment(task.id, '验证事件流续读');
    interruptedAt = event.seq;
    await route.fulfill({ contentType: 'text/event-stream', body: `id: ${event.seq}\nevent: change\ndata: ${JSON.stringify(event)}\n\n` });
  });
  const resumed = page.waitForRequest(request => new URL(request.url()).pathname === '/api/events'
    && interruptedAt !== undefined && request.headers()['last-event-id'] === String(interruptedAt)
    && !!request.headers().authorization);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: '恢复派单', exact: true }).waitFor();
  await resumed;
  assert.equal(server.core.snapshot().paused, true);
  await page.getByRole('button', { name: '恢复派单', exact: true }).click();
  await page.getByRole('button', { name: '暂停派单', exact: true }).waitFor();

  const screenshotDir = join(root, 'artifacts');
  await mkdir(screenshotDir, { recursive: true });
  await page.screenshot({ path: join(screenshotDir, 'browser-task-desktop.png'), fullPage: true });
  await page.getByRole('button', { name: /^任务看板/ }).click();
  await page.screenshot({ path: join(screenshotDir, 'browser-board-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'Mobile layout must not overflow the viewport.');
  await page.screenshot({ path: join(screenshotDir, 'browser-board-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  const project = server.core.snapshot().projects[0];
  const baseCommit = project.baseCommit;
  const task = server.core.createTask({ requestId: 'download', projectId: project.id, title: '核对下载文件',
    goal: '预览并下载成果', criteria: '文件内容一致', ownerId: 'codex-implementer' });
  const workspace = await createTaskWorkspace(project.path, baseCommit, join(server.dataDir, 'workspaces'), task.id);
  const run = server.core.enqueueTask({ requestId: 'download-start', taskId: task.id, expectedVersion: task.version, workspacePath: workspace.path });
  assert.equal(server.core.claimNext()?.id, run.id);
  const content = '经过配对的成果下载。';
  await writeFile(join(workspace.path, 'result.txt'), content);
  server.core.confirmResult({ runId: run.id, status: 'succeeded', evidence: 'Browser fixture completed.' });
  const snapshot = await captureArtifact({ workspacePath: workspace.path, baseCommit, artifactRoot: join(server.dataDir, 'artifacts'), artifactId: 'browser-result', runId: run.id });
  server.core.addArtifact({ runId: run.id, baseCommit, path: snapshot.path, hash: snapshot.artifactHash, files: snapshot.manifest,
    diff: await readFile(snapshot.diffPath, 'utf8'), summary: '文件预览测试' }, snapshot.snapshotPath);
  await page.locator('.task-card').filter({ hasText: task.title }).click();
  await page.getByRole('tab', { name: /成果与复核/ }).click();
  await page.getByText('文件清单', { exact: true }).click();
  await page.getByRole('button', { name: 'result.txt', exact: true }).click();
  await page.getByText(content, { exact: true }).waitFor();
  const fileDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载 result.txt', exact: true }).click();
  const file = await fileDownload;
  assert.equal(file.suggestedFilename(), 'result.txt');
  assert.equal(await readFile((await file.path())!, 'utf8'), content);

  const legacy = await legacyVerdictFreeze({ core: server.core, dataDir: server.dataDir, projectPath }, { queuedCount: 1 });
  await server.core.continueArtifact({ taskId: legacy.task.id, artifactId: legacy.artifact.id,
    expectedVersion: legacy.task.version, requestId: 'browser-continue' }, artifact => verifyArtifact(artifact.path, artifact.hash));
  await page.getByRole('button', { name: /^任务看板/ }).click();
  await page.locator('.task-card').filter({ hasText: legacy.task.title }).click();
  await page.getByRole('tab', { name: /成果与复核/ }).click();
  const firstReviewer = server.core.getProfile(legacy.reviewRuns[0].profileId);
  const firstDecision = page.locator('.decision-card').filter({ hasText: firstReviewer.name });
  await firstDecision.getByRole('button', { name: '记录跳过决定' }).click();
  await firstDecision.getByLabel('跳过原因').fill('已核对原复核的退出证据');
  await firstDecision.getByRole('button', { name: '确认跳过这位复核者' }).click();
  await firstDecision.waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('button', { name: '记录跳过决定' }).count(), 1);
  const rework = page.getByRole('button', { name: '确认返工', exact: true });
  assert.equal(await rework.count(), 1, 'A remaining reviewer without a run must leave rework available.');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: /活动与讨论/ }).click();
  await page.locator('.task-brief').getByText('被阻塞', { exact: true }).waitFor();
  await page.getByText(/1 位.*复核.*跳过.*返工/).waitFor();
  await rework.click();
  const reworkForm = page.getByRole('dialog');
  await reworkForm.getByRole('button', { name: '确认新一轮要求' }).click();
  await reworkForm.waitFor({ state: 'hidden' });
  assert.equal(server.core.getTask(legacy.task.id).flow, legacy.task.flow + 1);
  assert.equal(server.core.getTask(legacy.task.id).status, 'pending');
  assert.deepEqual(errors, [], 'Browser must not report uncaught runtime errors.');
  console.log('Browser smoke passed: pairing, reload, SSE reconnection, rule export, artifact preview/download, project and task workflows, continued review decisions and rework, desktop/mobile layout.');
} catch (error) {
  await mkdir(join(root, 'artifacts'), { recursive: true });
  if (diagnosticPage) await failureScreenshot(diagnosticPage, join(root, 'artifacts/browser-failure.png'));
  console.error('Browser errors:', errors);
  console.error((await diagnosticPage?.locator('body').innerText())?.slice(0, 6000));
  throw error;
} finally {
  await browser?.close();
  await server.app.close();
  await makeTreeWritable(temporary);
  await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
