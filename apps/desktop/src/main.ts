import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, shell, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron';
import { existsSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildServer } from '../../server/src/index.js';

type EmbeddedServer = Awaited<ReturnType<typeof buildServer>>;

const DEFAULT_PORT = 3210;
const APP_TITLE = 'Agent Cowork Platform';

let mainWindow: BrowserWindow | null = null;
let activeServer: EmbeddedServer | null = null;
let serverOrigin: string | null = null;
let shutdownPromise: Promise<void> | null = null;
let shutdownComplete = false;
let isQuitting = false;

// 统一开发与打包环境下的 appName，确保 userData 路径一致
app.setName(APP_TITLE);

const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
}

function getLoadingPageUrl(statusText: string): string {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${APP_TITLE}</title>
  <style>
    html, body {
      margin: 0;
      width: 100%;
      height: 100%;
      background: #0f172a;
      color: #e2e8f0;
      font-family: "Segoe UI", "Microsoft YaHei UI", sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .box {
      text-align: center;
      padding: 24px 32px;
      border-radius: 12px;
      background: rgba(30, 41, 59, 0.85);
      border: 1px solid rgba(148, 163, 184, 0.2);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
    }
    .title {
      font-size: 18px;
      font-weight: 600;
      margin-bottom: 10px;
      letter-spacing: 0.3px;
    }
    .status {
      font-size: 13px;
      color: #94a3b8;
    }
  </style>
</head>
<body>
  <div class="box">
    <div class="title">${APP_TITLE}</div>
    <div class="status">${statusText}</div>
  </div>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function tryListenPort(port: number): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.unref();
    probe.once('error', rejectPort);
    probe.listen(port, '127.0.0.1', () => {
      const address = probe.address() as AddressInfo | null;
      const boundPort = address?.port ?? port;
      probe.close(closeErr => {
        if (closeErr) {
          rejectPort(closeErr);
          return;
        }
        resolvePort(boundPort);
      });
    });
  });
}

async function resolveLoopbackPort(preferredPort: number): Promise<number> {
  const validPreferred = Number.isInteger(preferredPort) && preferredPort >= 1 && preferredPort <= 65535
    ? preferredPort
    : DEFAULT_PORT;

  try {
    return await tryListenPort(validPreferred);
  } catch {
    return await tryListenPort(0);
  }
}

function resolveWebDir(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'web-dist')
    : resolve(dirname(fileURLToPath(import.meta.url)), '../../web/dist');
}

function resolveDataDir(): string {
  const configured = process.env.AGENT_COWORK_DATA_DIR?.trim();
  return resolve(configured || join(app.getPath('userData'), 'workbench-data'));
}

function createApplicationMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    {
      label: '应用',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { label: '强制重新加载', role: 'forceReload' },
        { type: 'separator' },
        { label: '退出', role: 'quit' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '实际大小', role: 'resetZoom' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { type: 'separator' },
        { label: '开发者工具', role: 'toggleDevTools' },
        { type: 'separator' },
        { label: '全屏', role: 'togglefullscreen' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createMainWindow(): BrowserWindow {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const preloadPath = join(currentDir, 'preload.cjs');
  const iconCandidates = [
    join(currentDir, '..', 'assets', 'icon.png'),
    join(process.resourcesPath, 'icon.png'),
  ];
  const windowIcon = iconCandidates.find(candidate => existsSync(candidate));

  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: APP_TITLE,
    // Match the web UI's page background (light or dark, following the OS) so the window never flashes another colour.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#121816' : '#f6f7f4',
    show: false,
    icon: windowIcon,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) {
      win.show();
    }
  });

  // 仅允许 http/https 外部链接在系统浏览器中打开，阻止渲染进程弹出未受控新窗口
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        void shell.openExternal(url);
      }
    } catch {
      // 忽略无效 URL
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (isWorkbenchUrl(url)) return;
    event.preventDefault();
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        void shell.openExternal(url);
      }
    } catch {
      // 忽略无效 URL
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  return win;
}

async function startEmbeddedServer(): Promise<{ server: EmbeddedServer; port: number }> {
  const preferredPort = Number(process.env.AGENT_COWORK_PORT || String(DEFAULT_PORT));
  const dataDir = resolveDataDir();
  const webDir = resolveWebDir();

  let port = await resolveLoopbackPort(preferredPort);
  let candidateServer = await buildServer({ dataDir, port, webDir });

  try {
    await candidateServer.app.listen({ host: '127.0.0.1', port });
    return { server: candidateServer, port };
  } catch (error) {
    const code = (error as { code?: string }).code;
    await candidateServer.app.close().catch(() => undefined);
    if (code !== 'EADDRINUSE') {
      throw error;
    }
    // 端口探测与绑定之间如发生竞争占用，回退到系统分配的空闲回环端口
    port = await tryListenPort(0);
    candidateServer = await buildServer({ dataDir, port, webDir });
    try {
      await candidateServer.app.listen({ host: '127.0.0.1', port });
      return { server: candidateServer, port };
    } catch (retryError) {
      await candidateServer.app.close().catch(() => undefined);
      throw retryError;
    }
  }
}

async function closeEmbeddedServer(): Promise<void> {
  if (!activeServer) return;
  const serverToClose = activeServer;
  activeServer = null;
  await serverToClose.app.close();
}

function registerIpcHandlers(): void {
  ipcMain.handle('session:pair', event => {
    requireWorkbenchWindow(event);
    if (!activeServer) throw new Error('工作台服务尚未就绪。');
    return activeServer.issuePairingCode();
  });
  ipcMain.handle('dialog:selectDirectory', async event => {
    const targetWindow = requireWorkbenchWindow(event);
    const options: Electron.OpenDialogOptions = {
      title: '选择 Git 项目目录',
      properties: ['openDirectory'],
    };
    const result = await dialog.showOpenDialog(targetWindow, options);
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0] ?? null;
  });
}

function isWorkbenchUrl(url: string): boolean {
  if (!serverOrigin || !URL.canParse(url)) return false;
  const parsed = new URL(url);
  return parsed.protocol === 'http:' && parsed.origin === serverOrigin;
}

function requireWorkbenchWindow(event: IpcMainInvokeEvent): BrowserWindow {
  const frame = event.senderFrame;
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents
      || !frame || frame !== mainWindow.webContents.mainFrame || !isWorkbenchUrl(frame.url)) {
    throw new Error('该操作需要工作台主窗口。');
  }
  return mainWindow;
}

if (singleInstanceLock) {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.focus();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', event => {
    isQuitting = true;
    if (shutdownComplete || !activeServer) return;
    event.preventDefault();
    if (!shutdownPromise) {
      shutdownPromise = closeEmbeddedServer()
        .catch(error => {
          console.error('关闭本地工作台服务失败:', error);
        })
        .finally(() => {
          shutdownComplete = true;
          app.quit();
        });
    }
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      app.quit();
    });
  }

  app.whenReady().then(async () => {
    createApplicationMenu();
    registerIpcHandlers();

    mainWindow = createMainWindow();
    await mainWindow.loadURL(getLoadingPageUrl('正在启动本地工作台服务并初始化数据库…')).catch(() => undefined);

    try {
      const { server, port } = await startEmbeddedServer();
      if (isQuitting) {
        await server.app.close().catch(() => undefined);
        return;
      }
      activeServer = server;
      serverOrigin = `http://127.0.0.1:${port}`;

      if (!mainWindow || mainWindow.isDestroyed()) {
        await closeEmbeddedServer().catch(() => undefined);
        return;
      }

      await mainWindow.loadURL(serverOrigin);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      dialog.showErrorBox(
        'Agent Cowork Platform 启动失败',
        `无法启动本地工作台服务或加载界面。\n\n详细信息：${detail}`,
      );
      await closeEmbeddedServer().catch(() => undefined);
      app.exit(1);
    }
  });
}
