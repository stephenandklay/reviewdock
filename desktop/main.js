const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const extract = require('extract-zip');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createReviewDockServer } = require('../src/server/app');

let mainWindow;
let service;
let desktopConfigFile;
let desktopConfig = { role: null, creatorUrl: null, receiveFolder: null };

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
  ipcMain.handle('desktop:get-state', () => ({ ...desktopConfig, homeUrl: service.urls[0] }));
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
    const folderName = safeName(`${payload.projectName || '项目'}_${payload.versionLabel || '版本'}_正式交付`);
    let targetDir = path.join(baseFolder, folderName); let suffix = 2;
    while (fs.existsSync(targetDir)) targetDir = path.join(baseFolder, `${folderName}-${suffix++}`);
    fs.mkdirSync(targetDir, { recursive: true });
    const archivePath = path.join(targetDir, '交付包.zip');
    try {
      event.sender.send('delivery:progress', { phase: 'downloading', percent: 0 });
      const response = await fetch(payload.url, { headers: { Authorization: `Bearer ${payload.token}` } });
      if (!response.ok || !response.body) throw new Error(`下载失败（${response.status}）`);
      const total = Number(response.headers.get('content-length') || payload.archiveSize || 0);
      const hash = crypto.createHash('sha256'); let received = 0;
      const source = Readable.fromWeb(response.body);
      source.on('data', (chunk) => {
        hash.update(chunk); received += chunk.length;
        event.sender.send('delivery:progress', { phase: 'downloading', percent: total ? Math.round(received / total * 100) : null, received, total });
      });
      await pipeline(source, fs.createWriteStream(archivePath));
      const sha256 = hash.digest('hex');
      if (sha256 !== payload.sha256) throw new Error('传输后的文件校验失败，请重试');
      event.sender.send('delivery:progress', { phase: 'extracting', percent: 100 });
      await extract(archivePath, { dir: targetDir });
      fs.rmSync(archivePath, { force: true });
      event.sender.send('delivery:progress', { phase: 'completed', percent: 100, savedPath: targetDir });
      return { canceled: false, savedPath: targetDir, sha256 };
    } catch (error) {
      fs.rmSync(targetDir, { recursive: true, force: true });
      event.sender.send('delivery:progress', { phase: 'failed', error: error.message });
      throw error;
    }
  });
}

app.whenReady().then(async () => {
  const runtimeDataDir = process.env.REVIEWDOCK_CONFIG_DIR || app.getPath('userData');
  fs.mkdirSync(runtimeDataDir, { recursive: true });
  desktopConfigFile = path.join(runtimeDataDir, 'desktop.json');
  readDesktopConfig();
  service = await createReviewDockServer({ configDir: runtimeDataDir, port: Number(process.env.REVIEWDOCK_PORT || 41733) });
  registerIpc();
  await createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
}).catch((error) => { dialog.showErrorBox('审阅坞无法启动', error.message); app.quit(); });

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => { if (service) service.server.close(); });
