const { app, BrowserWindow, ipcMain, dialog, shell, Notification } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const extract = require('extract-zip');
const { createReviewDockServer } = require('../src/server/app');
const { downloadArchive } = require('./receive');

let mainWindow;
let service;
let desktopConfigFile;
let desktopConfig = { role: null, creatorUrl: null, receiveFolder: null };
// 一次性管理令牌：仅在本进程生命周期内有效，经 IPC 注入桌面页面，用于标识“管理操作来自桌面窗口”。
const adminToken = crypto.randomBytes(24).toString('base64url');

function readDesktopConfig() {
  try { desktopConfig = { ...desktopConfig, ...JSON.parse(fs.readFileSync(desktopConfigFile, 'utf8')) }; } catch (_) {}
}
function saveDesktopConfig() {
  fs.writeFileSync(desktopConfigFile, JSON.stringify(desktopConfig, null, 2), 'utf8');
}
function parseCreatorTarget(value) {
  const raw = String(value || '').trim();
  const withProtocol = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  const url = new URL(withProtocol);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('只支持 http 或 https 地址');
  const pairCode = url.searchParams.get('pair');
  const origin = url.origin;
  return { origin, target: pairCode ? `${origin}/?pair=${encodeURIComponent(pairCode)}&receiver=1` : `${origin}/?receiver=1` };
}
function safeName(value) {
  return String(value || '正式交付').replace(/[<>:"/\\|?*\x00-\x1F]/g, '-').replace(/[. ]+$/g, '').slice(0, 100) || '正式交付';
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440, height: 940, minWidth: 1040, minHeight: 720,
    backgroundColor: '#f2efe8', title: '审阅坞',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false }
  });
  mainWindow.removeMenu();
  await mainWindow.loadURL(`${service.urls[0]}/?desktop=1`);
}

function registerIpc() {
  ipcMain.handle('desktop:get-state', () => ({ ...desktopConfig, homeUrl: service.urls[0], adminToken }));
  ipcMain.handle('desktop:set-role', async (_event, role) => {
    if (!['creator', 'receiver'].includes(role)) throw new Error('未知设备用途');
    desktopConfig.role = role; saveDesktopConfig();
    return { ...desktopConfig };
  });
  ipcMain.handle('dialog:workspace', async () => {
    const result = await dialog.showOpenDialog(mainWindow, { title: '选择审阅坞工作区', properties: ['openDirectory', 'createDirectory'] });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle('dialog:project-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow, { title: '选择现有项目文件夹', properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle('dialog:review-files', async () => {
    const result = await dialog.showOpenDialog(mainWindow, { title: '选择本次待审文件或文件夹', properties: ['openFile', 'openDirectory', 'multiSelections'] });
    return result.canceled ? [] : result.filePaths;
  });
  ipcMain.handle('dialog:save-archive', async (_event, defaultName) => {
    const result = await dialog.showSaveDialog(mainWindow, { title: '选择项目归档保存位置', defaultPath: String(defaultName || '项目归档.zip'), filters: [{ name: '审阅坞项目归档', extensions: ['zip'] }] });
    return result.canceled ? null : result.filePath;
  });
  ipcMain.handle('dialog:open-archive', async () => {
    const result = await dialog.showOpenDialog(mainWindow, { title: '选择要导入的项目归档', properties: ['openFile'], filters: [{ name: '审阅坞项目归档', extensions: ['zip'] }] });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle('desktop:connect-creator', async (_event, value) => {
    const { origin, target } = parseCreatorTarget(value);
    const response = await fetch(`${origin}/api/bootstrap`, { signal: AbortSignal.timeout(6000) });
    if (!response.ok) throw new Error('无法连接到创作者电脑');
    desktopConfig.creatorUrl = origin; desktopConfig.role = 'receiver'; saveDesktopConfig();
    await mainWindow.loadURL(target);
    return true;
  });
  ipcMain.handle('desktop:return-home', async () => {
    await mainWindow.loadURL(`${service.urls[0]}/?desktop=1`);
    return true;
  });
  ipcMain.handle('shell:reveal', (_event, target) => {
    if (target && fs.existsSync(target)) shell.showItemInFolder(target);
  });
  ipcMain.handle('desktop:notify', (_event, payload) => {
    if (!Notification.isSupported()) return false;
    const notification = new Notification({ title: String(payload?.title || '审阅坞'), body: String(payload?.body || '') });
    notification.on('click', () => {
      if (!mainWindow) return;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      mainWindow.webContents.send('desktop:navigate', payload?.route || {});
    });
    notification.show();
    return true;
  });
  ipcMain.handle('delivery:receive', async (event, payload) => {
    let baseFolder = desktopConfig.receiveFolder;
    if (!baseFolder || !fs.existsSync(baseFolder)) {
      const selection = await dialog.showOpenDialog(mainWindow, { title: '选择正式交付文件的保存位置', properties: ['openDirectory', 'createDirectory'] });
      if (selection.canceled) return { canceled: true };
      baseFolder = selection.filePaths[0]; desktopConfig.receiveFolder = baseFolder; saveDesktopConfig();
    }
    const required = Number(payload.archiveSize || 0) * 2 + 20 * 1024 * 1024;
    if (typeof fs.statfsSync === 'function') {
      const disk = fs.statfsSync(baseFolder);
      const available = Number(disk.bavail) * Number(disk.bsize);
      if (available < required) throw new Error(`保存位置空间不足，至少需要 ${Math.ceil(required / 1024 / 1024)} MB`);
    }
    // R15：同一交付任务复用同一目录（凭标记文件识别），中断重试从断点继续
    const folderName = safeName(`${payload.projectName || '项目'}_${payload.versionLabel || '版本'}_正式交付`);
    const markerName = '.reviewdock-delivery';
    let targetDir = path.join(baseFolder, folderName); let suffix = 2;
    while (fs.existsSync(targetDir)) {
      let marker = null;
      try { marker = fs.readFileSync(path.join(targetDir, markerName), 'utf8').trim(); } catch (_) {}
      if (marker === payload.deliveryId) break;
      targetDir = path.join(baseFolder, `${folderName}-${suffix++}`);
    }
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, markerName), String(payload.deliveryId || ''), 'utf8');
    const archivePath = path.join(targetDir, '交付包.zip');
    const partPath = `${archivePath}.part`;
    try {
      event.sender.send('delivery:progress', { phase: 'downloading', percent: 0 });
      const result = await downloadArchive({
        url: payload.url,
        token: payload.token,
        partPath,
        expectedSha256: payload.sha256,
        expectedSize: Number(payload.archiveSize || 0),
        onProgress: ({ received, total }) => {
          event.sender.send('delivery:progress', { phase: 'downloading', percent: total ? Math.round((received / total) * 100) : null, received, total });
        }
      });
      fs.renameSync(partPath, archivePath);
      event.sender.send('delivery:progress', { phase: 'extracting', percent: 100 });
      await extract(archivePath, { dir: targetDir });
      fs.rmSync(archivePath, { force: true });
      fs.rmSync(path.join(targetDir, markerName), { force: true });
      event.sender.send('delivery:progress', { phase: 'completed', percent: 100, savedPath: targetDir });
      return { canceled: false, savedPath: targetDir, sha256: result.sha256 };
    } catch (error) {
      // 保留 .part 与目录供断点续传；仅校验失败时临时文件已被下载器清除
      const resumable = !error.checksumMismatch && fs.existsSync(partPath);
      event.sender.send('delivery:progress', { phase: 'failed', error: resumable ? `${error.message}（已保留进度，可重试续传）` : error.message });
      throw error;
    }
  });
}

app.whenReady().then(async () => {
  const runtimeDataDir = process.env.REVIEWDOCK_CONFIG_DIR || app.getPath('userData');
  fs.mkdirSync(runtimeDataDir, { recursive: true });
  desktopConfigFile = path.join(runtimeDataDir, 'desktop.json');
  readDesktopConfig();
  service = await createReviewDockServer({ configDir: runtimeDataDir, port: Number(process.env.REVIEWDOCK_PORT || 41733), adminToken });
  registerIpc();
  await createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
}).catch((error) => { dialog.showErrorBox('审阅坞无法启动', error.message); app.quit(); });

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => { if (service) { try { service.store.flushSync(); } catch (_) {} service.server.close(); } });
