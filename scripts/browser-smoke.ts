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
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe') : '',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Microsoft\\Edge\\Application\\msedge.exe') : '',
        ].filter(Boolean)
      : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  return candidates.find((candidate) => existsSync(candidate));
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

/** 截图前遮罩配对码输入框，避免诊断截图泄露一次性凭据。 */
function failureScreenshot(page: Page, path?: string) {
  return page.screenshot({ path, fullPage: true, mask: [page.getByLabel('一次性配对码', { exact: true })] });
}

const root = resolve(import.meta.dirname, '..');
const temporary = await mkdtemp(join(tmpdir(), 'cowork-browser-'));
const projectPath = join(temporary, '中文 project');
await mkdir(projectPath);
const git = (...args: string[]) => execFileSync('git', args, { cwd: projectPath, stdio: 'pipe' });
git('init');
git('config', 'user.name', 'Browser Fixture');
git('config', 'user.email', 'fixture@example.invalid');
await writeFile(join(projectPath, 'README.md'), '# Browser fixture\n');
git('add', '.');
git('commit', '-m', 'Initial browser fixture');
const reservation = createServer();
await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve));
const address = reservation.address();
assert(address && typeof address === 'object');
const port = address.port;
await new Promise<void>((resolve) => reservation.close(() => resolve()));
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
  page.on('pageerror', (error) => errors.push(error.message));

  // 验证携带 requestId 的写接口必须按契约第 1 条发送合法编号（无剥离兼容逻辑）
  await page.route(
    /\/api\/(rules|profiles|tasks|tasks\/[^/]+\/(comment|start|accept|rework|continue-artifact))$/,
    async (route) => {
      const request = route.request();
      if (request.method() === 'POST') {
        const body = request.postDataJSON() as Record<string, unknown>;
        assert.equal(typeof body.requestId, 'string', `${request.url()} 必须携带 requestId。`);
        assert.match(body.requestId as string, /^[a-zA-Z0-9._:-]{1,120}$/);
      }
      await route.fallback();
    },
  );

  await page.goto(`http://127.0.0.1:${port}`, { waitUntil: 'domcontentloaded' });
  const pairingField = page.getByLabel('一次性配对码', { exact: true });
  await pairingField.fill('11111111');
  const firstDiagnostic = await failureScreenshot(page);
  await pairingField.fill('88888888');
  assert.equal(firstDiagnostic.equals(await failureScreenshot(page)), true, '失败截图必须遮罩一次性配对码。');

  // Must-fix #3：首次 /api/state 连续失败时自动退避重试，且首次成功前零订阅、成功后仅 1 条订阅且握手后重读一次快照
  let initialStateAttempts = 0;
  let postHandshakeRefreshes = 0;
  let initialEventRequests = 0;
  let firstStateSucceeded = false;
  let eventsOpened = false;
  const eventRequestTracker = (request: { url(): string }) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname === '/api/events') {
      initialEventRequests++;
      assert(firstStateSucceeded, '首次 /api/state 成功前不得提前建立 /api/events 订阅。');
    }
  };
  page.on('request', eventRequestTracker);
  let waitHandshakeSync!: () => void;
  const handshakeSyncDone = new Promise<void>((resolve) => {
    waitHandshakeSync = resolve;
  });
  const initialStateHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    initialStateAttempts++;
    if (initialStateAttempts <= 2) {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: '服务初始化中', code: 'UNAVAILABLE' }),
      });
      return;
    }
    const response = await route.fetch();
    const json = await response.json();
    // 直接校验真实后端 v0.2.1 契约字段
    assert.equal(typeof json.lastEventSeq, 'number', '/api/state 必须返回数字型 lastEventSeq。');
    assert.equal(typeof json.queueBlocks, 'object', '/api/state 必须返回 queueBlocks 对象。');
    assert(json.queueBlocks !== null && !Array.isArray(json.queueBlocks));
    assert.equal(typeof json.stopAll, 'object', '/api/state 必须返回 stopAll 状态对象。');
    assert(json.stopAll !== null);
    firstStateSucceeded = true;
    if (eventsOpened) {
      postHandshakeRefreshes++;
      waitHandshakeSync();
    }
    await route.fulfill({ response, json });
  };
  const initialEventObserver = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    eventsOpened = true;
    await route.fallback();
  };
  await page.route('**/api/state', initialStateHandler);
  await page.route('**/api/events', initialEventObserver);

  await pairingField.fill(server.issuePairingCode());
  await page.getByRole('button', { name: '配对并进入' }).click();
  await page.getByRole('heading', { name: '暂时无法连接本地服务' }).waitFor();
  assert.equal(initialEventRequests, 0, '首次快照失败期间不得发起 /api/events 连接。');
  await page.getByRole('button', { name: '任务看板', exact: true }).waitFor();
  await handshakeSyncDone;
  await page.waitForTimeout(150);
  assert.equal(initialEventRequests, 1, '首次恢复后全工作台只能建立 1 条 /api/events 订阅。');
  assert(initialStateAttempts >= 4 && postHandshakeRefreshes >= 1, '首次 SSE 握手后必须补读一次快照。');
  page.off('request', eventRequestTracker);
  await page.unroute('**/api/state', initialStateHandler);
  await page.unroute('**/api/events', initialEventObserver);

  // 添加项目
  await page.getByRole('button', { name: '项目与连接', exact: true }).click();
  await page.getByRole('button', { name: '添加项目', exact: true }).click();
  await page.getByLabel('项目名称', { exact: true }).fill('浏览器验证项目');
  await page.getByLabel('仓库绝对路径', { exact: false }).fill(projectPath);
  await page.getByRole('button', { name: '检查并添加项目', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.project-row').count(), 1);

  // Must-fix #6：POST /api/rules 在途期间表单内控件必须禁用，防止关闭前继续编辑静默丢失
  let releaseDelayedRule!: () => void;
  const delayedRulePending = new Promise<void>((resolve) => {
    releaseDelayedRule = resolve;
  });
  let rulePostSeen!: () => void;
  const waitRulePost = new Promise<void>((resolve) => {
    rulePostSeen = resolve;
  });
  let delayedRuleOnce = true;
  const delayedRuleHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    if (route.request().method() === 'POST' && delayedRuleOnce) {
      delayedRuleOnce = false;
      rulePostSeen();
      await delayedRulePending;
    }
    await route.fallback();
  };
  await page.route('**/api/rules', delayedRuleHandler);
  await page.getByRole('button', { name: '新增 / 导入', exact: true }).click();
  await page.getByLabel('规则内容', { exact: true }).fill('输出先给结论，并附上可核对的证据。');
  await page.getByLabel('我已检查内容与作用范围，确认将其保存为正式规则').check();
  await page.getByRole('button', { name: '确认保存规则', exact: true }).click();
  await waitRulePost;
  assert(await page.getByLabel('规则内容', { exact: true }).isDisabled(), '保存规则请求在途时输入框必须锁定。');
  assert(await page.getByLabel('内容类型', { exact: true }).isDisabled(), '保存规则请求在途时下拉框必须锁定。');
  assert(
    await page.getByLabel('我已检查内容与作用范围，确认将其保存为正式规则').isDisabled(),
    '保存规则请求在途时确认复选框必须锁定。',
  );
  releaseDelayedRule();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.unroute('**/api/rules', delayedRuleHandler);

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

  // Must-fix #6：POST /api/profiles 在途期间角色表单所有输入控件必须锁定
  let releaseDelayedProfile!: () => void;
  const delayedProfilePending = new Promise<void>((resolve) => {
    releaseDelayedProfile = resolve;
  });
  let profilePostSeen!: () => void;
  const waitProfilePost = new Promise<void>((resolve) => {
    profilePostSeen = resolve;
  });
  let delayedProfileOnce = true;
  const delayedProfileHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    if (route.request().method() === 'POST' && delayedProfileOnce) {
      delayedProfileOnce = false;
      profilePostSeen();
      await delayedProfilePending;
    }
    await route.fallback();
  };
  await page.route('**/api/profiles', delayedProfileHandler);
  await page.getByRole('button', { name: '新建角色', exact: true }).click();
  await page.getByLabel('角色名称', { exact: true }).fill('文档检查员');
  await page.getByLabel('职责', { exact: true }).selectOption('reviewer');
  await page.getByLabel('职责边界与交付要求', { exact: true }).fill('只读检查文档准确性。');
  await page.getByRole('button', { name: '保存角色档案', exact: true }).click();
  await waitProfilePost;
  assert(await page.getByLabel('角色名称', { exact: true }).isDisabled(), '保存角色请求在途时角色名称必须锁定。');
  assert(
    await page.getByLabel('职责边界与交付要求', { exact: true }).isDisabled(),
    '保存角色请求在途时说明框必须锁定。',
  );
  releaseDelayedProfile();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.unroute('**/api/profiles', delayedProfileHandler);
  const docReviewer = server.core.snapshot().profiles.find((profile) => profile.name === '文档检查员');
  assert(docReviewer, '文档检查员应真实写入数据库。');

  // 建议 #4：不带 requestId 的写接口（POST /api/projects）返回 503 时不得伪称使用请求编号去重，也不显示跨页重试横幅
  let failProjectOnce = true;
  const failProjectHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    if (route.request().method() === 'POST' && failProjectOnce) {
      failProjectOnce = false;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: '项目写入超时', code: 'TIMEOUT' }),
      });
      return;
    }
    await route.fallback();
  };
  await page.route('**/api/projects', failProjectHandler);
  await page.getByRole('button', { name: '添加项目', exact: true }).click();
  await page.getByLabel('项目名称', { exact: true }).fill('无请求编号超时测试');
  await page.getByLabel('仓库绝对路径', { exact: false }).fill(projectPath);
  await page.getByRole('button', { name: '检查并添加项目', exact: true }).click();
  const projectErrorText = await page.getByRole('dialog').getByRole('alert').innerText();
  assert(projectErrorText.includes('未绑定请求编号'), '无 requestId 接口失败应明确提示未绑定请求编号。');
  assert(!projectErrorText.includes('沿用同一次请求编号'), '无 requestId 接口失败不得错误承诺按编号去重。');
  await page.getByRole('button', { name: '关闭弹窗', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('button', { name: /^重试上次提交/ }).count(), 0);
  await page.unroute('**/api/projects', failProjectHandler);

  // 创建两条内容相同的独立任务
  await page.getByRole('button', { name: /^任务看板/ }).click();
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.getByRole('button', { name: '新建任务', exact: true }).click();
    await page.getByLabel('任务标题', { exact: true }).fill('补充使用文档');
    await page.getByLabel('目标', { exact: true }).fill('记录本地安装步骤和文件位置。');
    await page.getByLabel('验收条件', { exact: true }).fill('路径清楚，命令可复现，限制如实说明。');
    await page.getByRole('button', { name: '创建任务', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
  }
  assert.equal(server.core.snapshot().tasks.length, 2, '两次独立的创建意图允许保存同内容任务。');
  await page.getByRole('note').filter({ hasText: 'AI 自动派单在此版本尚未启用' }).waitFor();
  assert.equal(await page.locator('.stats-grid').count(), 0);
  assert.equal(await page.locator('.kanban-column').count(), 5);
  await page.getByRole('button', { name: '列表', exact: true }).click();
  assert.equal(await page.locator('.task-row').count(), 2);
  await page.getByRole('button', { name: '看板', exact: true }).click();
  await page.locator('.task-card').first().click();
  const activeTaskId = decodeURIComponent(new URL(page.url()).hash.replace(/^#tasks\//, '').split('?')[0]);
  const activeShortId = activeTaskId.slice(0, 8);
  await page.locator('.detail-aside').getByText(`#${activeShortId}`, { exact: true }).waitFor();
  assert(await page.getByRole('button', { name: '启动任务', exact: true }).isDisabled());
  await page.getByLabel('补充任务讨论', { exact: true }).fill('@实现者 这是一条讨论，不授权执行。');
  await page.getByRole('button', { name: '记录讨论', exact: true }).click();
  await page.locator('.timeline').getByText('@实现者 这是一条讨论，不授权执行。', { exact: true }).waitFor();
  assert.equal(server.core.snapshot().runs.length, 0);

  // 写入成功但随后刷新失败：清空输入且仅提供重试刷新，并在点击“重试刷新”前阻止自动退避抢先移除按钮
  let failStateForComment = true;
  let holdAutoRetryBeforeClick = false;
  let releaseManualRefreshGate!: () => void;
  const manualRefreshGate = new Promise<void>((resolve) => {
    releaseManualRefreshGate = resolve;
  });
  const failStateHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    if (failStateForComment) {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: '状态服务暂不可用', code: 'UNAVAILABLE' }),
      });
      return;
    }
    if (holdAutoRetryBeforeClick) {
      await manualRefreshGate;
    }
    await route.fallback();
  };
  await page.route('**/api/state', failStateHandler);
  await page.getByLabel('补充任务讨论', { exact: true }).fill('保存成功但刷新失败测试');
  await page.getByRole('button', { name: '记录讨论', exact: true }).click();
  await page.getByRole('button', { name: '重试刷新', exact: true }).waitFor();
  await page.waitForFunction(
    () => (document.getElementById('task-comment') as HTMLTextAreaElement | null)?.value === '',
  );
  assert.equal(
    server.core.snapshot().events.filter((event) => event.text === '保存成功但刷新失败测试').length,
    1,
    '写入成功后刷新失败不得残留或重复写入。',
  );
  assert.equal(await page.getByRole('button', { name: /^重试上次提交/ }).count(), 0);
  holdAutoRetryBeforeClick = true;
  failStateForComment = false;
  await page.getByRole('button', { name: '重试刷新', exact: true }).click();
  holdAutoRetryBeforeClick = false;
  releaseManualRefreshGate();
  await page.locator('.timeline').getByText('保存成功但刷新失败测试', { exact: true }).waitFor();
  await page.unroute('**/api/state', failStateHandler);

  // Must-fix #1（9eafe98 复审）：同页直接点击横幅“重试上次提交”成功后同样清空原稿且禁用再次误点；并发新草稿保留
  const bannerSamePageIds: string[] = [];
  let releaseBannerRetry!: () => void;
  const bannerRetryPending = new Promise<void>((resolve) => {
    releaseBannerRetry = resolve;
  });
  let bannerRetrySeen!: () => void;
  const waitBannerRetry = new Promise<void>((resolve) => {
    bannerRetrySeen = resolve;
  });
  let bannerStep = 0;
  const bannerSamePageHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const request = route.request();
    if (request.method() !== 'POST') {
      await route.fallback();
      return;
    }
    const body = request.postDataJSON() as { requestId?: string };
    bannerSamePageIds.push(String(body.requestId || ''));
    bannerStep++;
    if (bannerStep === 1 || bannerStep === 3) {
      const realCommitted = await route.fetch();
      assert.equal(realCommitted.status(), 200);
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: '写入回执超时', code: 'TIMEOUT' }),
      });
      return;
    }
    if (bannerStep === 4) {
      bannerRetrySeen();
      await bannerRetryPending;
    }
    await route.fallback();
  };
  await page.route(/\/api\/tasks\/[^/]+\/comment$/, bannerSamePageHandler);
  await page.getByLabel('补充任务讨论', { exact: true }).fill('同页横幅重试清空草稿');
  await page.getByRole('button', { name: '记录讨论', exact: true }).click();
  const samePageBannerRetryBtn = page.getByRole('button', {
    name: `重试上次提交：保存讨论记录（浏览器验证项目 / 任务「补充使用文档」#${activeShortId}：“同页横幅重试清空草稿”）`,
    exact: true,
  });
  await samePageBannerRetryBtn.waitFor();
  const samePageBannerRespPromise = page.waitForResponse(
    (res) =>
      res.request().method() === 'POST' &&
      res.url().endsWith(`/api/tasks/${encodeURIComponent(activeTaskId)}/comment`) &&
      res.status() === 200,
  );
  await samePageBannerRetryBtn.click();
  await samePageBannerRespPromise;
  await samePageBannerRetryBtn.waitFor({ state: 'hidden' });
  await page.waitForFunction(
    () => !(document.querySelector('button[aria-label="刷新记录"]') as HTMLButtonElement | null)?.disabled,
  );
  await page.locator('.timeline').getByText('同页横幅重试清空草稿', { exact: true }).waitFor();
  assert.equal(bannerSamePageIds[0], bannerSamePageIds[1], '同页横幅重试必须沿用同一次 requestId。');
  assert.equal(
    server.core.snapshot().events.filter((event) => event.text === '同页横幅重试清空草稿').length,
    1,
    '同页横幅重试后 SQLite 只能有 1 条记录。',
  );
  assert.equal(
    await page.getByLabel('补充任务讨论', { exact: true }).inputValue(),
    '',
    '通过横幅重试确认成功后必须清空原输入框草稿。',
  );
  assert(
    await page.getByRole('button', { name: '记录讨论', exact: true }).isDisabled(),
    '原草稿清空后「记录讨论」按钮必须禁用，防止同页误点再交第 2 条。',
  );

  await page.getByLabel('补充任务讨论', { exact: true }).fill('横幅重放在途旧草稿');
  await page.getByRole('button', { name: '记录讨论', exact: true }).click();
  const samePageDraftRetryBtn = page.getByRole('button', {
    name: `重试上次提交：保存讨论记录（浏览器验证项目 / 任务「补充使用文档」#${activeShortId}：“横幅重放在途旧草稿”）`,
    exact: true,
  });
  await samePageDraftRetryBtn.waitFor();
  await samePageDraftRetryBtn.click();
  await waitBannerRetry;
  await page.getByLabel('补充任务讨论', { exact: true }).fill('横幅重放期间新草稿');
  const samePageDraftRespPromise = page.waitForResponse(
    (res) =>
      res.request().method() === 'POST' &&
      res.url().endsWith(`/api/tasks/${encodeURIComponent(activeTaskId)}/comment`) &&
      res.status() === 200,
  );
  releaseBannerRetry();
  await samePageDraftRespPromise;
  await samePageDraftRetryBtn.waitFor({ state: 'hidden' });
  await page.waitForFunction(
    () => !(document.querySelector('button[aria-label="刷新记录"]') as HTMLButtonElement | null)?.disabled,
  );
  await page.locator('.timeline').getByText('横幅重放在途旧草稿', { exact: true }).waitFor();
  assert.equal(server.core.snapshot().events.filter((event) => event.text === '横幅重放在途旧草稿').length, 1);
  assert.equal(
    await page.getByLabel('补充任务讨论', { exact: true }).inputValue(),
    '横幅重放期间新草稿',
    '横幅重试期间用户改写的新草稿不得被清空。',
  );
  assert(await page.getByRole('button', { name: '记录讨论', exact: true }).isEnabled());
  await page.getByLabel('补充任务讨论', { exact: true }).fill('');
  await page.unroute(/\/api\/tasks\/[^/]+\/comment$/, bannerSamePageHandler);

  // Must-fix #5 & #8：真实落库后返回 503 -> 同页重试复用同 requestId（SQLite 仅 1 条），提交期间新草稿保留
  const samePageRequestIds: string[] = [];
  let releaseSecondComment!: () => void;
  const secondCommentPending = new Promise<void>((resolve) => {
    releaseSecondComment = resolve;
  });
  let secondCommentSeen!: () => void;
  const waitSecondComment = new Promise<void>((resolve) => {
    secondCommentSeen = resolve;
  });
  const samePageCommentHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const request = route.request();
    if (request.method() !== 'POST') {
      await route.fallback();
      return;
    }
    const body = request.postDataJSON() as { requestId?: string };
    samePageRequestIds.push(String(body.requestId || ''));
    if (samePageRequestIds.length === 1) {
      // 真实先转发到后端完成 SQLite 落库，再模拟回包丢失（503）
      const realCommitted = await route.fetch();
      assert.equal(realCommitted.status(), 200);
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: '写入响应超时', code: 'TIMEOUT' }),
      });
      return;
    }
    secondCommentSeen();
    await secondCommentPending;
    await route.fallback();
  };
  await page.route(/\/api\/tasks\/[^/]+\/comment$/, samePageCommentHandler);
  await page.getByLabel('补充任务讨论', { exact: true }).fill('真实落库后同页重试测试');
  await page.getByRole('button', { name: '记录讨论', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: '无法确认操作是否已保存' }).waitFor();
  assert.equal(
    server.core.snapshot().events.filter((event) => event.text === '真实落库后同页重试测试').length,
    1,
    '服务端第一次已将评论写入 SQLite。',
  );
  await page.getByRole('button', { name: '记录讨论', exact: true }).click();
  await waitSecondComment;
  await page.getByLabel('补充任务讨论', { exact: true }).fill('发送期间的新草稿');
  const secondCommentRespPromise = page.waitForResponse(
    (res) =>
      res.request().method() === 'POST' &&
      res.url().endsWith(`/api/tasks/${encodeURIComponent(activeTaskId)}/comment`) &&
      res.status() === 200,
  );
  releaseSecondComment();
  await secondCommentRespPromise;
  await page.getByRole('button', { name: /^重试上次提交/ }).waitFor({ state: 'hidden' });
  await page.waitForFunction(
    () => !(document.querySelector('button[aria-label="刷新记录"]') as HTMLButtonElement | null)?.disabled,
  );
  await page.locator('.timeline').getByText('真实落库后同页重试测试', { exact: true }).waitFor();
  assert.equal(samePageRequestIds.length, 2);
  assert.equal(samePageRequestIds[0], samePageRequestIds[1], '同页重试必须复用同一次 requestId。');
  assert.equal(
    server.core.snapshot().events.filter((event) => event.text === '真实落库后同页重试测试').length,
    1,
    '同 requestId 重试后 SQLite 仍只能有 1 条记录。',
  );
  assert.equal(await page.getByLabel('补充任务讨论', { exact: true }).inputValue(), '发送期间的新草稿');
  await page.getByLabel('补充任务讨论', { exact: true }).fill('');
  await page.unroute(/\/api\/tasks\/[^/]+\/comment$/, samePageCommentHandler);

  // Must-fix #5 & #8：跨页面切换后仍保留未知写入意图，通过工作台横幅重试不重复，确认后再交相同文案生成新 requestId
  const crossNavIds: string[] = [];
  let dropCrossNavFirst = true;
  const crossNavHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const request = route.request();
    if (request.method() !== 'POST') {
      await route.fallback();
      return;
    }
    const body = request.postDataJSON() as { requestId?: string };
    crossNavIds.push(String(body.requestId || ''));
    if (dropCrossNavFirst) {
      dropCrossNavFirst = false;
      const realCommitted = await route.fetch();
      assert.equal(realCommitted.status(), 200);
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: '响应丢失', code: 'TIMEOUT' }),
      });
      return;
    }
    await route.fallback();
  };
  await page.route(/\/api\/tasks\/[^/]+\/comment$/, crossNavHandler);
  await page.getByLabel('补充任务讨论', { exact: true }).fill('跨页恢复同一写入');
  await page.getByRole('button', { name: '记录讨论', exact: true }).click();
  const crossNavRetryBtn = page.getByRole('button', {
    name: `重试上次提交：保存讨论记录（浏览器验证项目 / 任务「补充使用文档」#${activeShortId}：“跨页恢复同一写入”）`,
    exact: true,
  });
  await crossNavRetryBtn.waitFor();

  // 离开任务详情页到看板，工作台级横幅继续保留“重试上次提交”与“放弃本次重试”
  await page.getByRole('button', { name: /^任务看板/ }).click();
  await crossNavRetryBtn.waitFor();
  await crossNavRetryBtn.click();
  await page.locator('.toast').filter({ hasText: '讨论记录已保存' }).waitFor();
  await crossNavRetryBtn.waitFor({ state: 'hidden' });
  assert.equal(crossNavIds.length, 2);
  assert.equal(crossNavIds[0], crossNavIds[1], '跨页面从横幅重试必须沿用原来的 requestId。');
  assert.equal(
    server.core.snapshot().events.filter((event) => event.taskId === activeTaskId && event.text === '跨页恢复同一写入')
      .length,
    1,
    '跨页重试命中真实后端幂等缓存后 SQLite 只能有 1 条记录。',
  );

  // 返回详情页再次提交完全相同的文案：此前已确认保存，此次必须分配新的 requestId 并新增第 2 条记录
  await page.locator('.task-card').filter({ hasText: '补充使用文档' }).first().click();
  await page.getByLabel('补充任务讨论', { exact: true }).fill('跨页恢复同一写入');
  await page.getByRole('button', { name: '记录讨论', exact: true }).click();
  await page.waitForFunction((targetId) => {
    const items = document.querySelectorAll('.timeline li');
    return Array.from(items).filter((el) => el.textContent?.includes('跨页恢复同一写入')).length === 2;
  }, activeTaskId);
  assert.equal(crossNavIds.length, 3);
  assert.notEqual(crossNavIds[2], crossNavIds[0], '已确认写操作后再次提交同文案必须使用新的 requestId。');
  assert.equal(
    server.core.snapshot().events.filter((event) => event.taskId === activeTaskId && event.text === '跨页恢复同一写入')
      .length,
    2,
  );
  await page.unroute(/\/api\/tasks\/[^/]+\/comment$/, crossNavHandler);

  // 验证“放弃本次重试”可以清理未确认意图
  let abortTestDropOnce = true;
  const abortTestHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    if (route.request().method() === 'POST' && abortTestDropOnce) {
      abortTestDropOnce = false;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: '暂不可用', code: 'UNAVAILABLE' }),
      });
      return;
    }
    await route.fallback();
  };
  await page.route(/\/api\/tasks\/[^/]+\/comment$/, abortTestHandler);
  await page.getByLabel('补充任务讨论', { exact: true }).fill('放弃后清除横幅');
  await page.getByRole('button', { name: '记录讨论', exact: true }).click();
  const abandonBtn = page.getByRole('button', {
    name: `放弃本次重试：保存讨论记录（浏览器验证项目 / 任务「补充使用文档」#${activeShortId}：“放弃后清除横幅”）`,
    exact: true,
  });
  await abandonBtn.waitFor();
  await abandonBtn.click();
  await page.getByRole('button', { name: /^重试上次提交/ }).waitFor({ state: 'hidden' });
  await page.getByLabel('补充任务讨论', { exact: true }).fill('');
  await page.unroute(/\/api\/tasks\/[^/]+\/comment$/, abortTestHandler);

  // 暂停派单 0 项检查、SSE 断线重连 + 全局事件不推进游标
  await page.getByRole('button', { name: '暂停派单', exact: true }).click();
  await page.getByRole('button', { name: '恢复派单', exact: true }).waitFor();
  await page.getByText('当前没有可停止的活动执行', { exact: false }).waitFor();
  assert(await page.getByRole('button', { name: '请求停止全部（0 项）', exact: true }).isDisabled());

  let interruptedAt: number | undefined;
  let stateRequestsAfterInterrupt = 0;
  let releaseSecondStateFailure!: () => void;
  const twoFailuresObserved = new Promise<void>((resolve) => {
    releaseSecondStateFailure = resolve;
  });
  await page.route('**/api/state', async (route) => {
    if (interruptedAt !== undefined && stateRequestsAfterInterrupt < 2) {
      stateRequestsAfterInterrupt++;
      if (stateRequestsAfterInterrupt === 2) releaseSecondStateFailure();
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: '服务暂时不可用', code: 'UNAVAILABLE' }),
      });
      return;
    }
    await route.continue();
  });
  await page.route('**/api/events', async (route) => {
    if (interruptedAt !== undefined) {
      await route.continue();
      return;
    }
    const event = server.core.comment(activeTaskId, '验证事件流续读');
    interruptedAt = event.seq;
    await route.fulfill({
      contentType: 'text/event-stream',
      body: `id: ${event.seq}\nevent: change\ndata: ${JSON.stringify(event)}\n\n`,
    });
  });
  const resumed = page.waitForRequest(
    (request) =>
      new URL(request.url()).pathname === '/api/events' &&
      interruptedAt !== undefined &&
      request.headers()['last-event-id'] === String(interruptedAt) &&
      !!request.headers().authorization,
  );
  await page.reload({ waitUntil: 'domcontentloaded' });
  await twoFailuresObserved;
  await resumed;
  await page.getByRole('button', { name: '恢复派单', exact: true }).waitFor();
  await page.getByText('验证事件流续读', { exact: true }).waitFor();
  assert(stateRequestsAfterInterrupt >= 2);
  await page.unroute('**/api/state');
  await page.unroute('**/api/events');
  await page.getByRole('button', { name: '恢复派单', exact: true }).click();
  await page.getByRole('button', { name: '暂停派单', exact: true }).waitFor();
  await page.locator('.toast').filter({ hasText: '已解除暂停，AI 派单仍未启用' }).waitFor();

  let sentGlobalChange = false;
  await page.route('**/api/events', async (route) => {
    if (sentGlobalChange) {
      await route.continue();
      return;
    }
    sentGlobalChange = true;
    server.core.setPaused(true);
    await route.fulfill({ contentType: 'text/event-stream', body: 'event: change\ndata: {"global":true}\n\n' });
  });
  const resumedAfterGlobal = page.waitForRequest(
    (request) =>
      new URL(request.url()).pathname === '/api/events' &&
      sentGlobalChange &&
      request.headers()['last-event-id'] === String(interruptedAt) &&
      !!request.headers().authorization,
  );
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: '恢复派单', exact: true }).waitFor();
  await resumedAfterGlobal;
  await page.unroute('**/api/events');
  await page.getByRole('button', { name: '恢复派单', exact: true }).click();
  await page.getByRole('button', { name: '暂停派单', exact: true }).waitFor();

  // Must-fix #2：并发触发刷新时 /api/state 严格串行并合并排队；且禁止接收 lastEventSeq 低于当前值的旧快照
  let inFlightState = 0;
  let maxConcurrentState = 0;
  let stateFetchIndex = 0;
  let firstStateHeldSeen!: () => void;
  const waitFirstStateHeld = new Promise<void>((resolve) => {
    firstStateHeldSeen = resolve;
  });
  let releaseFirstStateHold!: () => void;
  const firstStateHold = new Promise<void>((resolve) => {
    releaseFirstStateHold = resolve;
  });
  let secondStateSeen!: () => void;
  const waitSecondState = new Promise<void>((resolve) => {
    secondStateSeen = resolve;
  });
  let currentMaxSeq = 0;
  const serializeStateHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    stateFetchIndex++;
    inFlightState++;
    maxConcurrentState = Math.max(maxConcurrentState, inFlightState);
    try {
      if (stateFetchIndex === 1) {
        firstStateHeldSeen();
        await firstStateHold;
        const response = await route.fetch();
        const body = await response.json();
        currentMaxSeq = body.lastEventSeq;
        await route.fulfill({ response, json: body });
        return;
      }
      if (stateFetchIndex === 2) {
        secondStateSeen();
        const response = await route.fetch();
        const body = await response.json();
        currentMaxSeq = body.lastEventSeq;
        await route.fulfill({ response, json: body });
        return;
      }
      // 第 3 次刻意返回低于当前已展示 lastEventSeq 的旧快照
      const response = await route.fetch();
      const body = await response.json();
      body.lastEventSeq = Math.max(0, currentMaxSeq - 1);
      const t = body.tasks.find((item: { id: string }) => item.id === activeTaskId);
      if (t) t.title = '倒退旧快照标题';
      await route.fulfill({ response, json: body });
    } finally {
      inFlightState--;
    }
  };
  await page.route('**/api/state', serializeStateHandler);
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await waitFirstStateHeld;
  // 第 1 个请求尚未返回时连发 2 次后台刷新，必须合并为仅 1 个后续待执行拉取，不得并发请求
  server.core.comment(activeTaskId, '串行合并触发 1');
  server.core.comment(activeTaskId, '串行合并触发 2');
  await page.waitForTimeout(550);
  assert.equal(maxConcurrentState, 1, '在途 /api/state 并发数绝不允许超过 1。');
  releaseFirstStateHold();
  await waitSecondState;
  await page.locator('.timeline').getByText('串行合并触发 2', { exact: true }).waitFor();
  assert.equal(stateFetchIndex, 2, '多次排队触发应合并为 1 次后续拉取。');
  // 触发第 3 次刷新，接收更低 lastEventSeq 快照，界面必须拒绝回退
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.waitForTimeout(120);
  assert.equal(await page.getByText('倒退旧快照标题').count(), 0, '绝不允许应用 lastEventSeq 更低的快照。');
  await page.getByRole('heading', { name: '补充使用文档' }).waitFor();
  await page.unroute('**/api/state', serializeStateHandler);

  // 确定性测试手动重试刷新 vs 自动退避：阻止手动触发期间并发重叠
  let manualBlockOnce = true;
  let releaseManualDelay!: () => void;
  const manualDelay = new Promise<void>((resolve) => {
    releaseManualDelay = resolve;
  });
  let failAutoOnce = true;
  const manualVsAutoHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    if (failAutoOnce) {
      failAutoOnce = false;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: '自动刷新瞬断', code: 'UNAVAILABLE' }),
      });
      return;
    }
    if (manualBlockOnce) {
      manualBlockOnce = false;
      await manualDelay;
    }
    await route.fallback();
  };
  await page.route('**/api/state', manualVsAutoHandler);
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByRole('button', { name: '重试刷新', exact: true }).waitFor();
  await page.getByRole('button', { name: '重试刷新', exact: true }).click();
  releaseManualDelay();
  await page.getByRole('status').filter({ hasText: '已获取最新记录' }).waitFor();
  await page.unroute('**/api/state', manualVsAutoHandler);

  // 桌面与移动端视口布局回归验证
  const screenshotDir = join(root, 'artifacts');
  await mkdir(screenshotDir, { recursive: true });
  await page.screenshot({ path: join(screenshotDir, 'browser-task-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.locator('.dispatch-control > span').filter({ hasText: '派单入口未启用' }).waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: /^任务看板/ }).click();
  await page.screenshot({ path: join(screenshotDir, 'browser-board-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.locator('.dispatch-control > span').isVisible());
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await page.screenshot({ path: join(screenshotDir, 'browser-board-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });

  // 真实后端：创建成果可下载任务，并测试 Must-fix #7（已在 artifacts 标签下点击 acceptance 深链时仍滚入并聚焦）
  const project = server.core.snapshot().projects[0];
  const baseCommit = project.baseCommit;
  const downloadTask = server.core.createTask({
    requestId: 'download',
    projectId: project.id,
    title: '核对下载文件',
    goal: '预览并下载成果',
    criteria: '文件内容一致',
    ownerId: 'codex-implementer',
  });
  const downloadWorkspace = await createTaskWorkspace(
    project.path,
    baseCommit,
    join(server.dataDir, 'workspaces'),
    downloadTask.id,
  );
  const downloadRun = server.core.enqueueTask({
    requestId: 'download-start',
    taskId: downloadTask.id,
    expectedVersion: downloadTask.version,
    workspacePath: downloadWorkspace.path,
  });
  assert.equal(server.core.claimNext()?.id, downloadRun.id);
  const downloadContent = '经过配对的成果下载。';
  await writeFile(join(downloadWorkspace.path, 'result.txt'), downloadContent);
  server.core.confirmResult({ runId: downloadRun.id, status: 'succeeded', evidence: 'Browser fixture completed.' });
  const downloadSnap = await captureArtifact({
    workspacePath: downloadWorkspace.path,
    baseCommit,
    artifactRoot: join(server.dataDir, 'artifacts'),
    artifactId: 'browser-result',
    runId: downloadRun.id,
  });
  const downloadArtifact = server.core.addArtifact(
    {
      runId: downloadRun.id,
      baseCommit,
      path: downloadSnap.path,
      hash: downloadSnap.artifactHash,
      files: downloadSnap.manifest,
      diff: await readFile(downloadSnap.diffPath, 'utf8'),
      summary: '文件预览测试',
    },
    downloadSnap.snapshotPath,
  );
  await page.locator('.task-card').filter({ hasText: downloadTask.title }).click();
  await page.getByRole('tab', { name: /成果与复核/ }).click();
  await page.getByText('文件清单', { exact: true }).click();
  await page.getByRole('button', { name: 'result.txt', exact: true }).click();
  await page.getByText(downloadContent, { exact: true }).waitFor();
  const fileDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载 result.txt', exact: true }).click();
  const file = await fileDownload;
  assert.equal(file.suggestedFilename(), 'result.txt');
  assert.equal(await readFile((await file.path())!, 'utf8'), downloadContent);

  // Must-fix #7：当前已处于“成果与复核”标签时切换到 acceptance 深链，目标成果卡片仍须获焦与高亮
  await page.getByRole('tab', { name: /成果与复核/ }).focus();
  await page.evaluate(
    ([tid, aid]) => {
      window.location.hash = `tasks/${encodeURIComponent(tid)}?type=acceptance&id=${encodeURIComponent(aid)}`;
    },
    [downloadTask.id, downloadArtifact.id],
  );
  await page.waitForFunction(
    (expectedId) => document.activeElement === document.querySelector(`[data-focus-id="acceptance:${expectedId}"]`),
    downloadArtifact.id,
  );
  assert(
    await page
      .locator(`[data-focus-id="acceptance:${downloadArtifact.id}"]`)
      .evaluate((el) => el.classList.contains('focused-target')),
    '已在成果标签时也必须触发 acceptance 深链聚焦与高亮。',
  );

  // Must-fix #1 & #8：真实 SQLite 下的 skip-review（收起清草稿 + v2 展开失效重填 + queueBlocks 真实展示 + 跳过排队中复核）
  const skipTask = server.core.createTask({
    requestId: 'skip-flow-task',
    projectId: project.id,
    title: '真实跳过排队复核任务',
    goal: '验证真实跳过与版本变化行为',
    criteria: '旧草稿不串用到新成果，排队复核可被真实跳过',
    ownerId: 'codex-implementer',
    reviewerIds: ['harness-reviewer'],
  });
  const skipWs1 = await createTaskWorkspace(project.path, baseCommit, join(server.dataDir, 'workspaces'), skipTask.id);
  const skipImpl1 = server.core.enqueueTask({
    requestId: 'skip-impl-1',
    taskId: skipTask.id,
    expectedVersion: server.core.getTask(skipTask.id).version,
    workspacePath: skipWs1.path,
  });
  assert.equal(server.core.claimNext()?.id, skipImpl1.id);
  await writeFile(join(skipWs1.path, 'skip-note.txt'), 'artifact v1\n');
  server.core.confirmResult({ runId: skipImpl1.id, status: 'succeeded', evidence: 'skip impl v1 done' });
  const skipSnap1 = await captureArtifact({
    workspacePath: skipWs1.path,
    baseCommit,
    artifactRoot: join(server.dataDir, 'artifacts'),
    artifactId: 'skip-art-1',
    runId: skipImpl1.id,
  });
  server.core.addArtifact(
    {
      runId: skipImpl1.id,
      baseCommit,
      path: skipSnap1.path,
      hash: skipSnap1.artifactHash,
      files: skipSnap1.manifest,
      diff: await readFile(skipSnap1.diffPath, 'utf8'),
      summary: '跳过测试成果 v1',
    },
    skipSnap1.snapshotPath,
  );

  await page.getByRole('button', { name: /^任务看板/ }).click();
  await page.locator('.task-card').filter({ hasText: skipTask.title }).click();
  await page.getByRole('button', { name: '前往成果与复核处理', exact: true }).click();
  await page.getByText('暂不能领取（工具暂不可派单）：当前工具无法领取这类执行。', { exact: true }).waitFor();
  await page.getByRole('button', { name: '记录跳过决定', exact: true }).click();
  await page.getByLabel('跳过原因', { exact: true }).fill('第一版未核对草稿');
  await page.getByRole('button', { name: '收起', exact: true }).click();

  // 在真实后端将任务推进到第 2 轮并生成成果 v2（先停止排队复核，再返工 + 完成实现）
  server.core.requestStop(skipTask.id);
  server.core.reworkTask({
    requestId: 'skip-rework-2',
    taskId: skipTask.id,
    expectedVersion: server.core.getTask(skipTask.id).version,
    goal: '生成第二版成果以验证收起清草稿',
  });
  const skipImpl2 = server.core.enqueueTask({
    requestId: 'skip-impl-2',
    taskId: skipTask.id,
    expectedVersion: server.core.getTask(skipTask.id).version,
    workspacePath: skipWs1.path,
  });
  assert.equal(server.core.claimNext()?.id, skipImpl2.id);
  await writeFile(join(skipWs1.path, 'skip-note.txt'), 'artifact v2\n');
  server.core.confirmResult({ runId: skipImpl2.id, status: 'succeeded', evidence: 'skip impl v2 done' });
  const skipSnap2 = await captureArtifact({
    workspacePath: skipWs1.path,
    baseCommit,
    artifactRoot: join(server.dataDir, 'artifacts'),
    artifactId: 'skip-art-2',
    runId: skipImpl2.id,
  });
  server.core.addArtifact(
    {
      runId: skipImpl2.id,
      baseCommit,
      path: skipSnap2.path,
      hash: skipSnap2.artifactHash,
      files: skipSnap2.manifest,
      diff: await readFile(skipSnap2.diffPath, 'utf8'),
      summary: '跳过测试成果 v2',
    },
    skipSnap2.snapshotPath,
  );

  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByText('当前成果 v2', { exact: false }).waitFor();
  await page.getByRole('button', { name: '记录跳过决定', exact: true }).click();
  assert.equal(
    await page.getByLabel('跳过原因', { exact: true }).inputValue(),
    '',
    '收起跳过表单后草稿必须整份丢弃，绝不得串用到成果 v2。',
  );
  await page.getByText('本次跳过将固定记录针对 成果 v2').waitFor();
  await page.getByLabel('跳过原因', { exact: true }).fill('第二版草稿在展开期间过期');

  // 保持跳过表单展开状态，暂停背景刷新以免中间 artifactId=null 的返工态卸载表单，直接观测从 v2 跳至 v3 的失效警告与重新填写
  let releaseV3SetupHold!: () => void;
  const v3SetupHold = new Promise<void>((resolve) => {
    releaseV3SetupHold = resolve;
  });
  const holdStateForV3Handler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    await v3SetupHold;
    await route.fallback();
  };
  await page.route('**/api/state', holdStateForV3Handler);
  let skipArt3: ReturnType<typeof server.core.addArtifact>;
  try {
    server.core.requestStop(skipTask.id);
    server.core.reworkTask({
      requestId: 'skip-rework-3',
      taskId: skipTask.id,
      expectedVersion: server.core.getTask(skipTask.id).version,
      goal: '生成第三版成果以验证真实跳过排队复核',
    });
    const skipImpl3 = server.core.enqueueTask({
      requestId: 'skip-impl-3',
      taskId: skipTask.id,
      expectedVersion: server.core.getTask(skipTask.id).version,
      workspacePath: skipWs1.path,
    });
    assert.equal(server.core.claimNext()?.id, skipImpl3.id);
    await writeFile(join(skipWs1.path, 'skip-note.txt'), 'artifact v3\n');
    server.core.confirmResult({ runId: skipImpl3.id, status: 'succeeded', evidence: 'skip impl v3 done' });
    const skipSnap3 = await captureArtifact({
      workspacePath: skipWs1.path,
      baseCommit,
      artifactRoot: join(server.dataDir, 'artifacts'),
      artifactId: 'skip-art-3',
      runId: skipImpl3.id,
    });
    skipArt3 = server.core.addArtifact(
      {
        runId: skipImpl3.id,
        baseCommit,
        path: skipSnap3.path,
        hash: skipSnap3.artifactHash,
        files: skipSnap3.manifest,
        diff: await readFile(skipSnap3.diffPath, 'utf8'),
        summary: '跳过测试成果 v3',
      },
      skipSnap3.snapshotPath,
    );
  } finally {
    releaseV3SetupHold();
    await page.unroute('**/api/state', holdStateForV3Handler);
  }

  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: '成果已更新为 v3' }).waitFor();
  assert(await page.getByRole('button', { name: '确认跳过这位复核者', exact: true }).isDisabled());
  await page.getByRole('button', { name: '按最新成果 v3 重新填写', exact: true }).click();
  assert.equal(await page.getByLabel('跳过原因', { exact: true }).inputValue(), '');
  await page.getByText('本次跳过将固定记录针对 成果 v3').waitFor();
  await page.getByText('该复核仍在排队中、尚未发送给工具', { exact: false }).waitFor();

  // 真实 POST /api/tasks/:id/skip-review，确认排队中复核在 SQLite 中被停止并记录跳过原因
  await page.getByLabel('跳过原因', { exact: true }).fill('真实跳过排队中的复核执行');
  await page.getByRole('button', { name: '确认跳过这位复核者', exact: true }).click();
  await page.getByRole('button', { name: '确认跳过这位复核者', exact: true }).waitFor({ state: 'hidden' });
  const skipAfterSnap = server.core.snapshot();
  assert.equal(
    skipAfterSnap.reviews.some(
      (r) =>
        r.taskId === skipTask.id && r.artifactId === skipArt3.id && r.skipped && r.text === '真实跳过排队中的复核执行',
    ),
    true,
    '真实 skip-review 必须写入跳过复核记录。',
  );
  const stoppedQueuedReview = skipAfterSnap.runs.find(
    (r) => r.taskId === skipTask.id && r.flow === 3 && r.role === 'review' && r.profileId === 'harness-reviewer',
  );
  assert.equal(stoppedQueuedReview?.status, 'stopped', '跳过排队中复核后对应 queued 执行必须真实变为 stopped。');

  // Must-fix #8：真实后端构造旧版缺复核结论导致的错误冻结任务，真实验证 continuable=true 与 /continue-artifact
  const legacyTask = server.core.createTask({
    requestId: 'legacy-continue-task',
    projectId: project.id,
    title: '真实继续当前成果任务',
    goal: '核对已存在证据与另一位复核意见后解除错误冻结',
    criteria: '保留已完成复核，允许补齐缺失结论',
    ownerId: 'codex-implementer',
    reviewerIds: [docReviewer.id, 'harness-reviewer'],
  });
  const legacyWs = await createTaskWorkspace(
    project.path,
    baseCommit,
    join(server.dataDir, 'workspaces'),
    legacyTask.id,
  );
  const legacyImpl = server.core.enqueueTask({
    requestId: 'legacy-impl',
    taskId: legacyTask.id,
    expectedVersion: server.core.getTask(legacyTask.id).version,
    workspacePath: legacyWs.path,
  });
  assert.equal(server.core.claimNext()?.id, legacyImpl.id);
  await writeFile(join(legacyWs.path, 'legacy.txt'), 'legacy artifact\n');
  server.core.confirmResult({ runId: legacyImpl.id, status: 'succeeded', evidence: 'legacy impl succeeded' });
  const legacySnap = await captureArtifact({
    workspacePath: legacyWs.path,
    baseCommit,
    artifactRoot: join(server.dataDir, 'artifacts'),
    artifactId: 'legacy-art-1',
    runId: legacyImpl.id,
  });
  const legacyArt = server.core.addArtifact(
    {
      runId: legacyImpl.id,
      baseCommit,
      path: legacySnap.path,
      hash: legacySnap.artifactHash,
      files: legacySnap.manifest,
      diff: await readFile(legacySnap.diffPath, 'utf8'),
      summary: '待继续当前成果 v1',
    },
    legacySnap.snapshotPath,
  );
  const legRev1 = server.core.claimNext((r) => r.taskId === legacyTask.id && r.profileId === docReviewer.id);
  assert(legRev1);
  server.core.confirmResult({ runId: legRev1.id, status: 'succeeded', evidence: 'doc review done' });
  server.core.addReview({ runId: legRev1.id, artifactId: legacyArt.id, verdict: 'pass', text: '文档部分审核通过' });
  const legRev2 = server.core.claimNext((r) => r.taskId === legacyTask.id && r.profileId === 'harness-reviewer');
  assert(legRev2);
  server.core.confirmResult({
    runId: legRev2.id,
    status: 'succeeded',
    evidence: 'finished without structured verdict',
  });
  server.core.blockTask(legacyTask.id, '成果或复核记录保存失败：复核执行没有返回有效意见。');

  await page.getByRole('button', { name: /^任务看板/ }).click();
  await page.locator('.task-card').filter({ hasText: legacyTask.title }).click();
  await page.getByRole('button', { name: '核对并继续当前成果', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'visible' });
  assert(await page.getByRole('button', { name: '确认核对并继续', exact: true }).isDisabled());
  await page.getByLabel('我已核对当前成果信息，确认解除此次错误冻结并继续处理').check();
  await page.getByRole('button', { name: '确认核对并继续', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const continuedTask = server.core.getTask(legacyTask.id);
  assert.equal(continuedTask.frozen, false, '真实 continue-artifact 后任务必须解除冻结。');
  assert.equal(continuedTask.freezeReason, null);
  assert.equal(
    server.core
      .snapshot()
      .reviews.some((r) => r.taskId === legacyTask.id && r.profileId === docReviewer.id && r.verdict === 'pass'),
    true,
    '解除错误冻结后须保留另一位复核者的已有意见。',
  );

  // 回归（e946f75）：continue-artifact 后跳过唯一执行过的复核者，任务因剩余复核缺决定而保持 blocked(frozen=false)，须显示系统级 task.blocked 原因而非实现未交付兜底
  const checkerProfile = server.core.getProfile('antigravity-checker');
  const continuedBlockedTask = server.core.createTask({
    requestId: 'continued-blocked-task',
    projectId: project.id,
    title: '继续后缺少剩余复核决定任务',
    goal: '验证系统级 task.blocked 提示与继续验收/返工可用性',
    criteria: '缺决定时提示具体原因，补齐跳过决定后进入待验收',
    ownerId: 'codex-implementer',
    reviewerIds: ['harness-reviewer', 'antigravity-checker'],
  });
  const cbWs = await createTaskWorkspace(
    project.path,
    baseCommit,
    join(server.dataDir, 'workspaces'),
    continuedBlockedTask.id,
  );
  const cbImpl = server.core.enqueueTask({
    requestId: 'cb-impl',
    taskId: continuedBlockedTask.id,
    expectedVersion: server.core.getTask(continuedBlockedTask.id).version,
    workspacePath: cbWs.path,
  });
  assert.equal(server.core.claimNext()?.id, cbImpl.id);
  await writeFile(join(cbWs.path, 'cb.txt'), 'continued blocked artifact\n');
  server.core.confirmResult({ runId: cbImpl.id, status: 'succeeded', evidence: 'cb impl succeeded' });
  const cbSnap = await captureArtifact({
    workspacePath: cbWs.path,
    baseCommit,
    artifactRoot: join(server.dataDir, 'artifacts'),
    artifactId: 'cb-art-1',
    runId: cbImpl.id,
  });
  const disabledChecker = server.core.saveProfile({
    id: checkerProfile.id,
    expectedVersion: checkerProfile.version,
    name: checkerProfile.name,
    role: checkerProfile.role,
    provider: checkerProfile.provider,
    model: checkerProfile.model,
    instructions: checkerProfile.instructions,
    enabled: false,
  });
  server.core.addArtifact(
    {
      runId: cbImpl.id,
      baseCommit,
      path: cbSnap.path,
      hash: cbSnap.artifactHash,
      files: cbSnap.manifest,
      diff: await readFile(cbSnap.diffPath, 'utf8'),
      summary: '继续后缺少决定测试成果',
    },
    cbSnap.snapshotPath,
  );
  server.core.saveProfile({
    id: disabledChecker.id,
    expectedVersion: disabledChecker.version,
    name: disabledChecker.name,
    role: disabledChecker.role,
    provider: disabledChecker.provider,
    model: disabledChecker.model,
    instructions: disabledChecker.instructions,
    enabled: true,
  });
  const cbRev1 = server.core.claimNext(
    (r) => r.taskId === continuedBlockedTask.id && r.profileId === 'harness-reviewer',
  );
  assert(cbRev1);
  server.core.confirmResult({ runId: cbRev1.id, status: 'succeeded', evidence: 'finished without verdict' });
  server.core.blockTask(continuedBlockedTask.id, '成果或复核记录保存失败：复核执行没有返回有效意见。');

  await page.getByRole('button', { name: /^任务看板/ }).click();
  await page.locator('.task-card').filter({ hasText: continuedBlockedTask.title }).click();
  await page.getByRole('button', { name: '核对并继续当前成果', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'visible' });
  await page.getByLabel('我已核对当前成果信息，确认解除此次错误冻结并继续处理').check();
  await page.getByRole('button', { name: '确认核对并继续', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });

  await page.getByRole('tab', { name: /成果与复核/ }).click();
  const harnessDecisionCard = page.locator('.decision-card').filter({ hasText: '代码复核者' });
  await harnessDecisionCard.getByRole('button', { name: '记录跳过决定', exact: true }).click();
  await harnessDecisionCard.getByLabel('跳过原因', { exact: true }).fill('已核对原复核的退出证据');
  await harnessDecisionCard.getByRole('button', { name: '确认跳过这位复核者', exact: true }).click();
  await harnessDecisionCard.waitFor({ state: 'hidden' });

  await page.locator('.task-brief').getByText('被阻塞', { exact: true }).waitFor();
  await page
    .locator('.task-brief')
    .getByText(/原有复核执行均已结束.*1 位指定复核者缺少决定/)
    .waitFor();
  assert.equal(
    await page.getByText('本轮实现执行未能成功交付成果', { exact: false }).count(),
    0,
    '存在系统 task.blocked 说明时不得误显示实现未交付兜底文案。',
  );
  assert.equal(await page.getByRole('button', { name: '确认返工', exact: true }).count(), 1);
  assert.equal(await page.locator('.decision-card').filter({ hasText: checkerProfile.name }).count(), 1);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page
    .locator('.task-brief')
    .getByText(/原有复核执行均已结束.*1 位指定复核者缺少决定/)
    .waitFor();
  assert.equal(await page.getByText('本轮实现执行未能成功交付成果', { exact: false }).count(), 0);

  await page.locator('.task-brief').getByRole('button', { name: '前往成果与复核', exact: true }).click();
  const checkerDecisionCard = page.locator('.decision-card').filter({ hasText: checkerProfile.name });
  await checkerDecisionCard.getByRole('button', { name: '记录跳过决定', exact: true }).click();
  await checkerDecisionCard.getByLabel('跳过原因', { exact: true }).fill('人工决定跳过剩余复核');
  await checkerDecisionCard.getByRole('button', { name: '确认跳过这位复核者', exact: true }).click();
  await checkerDecisionCard.waitFor({ state: 'hidden' });
  await page.locator('.task-brief').getByText('待验收', { exact: true }).waitFor();
  assert.equal(server.core.getTask(continuedBlockedTask.id).status, 'awaiting_acceptance');

  // Must-fix #4 & 契约第 7 条：真实 stop-all 计数与 affectedRuns 响应，且不受停止范围外新增 queued run 干扰
  const stopTask1 = server.core.createTask({
    requestId: 'stop-all-t1',
    projectId: project.id,
    title: '全局停止测试任务一',
    goal: '验证真实 stopAll 范围计数',
    criteria: '准确统计停止范围内的执行',
    ownerId: 'codex-implementer',
  });
  const stopTask2 = server.core.createTask({
    requestId: 'stop-all-t2',
    projectId: project.id,
    title: '全局停止测试任务二',
    goal: '验证真实 stopAll 范围计数',
    criteria: '准确统计停止范围内的执行',
    ownerId: 'codex-implementer',
  });
  const stopWs1 = await createTaskWorkspace(project.path, baseCommit, join(server.dataDir, 'workspaces'), stopTask1.id);
  const stopWs2 = await createTaskWorkspace(project.path, baseCommit, join(server.dataDir, 'workspaces'), stopTask2.id);
  server.core.enqueueTask({
    requestId: 'stop-all-r1',
    taskId: stopTask1.id,
    expectedVersion: stopTask1.version,
    workspacePath: stopWs1.path,
  });
  server.core.enqueueTask({
    requestId: 'stop-all-r2',
    taskId: stopTask2.id,
    expectedVersion: stopTask2.version,
    workspacePath: stopWs2.path,
  });

  await page.getByRole('button', { name: '暂停派单', exact: true }).click();
  await page.getByText('当前有 2 个任务共 2 条未结束执行可请求停止', { exact: false }).waitFor();
  const stopAllBtn = page.getByRole('button', { name: '请求停止全部（2 个任务 / 2 条执行）', exact: true });
  assert(await stopAllBtn.isEnabled());
  let stopAllDialogText = '';
  page.once('dialog', async (dialog) => {
    stopAllDialogText = dialog.message();
    await dialog.accept();
  });
  await stopAllBtn.click();
  await page
    .locator('.toast')
    .filter({ hasText: '已处理范围内的 2 条执行：已停止 2 条，还有 0 条等待结束确认' })
    .waitFor();
  assert.match(stopAllDialogText, /2 个任务共 2 条未结束执行/);
  await page.getByText('本轮停止范围内的执行已全部处理', { exact: false }).waitFor();
  assert(await page.getByRole('button', { name: '请求停止全部（0 项）', exact: true }).isDisabled());

  // 暂停期间若有不在原 stopScope 内的排队执行（runs 非空但服务端 stopAll.retryableRuns=0），前端绝不从 runs 推算
  const stopTask3 = server.core.createTask({
    requestId: 'stop-all-t3',
    projectId: project.id,
    title: '范围外新增排队任务三',
    goal: '验证 stopScope 外执行不影响全局停止计数',
    criteria: '按钮仍遵循服务端 stopAll',
    ownerId: 'codex-implementer',
  });
  const stopWs3 = await createTaskWorkspace(project.path, baseCommit, join(server.dataDir, 'workspaces'), stopTask3.id);
  server.core.enqueueTask({
    requestId: 'stop-all-r3',
    taskId: stopTask3.id,
    expectedVersion: stopTask3.version,
    workspacePath: stopWs3.path,
  });
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '已获取最新记录' }).waitFor();
  assert(
    await page.getByRole('button', { name: '请求停止全部（0 项）', exact: true }).isDisabled(),
    '停止范围外新增执行时，全局停止按钮必须继续服从服务端 stopAll 计数。',
  );
  await page.getByRole('button', { name: '恢复派单', exact: true }).click();
  await page.getByRole('button', { name: '暂停派单', exact: true }).waitFor();

  // Must-fix #3（9eafe98 复审）：混合场景（1 条排队 + 1 条运行中）stop-all 明确报告“已停止 1 条，还有 1 条等待结束确认”
  const stopTask4 = server.core.createTask({
    requestId: 'stop-all-t4',
    projectId: project.id,
    title: '混合停止运行中任务四',
    goal: '验证混合 stop-all 区分已停止与待确认数量',
    criteria: '提示明确给出已停止 1 条与等待确认 1 条',
    ownerId: 'codex-implementer',
  });
  const stopWs4 = await createTaskWorkspace(project.path, baseCommit, join(server.dataDir, 'workspaces'), stopTask4.id);
  server.core.enqueueTask({
    requestId: 'stop-all-r4',
    taskId: stopTask4.id,
    expectedVersion: stopTask4.version,
    workspacePath: stopWs4.path,
  });
  const stopRun4 = server.core.claimNext((r) => r.taskId === stopTask4.id);
  assert(stopRun4);
  server.core.recordEvent({
    id: 'stop4-running',
    runId: stopRun4.id,
    source: 'tool',
    type: 'run.started',
    status: 'running',
    text: 'Running execution for mixed stop-all check',
  });
  await page.getByRole('button', { name: '暂停派单', exact: true }).click();
  await page.getByRole('button', { name: '请求停止全部（2 个任务 / 2 条执行）', exact: true }).waitFor();
  page.once('dialog', async (dialog) => {
    await dialog.accept();
  });
  await page.getByRole('button', { name: '请求停止全部（2 个任务 / 2 条执行）', exact: true }).click();
  await page
    .locator('.toast')
    .filter({ hasText: '已处理范围内的 2 条执行：已停止 1 条，还有 1 条等待结束确认' })
    .waitFor();
  await page.getByText('停止范围仍包含 1 个任务共 1 条未结束执行可再次请求停止', { exact: false }).waitFor();
  server.core.confirmResult({
    runId: stopRun4.id,
    status: 'stopped',
    evidence: 'tool confirmed stop after mixed check',
  });
  await page.getByRole('button', { name: '恢复派单', exact: true }).click();
  await page.getByRole('button', { name: '暂停派单', exact: true }).waitFor();

  // 收件箱深链定位、过期提醒、畸形 hash 兜底与验收冲突弹窗保留意见
  await page.getByRole('button', { name: /^任务看板/ }).click();
  const inboxStateHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const response = await route.fetch();
    const body = await response.json();
    body.questions.push(
      {
        id: 'q-first',
        runId: downloadRun.id,
        taskId: downloadTask.id,
        projectId: project.id,
        nativeId: 'native-q1',
        prompt: '第一个待回答问题',
        status: 'pending',
        answer: null,
        createdAt: downloadTask.createdAt,
      },
      {
        id: 'q-second',
        runId: downloadRun.id,
        taskId: downloadTask.id,
        projectId: project.id,
        nativeId: 'native-q2',
        prompt: '第二个待回答问题',
        status: 'pending',
        answer: null,
        createdAt: downloadTask.createdAt,
      },
    );
    await route.fulfill({ response, json: body });
  };
  await page.route('**/api/state', inboxStateHandler);
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.locator('.inbox-item').filter({ hasText: '第二个待回答问题' }).click();
  await page.waitForFunction(() => window.location.hash.includes('type=question&id=q-second'));
  await page.waitForFunction(
    () => document.activeElement === document.querySelector('[data-focus-id="question:q-second"] textarea'),
  );
  await page.evaluate((id) => {
    window.location.hash = `tasks/${encodeURIComponent(id)}?type=question&id=missing-q`;
  }, downloadTask.id);
  await page.getByRole('status').filter({ hasText: '该提问请求已不存在' }).waitFor();

  await page.getByRole('button', { name: /^任务看板/ }).click();
  await page.locator('.inbox-item').filter({ hasText: '成果待验收' }).filter({ hasText: downloadTask.title }).click();
  await page.waitForFunction(
    (expectedId) => window.location.hash.includes(`type=acceptance&id=${encodeURIComponent(expectedId)}`),
    downloadArtifact.id,
  );
  await page.waitForFunction(
    (expectedId) => document.activeElement === document.querySelector(`[data-focus-id="acceptance:${expectedId}"]`),
    downloadArtifact.id,
  );
  assert.equal(await page.getByRole('tab', { name: /成果与复核/ }).getAttribute('aria-selected'), 'true');
  await page.evaluate(() => {
    window.location.hash = 'tasks/%E0%A4%A';
  });
  await page.getByRole('heading', { name: '未找到该任务' }).waitFor();
  await page.getByRole('button', { name: '返回任务看板' }).first().click();
  await page.unroute('**/api/state', inboxStateHandler);

  // 验收冲突（STALE_ARTIFACT）保留意见、提供查看最新成果并重置勾选状态
  await page.locator('.task-card').filter({ hasText: downloadTask.title }).click();
  let acceptConflictTriggered = false;
  let failAcceptRefreshOnce = false;
  const acceptStateHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    if (failAcceptRefreshOnce) {
      failAcceptRefreshOnce = false;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: '状态服务暂时不可用', code: 'UNAVAILABLE' }),
      });
      return;
    }
    const response = await route.fetch();
    const body = await response.json();
    const targetTask = body.tasks.find((item: { id: string }) => item.id === downloadTask.id);
    const v1Artifact = body.artifacts.find((item: { taskId: string }) => item.taskId === downloadTask.id);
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
  failAcceptRefreshOnce = true;
  await page.getByRole('button', { name: '查看最新成果', exact: true }).click();
  await page.getByRole('dialog').getByRole('alert').filter({ hasText: '刷新最新成果失败' }).waitFor();
  await page.getByRole('button', { name: '查看最新成果', exact: true }).click();
  await page.getByRole('dialog').getByText('第二版最新成果', { exact: true }).waitFor();
  assert.equal(await page.getByRole('dialog').getByRole('alert').filter({ hasText: '刷新最新成果失败' }).count(), 0);
  assert.equal(await page.getByLabel('我已检查对应成果、证据和复核意见，确认接受这一版').isChecked(), false);
  assert.equal(await page.getByLabel('验收意见（可选）', { exact: true }).inputValue(), '验收第一版意见');
  await page.getByRole('button', { name: '关闭弹窗', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.unroute('**/api/state', acceptStateHandler);
  await page.unroute(/\/api\/tasks\/[^/]+\/accept$/, acceptPostHandler);
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '已获取最新记录' }).waitFor();

  // Must-fix #1（9ed8423 复审）：同项目、同名任务、同 v1 成果的两笔未决验收，看板横幅与按钮名称仍可精确分辨并可核对短编号
  const acceptTaskA = server.core.createTask({
    requestId: 'multi-accept-a',
    projectId: project.id,
    title: '同名未决验收任务',
    goal: '验证同项目同名同版次横幅可区分（甲）',
    criteria: '准确分辨第一笔同名任务',
    ownerId: 'codex-implementer',
  });
  const acceptTaskB = server.core.createTask({
    requestId: 'multi-accept-b',
    projectId: project.id,
    title: '同名未决验收任务',
    goal: '验证同项目同名同版次横幅可区分（乙）',
    criteria: '准确分辨第二笔同名任务',
    ownerId: 'codex-implementer',
  });
  assert.notEqual(acceptTaskA.id.slice(0, 8), acceptTaskB.id.slice(0, 8));
  for (const [tag, t] of [
    ['a', acceptTaskA],
    ['b', acceptTaskB],
  ] as const) {
    const ws = await createTaskWorkspace(project.path, baseCommit, join(server.dataDir, 'workspaces'), t.id);
    const impl = server.core.enqueueTask({
      requestId: `multi-${tag}-impl`,
      taskId: t.id,
      expectedVersion: t.version,
      workspacePath: ws.path,
    });
    assert.equal(server.core.claimNext()?.id, impl.id);
    await writeFile(join(ws.path, `out-${tag}.txt`), `artifact ${tag}\n`);
    server.core.confirmResult({ runId: impl.id, status: 'succeeded', evidence: `impl ${tag} done` });
    const snap = await captureArtifact({
      workspacePath: ws.path,
      baseCommit,
      artifactRoot: join(server.dataDir, 'artifacts'),
      artifactId: `multi-art-${tag}`,
      runId: impl.id,
    });
    server.core.addArtifact(
      {
        runId: impl.id,
        baseCommit,
        path: snap.path,
        hash: snap.artifactHash,
        files: snap.manifest,
        diff: await readFile(snap.diffPath, 'utf8'),
        summary: `同名任务成果 ${tag}`,
      },
      snap.snapshotPath,
    );
  }
  let dropTwoAccepts = 2;
  const twoAcceptHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    if (route.request().method() === 'POST' && dropTwoAccepts > 0) {
      dropTwoAccepts--;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: '连接中断', code: 'UNAVAILABLE' }),
      });
      return;
    }
    await route.fallback();
  };
  await page.route(/\/api\/tasks\/[^/]+\/accept$/, twoAcceptHandler);
  for (const t of [acceptTaskA, acceptTaskB]) {
    await page.evaluate((tid) => {
      window.location.hash = `tasks/${encodeURIComponent(tid)}`;
    }, t.id);
    await page
      .locator('.detail-aside')
      .getByText(`#${t.id.slice(0, 8)}`, { exact: true })
      .waitFor();
    await page.getByRole('button', { name: '验收当前成果', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'visible' });
    await page
      .getByRole('dialog')
      .getByText(`#${t.id.slice(0, 8)}`, { exact: false })
      .waitFor();
    await page.getByLabel('我已检查对应成果、证据和复核意见，确认接受这一版').check();
    await page.getByRole('button', { name: '确认通过验收', exact: true }).click();
    await page.getByRole('dialog').getByRole('alert').filter({ hasText: '无法确认操作是否已保存' }).waitFor();
    await page.getByRole('button', { name: '关闭弹窗', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
  }
  await page.getByRole('button', { name: /^任务看板/ }).click();
  const acceptSummaryA = `浏览器验证项目 / 任务「同名未决验收任务」#${acceptTaskA.id.slice(0, 8)} 成果 v1`;
  const acceptSummaryB = `浏览器验证项目 / 任务「同名未决验收任务」#${acceptTaskB.id.slice(0, 8)} 成果 v1`;
  const retryAcceptABtn = page.getByRole('button', {
    name: `重试上次提交：提交成果验收（${acceptSummaryA}）`,
    exact: true,
  });
  const retryAcceptBBtn = page.getByRole('button', {
    name: `重试上次提交：提交成果验收（${acceptSummaryB}）`,
    exact: true,
  });
  const discardAcceptABtn = page.getByRole('button', {
    name: `放弃本次重试：提交成果验收（${acceptSummaryA}）`,
    exact: true,
  });
  const discardAcceptBBtn = page.getByRole('button', {
    name: `放弃本次重试：提交成果验收（${acceptSummaryB}）`,
    exact: true,
  });
  await page.getByText(acceptSummaryA, { exact: false }).waitFor();
  await page.getByText(acceptSummaryB, { exact: false }).waitFor();
  await retryAcceptABtn.waitFor();
  await retryAcceptBBtn.waitFor();
  assert.equal(await discardAcceptABtn.count(), 1);
  assert.equal(await discardAcceptBBtn.count(), 1);
  assert.equal(
    server.core.snapshot().acceptances.filter((a) => a.taskId === acceptTaskA.id || a.taskId === acceptTaskB.id).length,
    0,
  );
  const acceptBRespPromise = page.waitForResponse(
    (res) =>
      res.request().method() === 'POST' &&
      res.url().includes(`/api/tasks/${encodeURIComponent(acceptTaskB.id)}/accept`) &&
      res.status() === 200,
  );
  await retryAcceptBBtn.click();
  await acceptBRespPromise;
  await retryAcceptBBtn.waitFor({ state: 'hidden' });
  await page.locator('.toast').filter({ hasText: '已验收指定成果版本' }).waitFor();
  const acceptAfterB = server.core.snapshot().acceptances;
  assert.equal(acceptAfterB.filter((a) => a.taskId === acceptTaskB.id).length, 1, '应真实通过第二笔同名任务的验收。');
  assert.equal(acceptAfterB.filter((a) => a.taskId === acceptTaskA.id).length, 0, '第一笔同名任务绝不能被误验收。');
  await discardAcceptABtn.click();
  await retryAcceptABtn.waitFor({ state: 'hidden' });
  assert.equal(server.core.snapshot().acceptances.filter((a) => a.taskId === acceptTaskA.id).length, 0);
  await page.unroute(/\/api\/tasks\/[^/]+\/accept$/, twoAcceptHandler);

  // 跨项目角色经验规则保留 projectId: null 并在变更角色时重置确认框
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
  assert.equal(await page.getByLabel('限制到项目', { exact: true }).inputValue(), '');
  const roleConfirmBox = page.getByLabel('我已检查内容与作用范围，确认将其保存为正式规则');
  await roleConfirmBox.check();
  await page.getByLabel('所属角色', { exact: true }).selectOption('harness-reviewer');
  assert.equal(await roleConfirmBox.isChecked(), false);
  await roleConfirmBox.check();
  await page.getByRole('button', { name: '确认保存新版本', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const latestRoleRule = server.core
    .snapshot()
    .rules.filter((rule) => rule.content === '跨项目角色经验规则')
    .at(-1);
  assert.equal(latestRoleRule?.projectId, null);
  assert.equal(latestRoleRule?.profileId, 'harness-reviewer');

  // 列表视图超长无空格负责人名截断防重叠 + 无障碍名称/弹窗焦点测试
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
  assert(desktopOwnerBox.x + desktopOwnerBox.width <= desktopReviewersBox.x + 1);
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileOwnerBox = await firstRow.locator('.task-row-owner').boundingBox();
  const mobileTimeBox = await firstRow.locator('.task-row-time').boundingBox();
  assert(mobileOwnerBox && mobileTimeBox);
  assert(mobileOwnerBox.x + mobileOwnerBox.width <= mobileTimeBox.x + 1);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: '看板', exact: true }).click();
  await page.unroute('**/api/state', listOverlapStateHandler);
  await page.getByRole('button', { name: '刷新记录', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '已获取最新记录' }).waitFor();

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

  // 来自后端修复分支：v0.2.0 旧库缺意见冻结 → 继续成果 → 跳过第一位 → 阻塞并保留返工入口
  const legacy = await legacyVerdictFreeze(
    { core: server.core, dataDir: server.dataDir, projectPath },
    { queuedCount: 1 },
  );
  await server.core.continueArtifact(
    {
      taskId: legacy.task.id,
      artifactId: legacy.artifact.id,
      expectedVersion: legacy.task.version,
      requestId: 'browser-continue',
    },
    (artifact) => verifyArtifact(artifact.path, artifact.hash),
  );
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
  assert.equal(await rework.count(), 1, '仍有复核者未决定时必须保留返工入口。');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: /活动与讨论/ }).click();
  await page.locator('.task-brief').getByText('被阻塞', { exact: true }).waitFor();
  // 同一句阻塞原因同时出现在任务摘要与活动记录：这里只检查活动记录，摘要由前端用例检查
  await page
    .locator('.timeline')
    .getByText(/1 位.*复核.*跳过.*返工/)
    .waitFor();
  await rework.click();
  const reworkForm = page.getByRole('dialog');
  await reworkForm.getByRole('button', { name: '确认新一轮要求' }).click();
  await reworkForm.waitFor({ state: 'hidden' });
  assert.equal(server.core.getTask(legacy.task.id).flow, legacy.task.flow + 1);
  assert.equal(server.core.getTask(legacy.task.id).status, 'pending');

  assert.deepEqual(errors, [], '浏览器运行过程不得产生未捕获异常。');
  console.log(
    'Browser smoke passed against real v0.2.1 contract and SQLite persistence, including continued legacy review decisions and rework.',
  );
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
