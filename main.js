const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, nativeImage } = require('electron');
const configStore = require('./main/config');
const services = require('./main/services');

let mainWindow = null;
let splashWindow = null;
let tray = null;
// 启动窗口关闭到主窗口创建之间不算"所有窗口关闭"，避免误触发退出。
let booting = true;
// 启动阶段的自动启动结果：由主进程 boot 流程产生，交给渲染进程消费一次后不再使用。
let bootResult = null;

// 单实例：只允许一个实例运行。第二个实例不重复准备 runtime / 启动服务，
// 只通知已有实例把主界面显示到前台，然后自己直接退出。
let secondaryLaunch = false;
if (!app.requestSingleInstanceLock()) {
  secondaryLaunch = true;
  app.quit();
}
// 第二次启动时，已有实例可能还在启动窗口阶段，此时先记下请求，
// 等主窗口创建后再恢复显示，避免提前创建窗口打断启动流程。
let pendingRestore = false;

function setupFile() {
  return path.join(app.getPath('userData'), 'setup.json');
}

function readSetup() {
  const file = setupFile();
  if (!fs.existsSync(file)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data.rootDir && fs.existsSync(data.rootDir) ? data : null;
  } catch {
    return null;
  }
}

function writeSetup(rootDir) {
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(setupFile(), JSON.stringify({ rootDir }, null, 2), 'utf8');
}

function clearSetup() {
  if (fs.existsSync(setupFile())) fs.unlinkSync(setupFile());
}

function requireRoot() {
  const setup = readSetup();
  if (!setup) throw new Error('尚未配置数据目录');
  return setup.rootDir;
}

// 首次使用某个工作目录时，把随 exe 分发的内置环境解压到该目录；
// 进度事件发给渲染进程（启动阶段可能没有监听者，忽略即可）。
async function prepareRuntime(rootDir, report) {
  return configStore.ensureLocalRuntime(rootDir, (progress) => {
    if (typeof report === 'function') {
      report(progress);
    } else if (report && !report.sender.isDestroyed()) {
      // 兼容首启向导 / 切换目录：进度发给主窗口渲染进程。
      report.sender.send('app:runtimeProgress', progress);
    }
  });
}

// runtime 目录变化后重写由程序生成、含 runtime 绝对路径的文件。
function refreshGeneratedFiles(rootDir) {
  configStore.writeNginxConf(rootDir);
  configStore.refreshPhpIniPaths(rootDir);
  services.regenerateVhosts(rootDir);
}

/* ------------------------------ Electron 启动窗口 ------------------------------ */

// 无边框、置顶、不可操作的启动窗口：主进程在准备 runtime / 启动服务期间显示，
// 全部就绪后关闭并由主窗口接管。进度通过 splash:progress 实时推送。
let splashOpenedAt = 0;
let splashLastPayload = null;

function createSplashWindow() {
  splashOpenedAt = Date.now();
  splashLastPayload = null;
  splashWindow = new BrowserWindow({
    width: 520,
    height: 400,
    frame: false,
    resizable: false,
    movable: false,
    center: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    backgroundColor: '#100e18',
    webPreferences: {
      preload: path.join(__dirname, 'renderer', 'splash-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  });
  splashWindow.loadFile(path.join(__dirname, 'renderer', 'splash.html'));
  splashWindow.once('ready-to-show', () => {
    if (splashWindow && !splashWindow.isDestroyed()) splashWindow.show();
    // 页面就绪时补发最近一次进度，避免启动过程中的首帧消息在加载完成前丢失。
    if (splashLastPayload) sendSplash(splashLastPayload);
  });
  splashWindow.on('closed', () => {
    splashWindow = null;
  });
}

function sendSplash(payload) {
  splashLastPayload = payload;
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.webContents.send('splash:progress', payload);
  }
}

function closeSplashWindow() {
  if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
}

// 启动画面至少停留 ~700ms，避免进度瞬间完成时出现闪烁。
async function waitSplashMinimum() {
  const elapsed = Date.now() - splashOpenedAt;
  if (elapsed < 700) await new Promise((resolve) => setTimeout(resolve, 700 - elapsed));
}

// 把服务的启动状态映射为一段平滑推进的百分比（55% ~ 98%）。
function serviceBootPercent(states) {
  const weights = { already: 1, started: 1, failed: 1, starting: 0.5, pending: 0 };
  const names = ['php', 'nginx', 'mysql', 'redis'];
  const total = names.reduce((sum, name) => sum + (weights[states[name]] || 0), 0);
  return 55 + Math.round((total / names.length) * 43);
}

// 启动阶段依次完成：runtime 准备 -> 默认站点 -> 服务自启，进度实时推给启动窗口。
// 返回自动启动结果，供渲染进程进入应用时直接渲染最终状态（避免重复显示遮罩）。
async function runBootSequence(rootDir) {
  sendSplash({ phase: 'init', percent: 4, message: '正在检查运行环境…' });
  const result = await prepareRuntime(rootDir, (progress) => {
    if (progress.phase === 'copy' || progress.phase === 'replace') {
      sendSplash({
        phase: 'runtime',
        percent: 6 + Math.round(progress.percent * 0.48),
        message: progress.message,
        detail: progress.copiedBytes
          ? `${Math.round(progress.copiedBytes / 1048576)} / ${Math.round(progress.totalBytes / 1048576)} MB`
          : ''
      });
    }
  });
  if (result.copied) refreshGeneratedFiles(rootDir);
  services.ensureDefaultSite(rootDir);

  sendSplash({ phase: 'services', percent: 55, message: '正在启动服务…', services: {} });
  const timer = setInterval(() => {
    const status = services.getAutoStartStatus();
    sendSplash({
      phase: 'services',
      percent: serviceBootPercent(status.services),
      message: '正在启动服务…',
      services: status.services
    });
  }, 160);
  try {
    return await services.autoStartAll(rootDir);
  } finally {
    clearInterval(timer);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    frame: false,
    backgroundColor: '#111111',
    title: 'PHP集成开发环境',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  if (process.argv.includes('--dev')) mainWindow.webContents.openDevTools({ mode: 'detach' });

  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window:maximized', true);
  });

  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window:maximized', false);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// 托盘图标：开发模式取项目 build/icon.ico，打包模式取随 EXE 分发的 resources/icon.ico。
function trayIcon() {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'icon.ico'), path.join(__dirname, 'build', 'icon.ico')]
    : [path.join(__dirname, 'build', 'icon.ico')];
  for (const file of candidates) {
    if (fs.existsSync(file)) return nativeImage.createFromPath(file);
  }
  return nativeImage.createEmpty();
}

function restoreWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  mainWindow.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

function ensureTray() {
  if (tray) return tray;
  tray = new Tray(trayIcon());
  tray.setToolTip('PHP 集成开发环境');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示主界面', click: restoreWindow },
    { type: 'separator' },
    { label: '退出', click: () => closeApplication() }
  ]));
  // Windows 下单击托盘图标即恢复窗口；双击事件同样处理，兼容不同系统习惯。
  tray.on('click', restoreWindow);
  tray.on('double-click', restoreWindow);
  return tray;
}

// 隐藏到托盘：只隐藏窗口，服务继续在后台运行，不触发停服流程。
function hideToTray() {
  ensureTray();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
}

function destroyTray() {
  if (tray) {
    tray.destroy();
    tray = null;
  }
}

// 第二个实例启动后，Electron 会在已有实例触发 second-instance；
// 无论主窗口已存在、隐藏到托盘，还是仍在启动阶段，都保证最终显示主界面。
app.on('second-instance', () => {
  if (secondaryLaunch) return;
  if (mainWindow && !mainWindow.isDestroyed()) restoreWindow();
  else pendingRestore = true;
});

app.whenReady().then(async () => {
  // 第二个实例只发通知，不参与初始化与服务启动。
  if (secondaryLaunch) return;
  const setup = readSetup();

  // 已有配置：先显示 Electron 启动窗口，在窗口内完成 runtime 准备与服务启动；
  // 首次使用（无配置）无需解压，直接显示主窗口走初始化向导。
  if (setup) {
    createSplashWindow();
    try {
      bootResult = await runBootSequence(setup.rootDir);
    } catch (error) {
      console.warn('[boot]', error.message);
      bootResult = { skipped: true, results: [], error: error.message };
      sendSplash({ phase: 'services', percent: 98, message: '启动遇到问题，正在进入应用…' });
    }
    sendSplash({ phase: 'done', percent: 100, message: '准备就绪，正在进入…' });
    // 让完成态短暂可见，避免进度条一闪而过。
    await waitSplashMinimum();
    await new Promise((resolve) => setTimeout(resolve, 350));
    closeSplashWindow();
  }

  createWindow();
  booting = false;
  // 启动阶段收到过二次启动请求：主窗口已就绪，立即恢复显示。
  if (pendingRestore) {
    pendingRestore = false;
    restoreWindow();
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !booting) app.quit();
});

// 统一关闭流程：先逐个停止所有内置服务，等全部停止后再关闭窗口退出。
// 用户在界面点关闭、系统关闭按钮、Alt+F4 等所有入口都汇聚到这里，避免窗口先消失、服务仍在跑。
let quitting = false;
let closed = false;

function sendShutdown(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:shutdown', payload);
  }
}

async function closeApplication() {
  if (quitting) return;
  quitting = true;
  const setup = readSetup();
  if (!setup) {
    destroyTray();
    closed = true;
    app.quit();
    return;
  }
  sendShutdown({ phase: 'start', total: 4 });
  try {
    await services.stopAllServices(setup.rootDir, (progress) => sendShutdown({ phase: 'progress', ...progress }));
  } catch (error) {
    console.warn('[shutdown]', error.message);
  }
  sendShutdown({ phase: 'done' });
  // 停服完成后才可真正关闭窗口；给渲染进程一点时间显示完成态。
  destroyTray();
  closed = true;
  setTimeout(() => app.quit(), 250);
}

app.on('before-quit', (event) => {
  // 第二个实例只是让位退出，不能触发停服流程，否则会把已有实例的服务停掉。
  if (secondaryLaunch || closed) return;
  event.preventDefault();
  closeApplication();
});

/* ------------------------------ 基础 ------------------------------ */

ipcMain.handle('app:getBootstrap', async () => {
  const setup = readSetup();
  const baseDir = process.env.PORTABLE_EXECUTABLE_DIR || process.cwd();
  return {
    initialized: Boolean(setup),
    rootDir: setup?.rootDir || '',
    defaultDir: path.join(baseDir, 'data'),
    windowMaximized: Boolean(mainWindow?.isMaximized()),
    // 启动阶段自动启动的结果（主进程启动窗口已完成）；渲染端消费一次后清空，避免重复显示遮罩。
    bootResult: bootResult
  };
});

ipcMain.handle('window:action', async (event, payload = {}) => {
  if (!mainWindow) return { ok: false };
  const action = payload.action;
  if (action === 'minimize') mainWindow.minimize();
  else if (action === 'maximize') {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  } else if (action === 'hide-to-tray') {
    // 后台运行：只隐藏窗口，服务继续运行；由托盘图标恢复。
    hideToTray();
  } else if (action === 'restore') {
    // 显示主界面（与托盘图标点击同一逻辑）。
    restoreWindow();
  } else if (action === 'close') {
    // 关闭前先停完所有服务，再由 closeApplication 触发退出。
    closeApplication();
  } else throw new Error('不支持的窗口操作');
  return { ok: true };
});

ipcMain.handle('app:selectDirectory', async (event, payload = {}) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: payload.title || '选择数据与配置目录',
    defaultPath: payload.defaultPath || undefined,
    properties: ['openDirectory', 'createDirectory']
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle('app:selectFile', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择 SQL 文件',
    filters: [
      { name: 'SQL 文件', extensions: ['sql', 'txt'] },
      { name: '所有文件', extensions: ['*'] }
    ],
    properties: ['openFile']
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle('app:saveFile', async (event, payload = {}) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    title: '保存 SQL 导出文件',
    defaultPath: payload.defaultPath || 'export.sql',
    filters: [{ name: 'SQL 文件', extensions: ['sql'] }]
  });
  if (result.canceled || !result.filePath) return null;
  return result.filePath;
});

ipcMain.handle('app:setup', async (event, payload = {}) => {
  const rootDir = path.resolve(payload.rootDir || '');
  if (!rootDir || rootDir === path.parse(rootDir).root) throw new Error('请选择有效的目录');
  const runtime = await prepareRuntime(rootDir, event);
  // 必须先建好目录结构（nginx/ 等），refreshGeneratedFiles 才有写入目标。
  configStore.ensureStructure(rootDir);
  configStore.readConfig(rootDir);
  if (runtime.copied) refreshGeneratedFiles(rootDir);
  const defaultSite = services.ensureDefaultSite(rootDir);
  writeSetup(rootDir);
  return { rootDir, config: configStore.readConfig(rootDir), defaultSite: defaultSite.site };
});

// 重新设置工作目录：先停止旧目录的所有服务，再初始化新目录并写入配置。
ipcMain.handle('app:switchRootDir', async (event, payload = {}) => {
  const rootDir = path.resolve(payload.rootDir || '');
  if (!rootDir || rootDir === path.parse(rootDir).root) throw new Error('请选择有效的目录');
  const oldRoot = requireRoot();
  if (oldRoot === rootDir) throw new Error('新目录与当前工作目录相同，无需切换');

  // 避免旧目录的服务残留占用端口，先完整停止再切换。
  await services.stopAllServices(oldRoot);
  services.resetAutoStart();

  const runtime = await prepareRuntime(rootDir, event);
  configStore.ensureStructure(rootDir);
  configStore.readConfig(rootDir);
  if (runtime.copied) refreshGeneratedFiles(rootDir);
  const defaultSite = services.ensureDefaultSite(rootDir);
  writeSetup(rootDir);
  return { rootDir, config: configStore.readConfig(rootDir), defaultSite: defaultSite.site };
});

ipcMain.handle('app:resetSetup', async () => {
  clearSetup();
  return { ok: true };
});

ipcMain.handle('app:openPath', async (event, payload = {}) => {
  const target = payload.path || requireRoot();
  const result = await shell.openPath(target);
  if (result) throw new Error(result);
  return { opened: target };
});

// 在系统默认浏览器中打开站点地址，仅允许 http/https 协议。
ipcMain.handle('app:openUrl', async (event, payload = {}) => {
  const url = String(payload.url || '').trim();
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('无效的站点地址');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持打开 http / https 地址');
  }
  await shell.openExternal(url);
  return { opened: url };
});

ipcMain.handle('app:getConfig', async () => configStore.readConfig(requireRoot()));

ipcMain.handle('app:updateConfig', async (event, payload = {}) => {
  const rootDir = requireRoot();
  const { section, patch } = payload;
  if (section) {
    return configStore.updateConfig(rootDir, { [section]: patch });
  }
  return configStore.updateConfig(rootDir, patch || {});
});

ipcMain.handle('app:getStats', async () => services.getStats(requireRoot()));

ipcMain.handle('app:getRootDir', async () => requireRoot());

ipcMain.handle('app:getRuntimeInfo', async () => configStore.runtimeInfo(requireRoot()));

ipcMain.handle('service:list', async () => services.serviceStatuses(requireRoot()));

ipcMain.handle('service:start', async (event, payload = {}) => {
  const rootDir = requireRoot();
  const result = await services.startService(rootDir, payload.service);
  // 等探测确认服务真的运行起来才返回，界面此时才能提示"启动成功"。
  await services.waitForServiceState(rootDir, payload.service, true);
  return result;
});

ipcMain.handle('service:stop', async (event, payload = {}) => {
  const rootDir = requireRoot();
  const result = await services.stopService(rootDir, payload.service);
  // 等探测确认进程确实退出才返回，避免提前提示"停止成功"。
  await services.waitForServiceState(rootDir, payload.service, false);
  return result;
});

ipcMain.handle('service:autoStart', async () => services.autoStartAll(requireRoot()));
ipcMain.handle('service:autoStartStatus', async () => services.getAutoStartStatus());

/* ------------------------------ 网站管理 ------------------------------ */

// 站点变更（新增/编辑/配置/启停/删除）后统一重载 Nginx，并把重载结果随站点数据返回给 UI。
async function withNginxReload(rootDir, result) {
  const reload = await services.reloadNginxIfRunning(rootDir);
  return { ...result, reload };
}

ipcMain.handle('site:list', async () => services.listSites(requireRoot()));
ipcMain.handle('site:frameworks', async () => services.FRAMEWORKS);
ipcMain.handle('site:add', async (event, payload) => {
  const rootDir = requireRoot();
  return withNginxReload(rootDir, services.addSite(rootDir, payload));
});
ipcMain.handle('site:update', async (event, payload = {}) => {
  const rootDir = requireRoot();
  return withNginxReload(rootDir, services.updateSite(rootDir, payload.id, payload.input));
});
ipcMain.handle('site:delete', async (event, payload) => {
  const rootDir = requireRoot();
  return withNginxReload(rootDir, services.deleteSite(rootDir, payload.id));
});
ipcMain.handle('site:toggle', async (event, payload) => {
  const rootDir = requireRoot();
  return withNginxReload(rootDir, services.toggleSite(rootDir, payload.id));
});
ipcMain.handle('site:vhost', async (event, payload) => {
  const site = services.listSites(requireRoot()).find((item) => item.id === payload.id);
  if (!site) throw new Error('站点不存在');
  const config = configStore.readConfig(requireRoot());
  const vhostDir = config.nginx.vhostDir || path.join(requireRoot(), 'nginx', 'vhost');
  const file = path.join(vhostDir, site.vhostFile || `${site.name}.conf`);
  const target = site.enabled === false ? `${file}.disabled` : file;
  return fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : services.generateVhost(site, requireRoot());
});
ipcMain.handle('nginx:action', async (event, payload) => services.nginxAction(requireRoot(), payload.action));

/* ------------------------------ MySQL 管理 ------------------------------ */

ipcMain.handle('mysql:listDatabases', async (event, payload = {}) =>
  services.listDatabases(requireRoot(), payload.config)
);
ipcMain.handle('mysql:listTables', async (event, payload = {}) =>
  services.listTables(requireRoot(), payload.database, payload.config)
);
ipcMain.handle('mysql:describeTable', async (event, payload = {}) =>
  services.describeTable(requireRoot(), payload.database, payload.table, payload.config)
);
ipcMain.handle('mysql:query', async (event, payload = {}) =>
  services.mysqlQuery(requireRoot(), payload.sql, payload.database, payload.config)
);
ipcMain.handle('mysql:execute', async (event, payload = {}) =>
  services.mysqlExecute(requireRoot(), payload.sql, payload.database, payload.config)
);
ipcMain.handle('mysql:import', async (event, payload = {}) =>
  services.importSql(requireRoot(), payload.filePath, payload.database, payload.config)
);
ipcMain.handle('mysql:export', async (event, payload = {}) =>
  services.exportSql(requireRoot(), payload.outputPath, payload.database, payload.config)
);

/* ------------------------------ PHP 管理 ------------------------------ */

ipcMain.handle('php:downloadUrl', async () => services.PHP_DOWNLOAD_URL);
ipcMain.handle('php:test', async (event, payload = {}) => services.testPhp(requireRoot(), payload.phpPath));
ipcMain.handle('php:addVersion', async (event, payload) => services.addPhpVersion(requireRoot(), payload));
ipcMain.handle('php:selectArchive', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择 PHP Windows Zip 压缩包',
    filters: [
      { name: 'PHP 压缩包', extensions: ['zip'] },
      { name: '所有文件', extensions: ['*'] }
    ],
    properties: ['openFile']
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});
// 导入的 PHP 放在用户数据目录（而非 runtime），便携版解压缓存更新时不会丢失。
ipcMain.handle('php:importArchive', async (event, payload = {}) => {
  const rootDir = requireRoot();
  const installRoot = path.join(app.getPath('userData'), 'php-versions');
  return services.importPhpArchive(rootDir, payload.archivePath, installRoot, (message) => {
    if (!event.sender.isDestroyed()) event.sender.send('php:importProgress', { message });
  });
});
ipcMain.handle('php:removeVersion', async (event, payload) => services.removePhpVersion(requireRoot(), payload.id));
ipcMain.handle('php:setVersion', async (event, payload) => services.setPhpVersion(requireRoot(), payload.id));
ipcMain.handle('php:cliInfo', async () => services.phpCliInfo(requireRoot()));
ipcMain.handle('php:openTerminal', async () => services.openPhpTerminal(requireRoot()));
ipcMain.handle('php:getIni', async () => services.getPhpIni(requireRoot()));
ipcMain.handle('php:saveIni', async (event, payload = {}) =>
  services.savePhpIni(requireRoot(), payload.content || '', payload.path)
);
ipcMain.handle('php:listExtensions', async () => services.phpExtensions(requireRoot()));
ipcMain.handle('php:setExtension', async (event, payload = {}) =>
  services.setPhpExtension(requireRoot(), payload.id, Boolean(payload.enabled))
);

/* ------------------------------ Redis 管理 ------------------------------ */

ipcMain.handle('redis:keys', async (event, payload = {}) =>
  services.redisKeys(requireRoot(), payload.pattern, payload.config)
);
ipcMain.handle('redis:keyDetail', async (event, payload = {}) =>
  services.redisKeyDetail(requireRoot(), payload.key, payload.config)
);
ipcMain.handle('redis:stats', async (event, payload = {}) =>
  services.redisStats(requireRoot(), payload.config)
);
ipcMain.handle('redis:set', async (event, payload = {}) =>
  services.redisSet(requireRoot(), payload.key, payload.type, payload.value, payload.field, payload.config)
);
ipcMain.handle('redis:delete', async (event, payload = {}) => {
  await services.redisCommand(requireRoot(), ['DEL', payload.key], payload.config);
  return { key: payload.key };
});
