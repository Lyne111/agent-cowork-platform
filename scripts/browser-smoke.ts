import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { buildServer } from '../apps/server/src/index.js';
import { captureArtifact, createTaskWorkspace } from '../packages/workspace/src/index.js';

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
  let serverSupportsV021: boolean | undefined;
  await page.route(/\/api\/(rules|profiles|tasks\/[^/]+\/comment)$/, async route => {
    const request = route.request();
    if (request.method() !== 'POST') {
      await route.continue();
      return;
    }
    const body = request.postDataJSON() as Record<string, unknown>;
    assert.equal(typeof body.requestId, 'string', 'Write requests must include requestId per contract item 1.');
    assert.match(body.requestId as string, /^[a-zA-Z0-9._:-]{1,120}$/);
    if (serverSupportsV021 === undefined) {
      const probeRes = await page.request
        .fetch(`http://127.0.0.1:${port}/api/state`, {
          headers: request.headers().authorization ? { Authorization: request.headers().authorization } : {},
        })
        .catch(() => null);
      if (probeRes?.ok()) {
        const probeJson = (await probeRes.json().catch(() => ({}))) as Record<string, unknown>;
        serverSupportsV021 = typeof probeJson.lastEventSeq === 'number';
      } else {
        serverSupportsV021 = false;
      }
    }
    if (serverSupportsV021) {
      await route.continue();
      return;
    }
    const legacyBody = { ...body };
    delete legacyBody.requestId;
    await route.continue({ postData: JSON.stringify(legacyBody) });
  });
  await page.goto(`http://127.0.0.1:${port}`, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('一次性配对码').fill(server.issuePairingCode());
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
  await page.locator('.timeline').getByText('@实现者 这是一条讨论，不授权执行。', { exact: true }).waitFor();
  assert.equal(server.core.snapshot().runs.length, 0, 'Discussion must never dispatch a task.');

  // Commit succeeds while refresh fails: clear submitted input and offer only retry refresh.
  let failStateForComment = true;
  const failStateHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    if (failStateForComment) {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '状态服务暂不可用', code: 'UNAVAILABLE' }) });
      return;
    }
    await route.fallback();
  };
  await page.route('**/api/state', failStateHandler);
  await page.getByLabel('补充任务讨论', { exact: true }).fill('保存成功但刷新失败测试');
  await page.getByRole('button', { name: '记录讨论', exact: true }).click();
  await page.getByRole('button', { name: '重试刷新', exact: true }).waitFor();
  await page.waitForFunction(() => (document.getElementById('task-comment') as HTMLTextAreaElement | null)?.value === '');
  assert.equal(await page.getByLabel('补充任务讨论', { exact: true }).inputValue(), '');
  assert.equal(
    server.core.snapshot().events.filter(event => event.text === '保存成功但刷新失败测试').length,
    1,
    'Confirmed comment write must not require or permit duplicate submission.',
  );
  failStateForComment = false;
  await page.getByRole('button', { name: '重试刷新', exact: true }).click();
  await page.locator('.timeline').getByText('保存成功但刷新失败测试', { exact: true }).waitFor();
  await page.unroute('**/api/state', failStateHandler);

  // Unknown write result (503) reuses the same requestId on retry, and concurrent edits are not cleared.
  const commentRequestIds: string[] = [];
  let releaseSecondComment!: () => void;
  const secondCommentPending = new Promise<void>(resolve => { releaseSecondComment = resolve; });
  let secondCommentSeen!: () => void;
  const waitSecondComment = new Promise<void>(resolve => { secondCommentSeen = resolve; });
  const retryCommentHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const request = route.request();
    if (request.method() !== 'POST') {
      await route.fallback();
      return;
    }
    const body = request.postDataJSON() as { requestId?: string };
    commentRequestIds.push(String(body.requestId || ''));
    if (commentRequestIds.length === 1) {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '写入超时', code: 'TIMEOUT' }) });
      return;
    }
    secondCommentSeen();
    await secondCommentPending;
    await route.fallback();
  };
  await page.route(/\/api\/tasks\/[^/]+\/comment$/, retryCommentHandler);
  await page.getByLabel('补充任务讨论', { exact: true }).fill('未知结果重试测试');
  await page.getByRole('button', { name: '记录讨论', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: '无法确认操作是否已保存' }).waitFor();
  assert.equal(await page.getByLabel('补充任务讨论', { exact: true }).inputValue(), '未知结果重试测试');
  await page.getByRole('button', { name: '记录讨论', exact: true }).click();
  await waitSecondComment;
  await page.getByLabel('补充任务讨论', { exact: true }).fill('发送期间的新草稿');
  releaseSecondComment();
  await page.locator('.timeline').getByText('未知结果重试测试', { exact: true }).waitFor();
  assert.equal(commentRequestIds.length, 2);
  assert.equal(commentRequestIds[0], commentRequestIds[1], 'Unknown write retry must reuse the same requestId.');
  assert.equal(
    await page.getByLabel('补充任务讨论', { exact: true }).inputValue(),
    '发送期间的新草稿',
    'New draft typed while submitting must not be cleared when the earlier request completes.',
  );
  await page.getByLabel('补充任务讨论', { exact: true }).fill('');
  await page.unroute(/\/api\/tasks\/[^/]+\/comment$/, retryCommentHandler);

  await page.getByRole('button', { name: '暂停派单', exact: true }).click();
  await page.getByRole('button', { name: '恢复派单', exact: true }).waitFor();
  await page.getByText('当前没有未结束的执行。', { exact: false }).waitFor();
  assert(
    await page.getByRole('button', { name: '请求停止全部（0 项）', exact: true }).isDisabled(),
    'Stop-all button must be disabled when there are zero unfinished runs.',
  );
  // End one stream after a complete frame, then fail /api/state twice before recovering via retry/reconnect.
  const activeTaskId = decodeURIComponent(new URL(page.url()).hash.replace(/^#tasks\//, '').split('?')[0]);
  let interruptedAt: number | undefined;
  let stateRequestsAfterInterrupt = 0;
  await page.route('**/api/state', async route => {
    if (interruptedAt !== undefined && stateRequestsAfterInterrupt < 2) {
      stateRequestsAfterInterrupt++;
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '服务暂时不可用', code: 'UNAVAILABLE' }) });
      return;
    }
    await route.continue();
  });
  await page.route('**/api/events', async route => {
    if (interruptedAt !== undefined) { await route.continue(); return; }
    const event = server.core.comment(activeTaskId, '验证事件流续读');
    interruptedAt = event.seq;
    await route.fulfill({ contentType: 'text/event-stream', body: `id: ${event.seq}\nevent: change\ndata: ${JSON.stringify(event)}\n\n` });
  });
  const resumed = page.waitForRequest(request => new URL(request.url()).pathname === '/api/events'
    && interruptedAt !== undefined && request.headers()['last-event-id'] === String(interruptedAt)
    && !!request.headers().authorization);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: '恢复派单', exact: true }).waitFor();
  await resumed;
  await page.getByText('验证事件流续读', { exact: true }).waitFor();
  assert(stateRequestsAfterInterrupt >= 2, 'State sync must retry after 503 until the latest comment becomes visible.');
  await page.unroute('**/api/state');
  await page.unroute('**/api/events');
  assert.equal(server.core.snapshot().paused, true);
  await page.getByRole('button', { name: '恢复派单', exact: true }).click();
  await page.getByRole('button', { name: '暂停派单', exact: true }).waitFor();
  await page.locator('.toast').filter({ hasText: '已解除暂停，AI 派单仍未启用' }).waitFor();
  assert.equal(
    await page.getByText('已恢复后续派单', { exact: false }).count(),
    0,
    'Must not claim dispatch resumed when no provider is dispatch-ready.',
  );

  // Global change notification without event id must refetch /api/state without advancing Last-Event-ID.
  let sentGlobalChange = false;
  await page.route('**/api/events', async route => {
    if (sentGlobalChange) { await route.continue(); return; }
    sentGlobalChange = true;
    server.core.setPaused(true);
    await route.fulfill({ contentType: 'text/event-stream', body: 'event: change\ndata: {"global":true}\n\n' });
  });
  const resumedAfterGlobal = page.waitForRequest(request => new URL(request.url()).pathname === '/api/events'
    && sentGlobalChange && request.headers()['last-event-id'] === String(interruptedAt)
    && !!request.headers().authorization);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: '恢复派单', exact: true }).waitFor();
  await resumedAfterGlobal;
  await page.unroute('**/api/events');
  await page.getByRole('button', { name: '恢复派单', exact: true }).click();
  await page.getByRole('button', { name: '暂停派单', exact: true }).waitFor();
  await page.locator('.toast').filter({ hasText: '已解除暂停，AI 派单仍未启用' }).waitFor();
  assert.equal(
    await page.getByText('已恢复后续派单', { exact: false }).count(),
    0,
    'Must not claim dispatch resumed when no provider is dispatch-ready.',
  );

  // Out-of-order /api/state responses must not revert newer state.
  let releaseStaleState!: () => void;
  const staleStatePending = new Promise<void>(resolve => { releaseStaleState = resolve; });
  let staleCaptured!: () => void;
  const staleRequestSeen = new Promise<void>(resolve => { staleCaptured = resolve; });
  let stateSequenceCount = 0;
  await page.route('**/api/state', async route => {
    stateSequenceCount++;
    const response = await route.fetch();
    const body = await response.json();
    const targetTask = body.tasks.find((item: { id: string }) => item.id === activeTaskId);
    if (stateSequenceCount === 1) {
      staleCaptured();
      await staleStatePending;
      if (targetTask) targetTask.title = '延迟旧快照标题';
      await route.fulfill({ response, json: body });
      return;
    }
    if (targetTask) targetTask.title = '最新快照标题';
    await route.fulfill({ response, json: body });
  });
  server.core.comment(activeTaskId, '触发后台刷新');
  await staleRequestSeen;
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByRole('heading', { name: '最新快照标题' }).waitFor();
  releaseStaleState();
  await page.waitForTimeout(150);
  await page.getByRole('heading', { name: '最新快照标题' }).waitFor();
  assert.equal(await page.getByText('延迟旧快照标题').count(), 0, 'Older delayed snapshot must be ignored.');
  await page.unroute('**/api/state');
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByRole('heading', { name: '补充使用文档' }).waitFor();

  const screenshotDir = join(root, 'artifacts');
  await mkdir(screenshotDir, { recursive: true });
  await page.screenshot({ path: join(screenshotDir, 'browser-task-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 1000, height: 800 });
  assert(
    await page.locator('.dispatch-control > span').isVisible(),
    'Dispatch status must stay readable on narrow task detail pages.',
  );
  await page.locator('.dispatch-control > span').filter({ hasText: '派单入口未启用' }).waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), '1000px task detail must not overflow.');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: /^任务看板/ }).click();
  await page.screenshot({ path: join(screenshotDir, 'browser-board-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert(
    await page.locator('.dispatch-control > span').isVisible(),
    'Dispatch status must stay readable on 390px mobile viewport.',
  );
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

  // Skip-review pins task version, artifactId and reviewer, and invalidates if the artifact changes.
  let skipPhase: 'v1' | 'v2' | 'done' = 'v1';
  let capturedSkipPayload: Record<string, unknown> | undefined;
  const skipStateHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const response = await route.fetch();
    const body = await response.json();
    const targetTask = body.tasks.find((item: { id: string }) => item.id === task.id);
    const v1Artifact = body.artifacts.find((item: { taskId: string }) => item.taskId === task.id);
    if (targetTask && v1Artifact && skipPhase !== 'done') {
      targetTask.reviewerIds = ['harness-reviewer'];
      targetTask.status = 'blocked';
      body.runs.push({
        id: 'skip-check-review-run',
        taskId: task.id,
        projectId: project.id,
        profileId: 'harness-reviewer',
        profileVersion: 1,
        provider: 'deepseek-harness',
        model: null,
        role: 'review',
        flow: targetTask.flow,
        ownerGeneration: targetTask.ownerGeneration,
        status: 'failed',
        workspacePath: '',
        artifactId: skipPhase === 'v1' ? v1Artifact.id : 'browser-result-v2',
        context: {
          goal: targetTask.goal,
          criteria: targetTask.criteria,
          project,
          profile: body.profiles[1],
          rules: [],
          artifactId: v1Artifact.id,
          decisions: [],
          hash: 'test-hash',
        },
        nativeSessionId: null,
        nativeTurnId: null,
        evidence: null,
        error: '复核未提交意见',
        usage: null,
        createdAt: v1Artifact.createdAt,
        updatedAt: v1Artifact.createdAt,
      });
      if (skipPhase === 'v2') {
        targetTask.version = targetTask.version + 1;
        targetTask.artifactId = 'browser-result-v2';
        body.artifacts.push({
          ...v1Artifact,
          id: 'browser-result-v2',
          version: 2,
          summary: '第二版成果',
        });
      }
    }
    await route.fulfill({ response, json: body });
  };
  const skipPostHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    capturedSkipPayload = route.request().postDataJSON() as Record<string, unknown>;
    skipPhase = 'done';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'skip-review-recorded',
        taskId: task.id,
        runId: null,
        skipped: true,
        artifactId: capturedSkipPayload.artifactId,
        profileId: capturedSkipPayload.profileId,
        verdict: 'changes_requested',
        text: capturedSkipPayload.reason,
        createdAt: new Date().toISOString(),
      }),
    });
  };
  await page.route('**/api/state', skipStateHandler);
  await page.route(/\/api\/tasks\/[^/]+\/skip-review$/, skipPostHandler);
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByText('当前成果 v1', { exact: false }).waitFor();
  await page.getByRole('button', { name: '记录跳过决定', exact: true }).click();
  await page.getByText('本次跳过将固定记录针对 成果 v1').waitFor();
  await page.getByLabel('跳过原因', { exact: true }).fill('我只检查过第一版');

  skipPhase = 'v2';
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: '成果已更新为 v2' }).waitFor();
  assert(await page.getByRole('button', { name: '确认跳过这位复核者', exact: true }).isDisabled());
  assert(await page.getByLabel('跳过原因', { exact: true }).isDisabled());
  await page.getByRole('button', { name: '按最新成果 v2 重新填写', exact: true }).click();
  assert.equal(
    await page.getByLabel('跳过原因', { exact: true }).inputValue(),
    '',
    'Old skip reason must be cleared after artifact change.',
  );
  await page.getByText('本次跳过将固定记录针对 成果 v2').waitFor();
  await page.getByLabel('跳过原因', { exact: true }).fill('已核对第二版后跳过');
  await page.getByRole('button', { name: '确认跳过这位复核者', exact: true }).click();
  await page.getByRole('button', { name: '确认跳过这位复核者', exact: true }).waitFor({ state: 'hidden' });
  assert.equal(capturedSkipPayload?.artifactId, 'browser-result-v2');
  assert.equal(capturedSkipPayload?.profileId, 'harness-reviewer');
  assert.equal(capturedSkipPayload?.reason, '已核对第二版后跳过');
  await page.unroute('**/api/state', skipStateHandler);
  await page.unroute(/\/api\/tasks\/[^/]+\/skip-review$/, skipPostHandler);

  // Stop-all shows affected task/run counts and enables when unfinished runs exist.
  let stopAllPosted = false;
  const stopAllStateHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const response = await route.fetch();
    const body = await response.json();
    body.paused = true;
    const baseRun = body.runs[0];
    if (baseRun && body.tasks.length >= 2) {
      body.runs.push(
        { ...baseRun, id: 'active-run-1', taskId: body.tasks[0].id, status: 'running' },
        { ...baseRun, id: 'active-run-2', taskId: body.tasks[1].id, status: 'queued' },
      );
    }
    await route.fulfill({ response, json: body });
  };
  const stopAllPostHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    stopAllPosted = true;
    await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  };
  await page.route('**/api/state', stopAllStateHandler);
  await page.route('**/api/control/stop-all', stopAllPostHandler);
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByText('当前有 2 个任务共 2 条未结束执行可请求停止', { exact: false }).waitFor();
  const stopAllBtn = page.getByRole('button', { name: '请求停止全部（2 个任务 / 2 条执行）', exact: true });
  assert(await stopAllBtn.isEnabled(), 'Stop-all button must be enabled when unfinished runs exist.');
  let dialogText = '';
  page.once('dialog', async dialog => {
    dialogText = dialog.message();
    await dialog.accept();
  });
  await stopAllBtn.click();
  await page.getByRole('status').filter({ hasText: '已向活动任务请求停止' }).waitFor();
  assert.match(dialogText, /2 个活动任务的 2 条未结束执行/);
  assert(stopAllPosted, 'Confirming stop-all must trigger /api/control/stop-all.');
  await page.unroute('**/api/state', stopAllStateHandler);
  await page.unroute('**/api/control/stop-all', stopAllPostHandler);
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByRole('button', { name: '暂停派单', exact: true }).waitFor();

  // Inbox deep-linking: route with type + id, focus target request/artifact, and show stale notice when invalid.
  const inboxStateHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const response = await route.fetch();
    const body = await response.json();
    body.questions.push(
      {
        id: 'q-first',
        runId: run.id,
        taskId: task.id,
        projectId: project.id,
        nativeId: 'native-q1',
        prompt: '第一个待回答问题',
        status: 'pending',
        answer: null,
        createdAt: task.createdAt,
      },
      {
        id: 'q-second',
        runId: run.id,
        taskId: task.id,
        projectId: project.id,
        nativeId: 'native-q2',
        prompt: '第二个待回答问题',
        status: 'pending',
        answer: null,
        createdAt: task.createdAt,
      },
    );
    await route.fulfill({ response, json: body });
  };
  await page.route('**/api/state', inboxStateHandler);
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByRole('button', { name: /^任务看板/ }).click();
  await page.locator('.inbox-item').filter({ hasText: '第二个待回答问题' }).click();
  await page.waitForFunction(() => window.location.hash.includes('type=question&id=q-second'));
  await page.waitForFunction(
    () => document.activeElement === document.querySelector('[data-focus-id="question:q-second"] textarea'),
  );
  await page.evaluate(id => {
    window.location.hash = `tasks/${encodeURIComponent(id)}?type=question&id=missing-q`;
  }, task.id);
  await page.getByRole('status').filter({ hasText: '该提问请求已不存在' }).waitFor();

  await page.getByRole('button', { name: /^任务看板/ }).click();
  await page.locator('.inbox-item').filter({ hasText: '成果待验收' }).click();
  const downloadArtifactId = server.core.getTask(task.id).artifactId!;
  await page.waitForFunction(
    expectedId => window.location.hash.includes(`type=acceptance&id=${encodeURIComponent(expectedId)}`),
    downloadArtifactId,
  );
  await page.waitForFunction(
    expectedId => document.activeElement === document.querySelector(`[data-focus-id="acceptance:${expectedId}"]`),
    downloadArtifactId,
  );
  assert.equal(
    await page.getByRole('tab', { name: /成果与复核/ }).getAttribute('aria-selected'),
    'true',
  );
  await page.evaluate(() => {
    window.location.hash = 'tasks/%E0%A4%A';
  });
  await page.getByRole('heading', { name: '未找到该任务' }).waitFor();
  await page.getByRole('button', { name: '返回任务看板' }).first().click();
  await page.unroute('**/api/state', inboxStateHandler);
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '已获取最新记录' }).waitFor();

  // Queued reviews show queueBlocks reasons and can be skipped directly.
  let queuedSkipped = false;
  let queuedSkipBody: Record<string, unknown> | undefined;
  const queuedStateHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const response = await route.fetch();
    const body = await response.json();
    const targetTask = body.tasks.find((item: { id: string }) => item.id === task.id);
    const v1Artifact = body.artifacts.find((item: { taskId: string }) => item.taskId === task.id);
    if (targetTask && v1Artifact && !queuedSkipped) {
      targetTask.reviewerIds = ['harness-reviewer'];
      targetTask.status = 'running';
      body.runs.push({
        id: 'queued-review-run',
        taskId: task.id,
        projectId: project.id,
        profileId: 'harness-reviewer',
        profileVersion: 1,
        provider: 'deepseek-harness',
        model: null,
        role: 'review',
        flow: targetTask.flow,
        ownerGeneration: targetTask.ownerGeneration,
        status: 'queued',
        workspacePath: v1Artifact.path,
        artifactId: v1Artifact.id,
        context: {
          goal: targetTask.goal,
          criteria: targetTask.criteria,
          project,
          profile: body.profiles[1],
          rules: [],
          artifactId: v1Artifact.id,
          decisions: [],
          hash: 'queued-hash',
        },
        nativeSessionId: null,
        nativeTurnId: null,
        evidence: null,
        error: null,
        usage: null,
        createdAt: v1Artifact.createdAt,
        updatedAt: v1Artifact.createdAt,
      });
      body.queueBlocks = {
        'queued-review-run': {
          code: 'provider_unavailable',
          message: 'DeepSeek Harness 暂未完成验证',
        },
      };
    }
    await route.fulfill({ response, json: body });
  };
  const queuedSkipHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    queuedSkipBody = route.request().postDataJSON() as Record<string, unknown>;
    queuedSkipped = true;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'queued-skip-review',
        taskId: task.id,
        runId: null,
        skipped: true,
        artifactId: queuedSkipBody.artifactId,
        profileId: queuedSkipBody.profileId,
        verdict: 'changes_requested',
        text: queuedSkipBody.reason,
        createdAt: new Date().toISOString(),
      }),
    });
  };
  await page.route('**/api/state', queuedStateHandler);
  await page.route(/\/api\/tasks\/[^/]+\/skip-review$/, queuedSkipHandler);
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.locator('.task-card').filter({ hasText: task.title }).click();
  await page.getByText('DeepSeek Harness 暂未完成验证', { exact: false }).first().waitFor();
  await page.getByRole('button', { name: '前往成果与复核处理', exact: true }).click();
  await page.getByText('暂不能领取（工具暂不可派单）：DeepSeek Harness 暂未完成验证', { exact: true }).waitFor();
  await page.getByRole('button', { name: '记录跳过决定', exact: true }).click();
  await page.getByText('该复核仍在排队中、尚未发送给工具', { exact: false }).waitFor();
  await page.getByLabel('跳过原因', { exact: true }).fill('跳过排队中复核');
  await page.getByRole('button', { name: '确认跳过这位复核者', exact: true }).click();
  await page.getByRole('button', { name: '确认跳过这位复核者', exact: true }).waitFor({ state: 'hidden' });
  assert.equal(queuedSkipBody?.profileId, 'harness-reviewer');
  assert.equal(queuedSkipBody?.reason, '跳过排队中复核');
  await page.unroute('**/api/state', queuedStateHandler);
  await page.unroute(/\/api\/tasks\/[^/]+\/skip-review$/, queuedSkipHandler);

  // Legacy error-frozen task with continuable=true offers verify-and-continue confirmation flow.
  let continued = false;
  let continuePayload: Record<string, unknown> | undefined;
  let expectedContinueVersion = 0;
  let expectedContinueArtifactId = '';
  const continuableStateHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const response = await route.fetch();
    const body = await response.json();
    const targetTask = body.tasks.find((item: { id: string }) => item.id === task.id);
    if (targetTask && !continued) {
      targetTask.status = 'blocked';
      targetTask.frozen = true;
      targetTask.freezeReason = 'error';
      targetTask.continuable = true;
      expectedContinueVersion = targetTask.version;
      expectedContinueArtifactId = targetTask.artifactId;
    }
    await route.fulfill({ response, json: body });
  };
  const continuePostHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    continuePayload = route.request().postDataJSON() as Record<string, unknown>;
    continued = true;
    const latestTask = server.core.getTask(task.id);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...latestTask, version: latestTask.version + 1, frozen: false, freezeReason: null }),
    });
  };
  await page.route('**/api/state', continuableStateHandler);
  await page.route(/\/api\/tasks\/[^/]+\/continue-artifact$/, continuePostHandler);
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByRole('button', { name: '核对并继续当前成果', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'visible' });
  assert(await page.getByRole('button', { name: '确认核对并继续', exact: true }).isDisabled());
  await page.getByLabel('我已核对当前成果信息，确认解除此次错误冻结并继续处理').check();
  await page.getByRole('button', { name: '确认核对并继续', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(typeof continuePayload?.requestId, 'string');
  assert.match(continuePayload?.requestId as string, /^[a-zA-Z0-9._:-]{1,120}$/);
  assert.equal(continuePayload?.version, expectedContinueVersion);
  assert.equal(continuePayload?.artifactId, expectedContinueArtifactId);
  await page.unroute('**/api/state', continuableStateHandler);
  await page.unroute(/\/api\/tasks\/[^/]+\/continue-artifact$/, continuePostHandler);
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '已获取最新记录' }).waitFor();

  // Acceptance modal preserves comment and offers viewing latest artifact on STALE_ARTIFACT conflict.
  let acceptConflictTriggered = false;
  const acceptStateHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const response = await route.fetch();
    const body = await response.json();
    const targetTask = body.tasks.find((item: { id: string }) => item.id === task.id);
    const v1Artifact = body.artifacts.find((item: { taskId: string }) => item.taskId === task.id);
    if (targetTask && v1Artifact && acceptConflictTriggered) {
      targetTask.version = targetTask.version + 1;
      targetTask.artifactId = 'accept-v2';
      body.artifacts.push({ ...v1Artifact, id: 'accept-v2', version: 2, summary: '第二版最新成果' });
    }
    await route.fulfill({ response, json: body });
  };
  const acceptPostHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    acceptConflictTriggered = true;
    await route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({ error: '成果版本已更新，请核对最新成果。', code: 'STALE_ARTIFACT' }),
    });
  };
  await page.route('**/api/state', acceptStateHandler);
  await page.route(/\/api\/tasks\/[^/]+\/accept$/, acceptPostHandler);
  await page.getByRole('button', { name: '验收当前成果', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'visible' });
  await page.getByLabel('验收意见（可选）', { exact: true }).fill('验收第一版意见');
  await page.getByLabel('我已检查对应成果、证据和复核意见，确认接受这一版').check();
  await page.getByRole('button', { name: '确认通过验收', exact: true }).click();
  await page.getByRole('button', { name: '查看最新成果', exact: true }).waitFor();
  assert(await page.getByRole('button', { name: '确认通过验收', exact: true }).isDisabled());
  assert.equal(await page.getByLabel('验收意见（可选）', { exact: true }).inputValue(), '验收第一版意见');
  await page.getByRole('button', { name: '查看最新成果', exact: true }).click();
  await page.getByRole('dialog').getByText('第二版最新成果', { exact: true }).waitFor();
  assert.equal(
    await page.getByLabel('我已检查对应成果、证据和复核意见，确认接受这一版').isChecked(),
    false,
    'Confirmation checkbox must reset after refreshing to latest artifact.',
  );
  assert.equal(await page.getByLabel('验收意见（可选）', { exact: true }).inputValue(), '验收第一版意见');
  await page.getByRole('button', { name: '关闭弹窗', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.unroute('**/api/state', acceptStateHandler);
  await page.unroute(/\/api\/tasks\/[^/]+\/accept$/, acceptPostHandler);
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '已获取最新记录' }).waitFor();

  // Editing a cross-project role rule preserves projectId: null and resets confirmation on profile change.
  await page.getByRole('button', { name: '项目与连接', exact: true }).click();
  await page.getByRole('button', { name: '新增 / 导入', exact: true }).click();
  await page.getByLabel('作用层次', { exact: true }).selectOption('role');
  await page.getByLabel('限制到项目', { exact: true }).selectOption('');
  await page.getByLabel('规则内容', { exact: true }).fill('跨项目角色经验规则');
  await page.getByLabel('我已检查内容与作用范围，确认将其保存为正式规则').check();
  await page.getByRole('button', { name: '确认保存规则', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page
    .locator('.rule-card')
    .filter({ hasText: '跨项目角色经验规则' })
    .getByRole('button', { name: '编辑新版本', exact: true })
    .click();
  await page.getByRole('dialog').waitFor({ state: 'visible' });
  assert.equal(
    await page.getByLabel('限制到项目', { exact: true }).inputValue(),
    '',
    'Cross-project role rule must preserve projectId: null when editing.',
  );
  const roleConfirmBox = page.getByLabel('我已检查内容与作用范围，确认将其保存为正式规则');
  await roleConfirmBox.check();
  assert.equal(await roleConfirmBox.isChecked(), true);
  await page.getByLabel('所属角色', { exact: true }).selectOption('harness-reviewer');
  assert.equal(await roleConfirmBox.isChecked(), false, 'Changing profile must reset rule confirmation.');
  await roleConfirmBox.check();
  await page.getByRole('button', { name: '确认保存新版本', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const latestRoleRule = server.core.snapshot().rules.filter(rule => rule.content === '跨项目角色经验规则').at(-1);
  assert.equal(latestRoleRule?.projectId, null);
  assert.equal(latestRoleRule?.profileId, 'harness-reviewer');

  // Long unspaced owner/project names in list view must truncate cleanly without overlapping adjacent columns.
  const longOwnerName = 'LongOwnerNameWithoutSpaces_'.repeat(4);
  const listOverlapStateHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const response = await route.fetch();
    const body = await response.json();
    const ownerProfile = body.profiles.find((p: { id: string }) => p.id === 'codex-implementer');
    if (ownerProfile) ownerProfile.name = longOwnerName;
    await route.fulfill({ response, json: body });
  };
  await page.route('**/api/state', listOverlapStateHandler);
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByRole('button', { name: /^任务看板/ }).click();
  await page.getByRole('button', { name: '列表', exact: true }).click();
  const firstRow = page.locator('.task-row').first();
  await firstRow.waitFor();
  const desktopOwnerBox = await firstRow.locator('.task-row-owner').boundingBox();
  const desktopReviewersBox = await firstRow.locator('.task-row-reviewers').boundingBox();
  assert(desktopOwnerBox && desktopReviewersBox);
  assert(
    desktopOwnerBox.x + desktopOwnerBox.width <= desktopReviewersBox.x + 1,
    'Long owner name must not overlap reviewer column on desktop.',
  );
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileOwnerBox = await firstRow.locator('.task-row-owner').boundingBox();
  const mobileTimeBox = await firstRow.locator('.task-row-time').boundingBox();
  assert(mobileOwnerBox && mobileTimeBox);
  assert(
    mobileOwnerBox.x + mobileOwnerBox.width <= mobileTimeBox.x + 1,
    'Long owner name must not overlap time column on mobile.',
  );
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: '看板', exact: true }).click();
  await page.unroute('**/api/state', listOverlapStateHandler);
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '已获取最新记录' }).waitFor();

  // Accessibility: nav buttons keep accessible names at 800px, filters expose aria-pressed, and modal has aria-labelledby.
  await page.setViewportSize({ width: 800, height: 900 });
  await page.getByRole('button', { name: /^任务看板/ }).waitFor();
  await page.getByRole('button', { name: '项目与连接', exact: true }).waitFor();
  await page.getByRole('button', { name: '列表', exact: true }).click();
  const allFilterBtn = page.getByRole('button', { name: '全部', exact: true });
  const pendingFilterBtn = page.getByRole('button', { name: /^待分配/ });
  assert.equal(await allFilterBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(await pendingFilterBtn.getAttribute('aria-pressed'), 'false');
  await pendingFilterBtn.click();
  assert.equal(await allFilterBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(await pendingFilterBtn.getAttribute('aria-pressed'), 'true');
  await allFilterBtn.click();
  await page.getByRole('button', { name: '看板', exact: true }).click();
  await page.getByRole('button', { name: '新建任务', exact: true }).click();
  await page.getByRole('dialog', { name: '创建任务' }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '关闭弹窗', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1440, height: 1000 });

  assert.deepEqual(errors, [], 'Browser must not report uncaught runtime errors.');
  console.log('Browser smoke passed: pairing, reload, SSE reconnection, rule export, artifact preview/download, project and task workflows, desktop/mobile layout.');
} catch (error) {
  await mkdir(join(root, 'artifacts'), { recursive: true });
  await diagnosticPage?.screenshot({ path: join(root, 'artifacts/browser-failure.png'), fullPage: true });
  console.error('Browser errors:', errors);
  console.error((await diagnosticPage?.locator('body').innerText())?.slice(0, 6000));
  throw error;
} finally {
  await browser?.close();
  await server.app.close();
  await makeTreeWritable(temporary);
  await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
