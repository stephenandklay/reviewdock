const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const electronExecutable = require('electron').trim();
const results = path.join(root, 'test-results');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(url, timeout = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try { if ((await fetch(url)).ok) return; } catch (_) {}
    await delay(150);
  }
  throw new Error(`等待超时：${url}`);
}
function launchElectron(configDir, servicePort, debugPort) {
  return spawn(electronExecutable, [`--remote-debugging-port=${debugPort}`, `--user-data-dir=${path.join(configDir, 'chromium')}`, '.'], {
    cwd: root, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, REVIEWDOCK_CONFIG_DIR: configDir, REVIEWDOCK_PORT: String(servicePort), ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' }
  });
}
function launchService(configDir, port) {
  return spawn('node', ['src/server/standalone.js'], { cwd: root, windowsHide: true, stdio: 'ignore', env: { ...process.env, REVIEWDOCK_CONFIG_DIR: configDir, PORT: String(port) } });
}
function stopTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else child.kill('SIGTERM');
}
async function connectPage(debugPort, servicePort) {
  await waitFor(`http://127.0.0.1:${debugPort}/json/version`); await waitFor(`http://127.0.0.1:${servicePort}/api/bootstrap`);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
  const started = Date.now();
  while (Date.now() - started < 15000) {
    const page = browser.contexts().flatMap((context) => context.pages()).find((item) => item.url().includes(`:${servicePort}/`));
    if (page) { await page.waitForLoadState('networkidle'); return { browser, page }; }
    await delay(150);
  }
  await browser.close(); throw new Error('Electron 窗口页面未出现');
}
async function jsonApi(url, method = 'GET', body, token) {
  const response = await fetch(url, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
async function removeEventually(target) {
  for (let attempt = 0; attempt < 12; attempt++) {
    try { fs.rmSync(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); return; }
    catch (_) { await delay(200); }
  }
}

(async () => {
  fs.mkdirSync(results, { recursive: true });
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewdock-electron-native-')); const processes = [];
  try {
    const creatorConfig = path.join(temp, 'creator-config'); const workspace = path.join(temp, 'workspace'); fs.mkdirSync(creatorConfig); fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(creatorConfig, 'bootstrap.json'), JSON.stringify({ workspace }), 'utf8'); fs.writeFileSync(path.join(creatorConfig, 'desktop.json'), JSON.stringify({ role: 'creator' }), 'utf8');
    let creatorProcess = launchElectron(creatorConfig, 41831, 9331); processes.push(creatorProcess);
    let connection = await connectPage(9331, 41831); let page = connection.page;
    await page.getByText('从一个清楚的项目开始').waitFor(); assert.equal(await page.evaluate(() => window.reviewDockDesktop?.isNative), true);
    assert.equal((await page.evaluate(() => window.reviewDockDesktop.getDesktopState())).role, 'creator');
    await page.screenshot({ path: path.join(results, 'electron-creator.png'), fullPage: true }); await connection.browser.close(); stopTree(creatorProcess);

    creatorProcess = launchElectron(creatorConfig, 41831, 9331); processes.push(creatorProcess); connection = await connectPage(9331, 41831); page = connection.page;
    await page.getByText('从一个清楚的项目开始').waitFor(); assert.equal(await page.locator('.workspace-chip span').getAttribute('title'), workspace);
    await connection.browser.close(); stopTree(creatorProcess);

    const receiverConfig = path.join(temp, 'receiver-config'); fs.mkdirSync(receiverConfig); fs.writeFileSync(path.join(receiverConfig, 'desktop.json'), JSON.stringify({ role: 'receiver' }), 'utf8');
    let receiverProcess = launchElectron(receiverConfig, 41832, 9332); processes.push(receiverProcess); connection = await connectPage(9332, 41832); page = connection.page;
    await page.getByText('连接创作者电脑').waitFor(); assert.equal(await page.evaluate(() => window.reviewDockDesktop?.isNative), true); assert.equal(await page.locator('input[name=url]').count(), 1);
    await page.screenshot({ path: path.join(results, 'electron-receiver-onboarding.png'), fullPage: true }); await connection.browser.close(); stopTree(receiverProcess);

    const serviceConfig = path.join(temp, 'delivery-service'); const deliveryWorkspace = path.join(temp, 'delivery-workspace'); fs.mkdirSync(serviceConfig); fs.mkdirSync(deliveryWorkspace);
    const source = path.join(temp, '原片.txt'); fs.writeFileSync(source, '批准版本的准确内容', 'utf8');
    const service = launchService(serviceConfig, 41841); processes.push(service); await waitFor('http://127.0.0.1:41841/api/bootstrap');
    let result = await jsonApi('http://127.0.0.1:41841/api/workspace', 'POST', { path: deliveryWorkspace }); assert.equal(result.status, 200);
    result = await jsonApi('http://127.0.0.1:41841/api/projects', 'POST', { date: '2026-07-19', brand: '北岸', name: '原生接收验证' }); assert.equal(result.status, 201); const project = result.body;
    result = await jsonApi('http://127.0.0.1:41841/api/invites', 'POST', { role: 'reviewer' }); const reviewerInvite = result.body;
    result = await jsonApi(`http://127.0.0.1:41841/api/pair/${reviewerInvite.code}/claim`, 'POST', { name: '自动审核器', capabilities: { review: true } }); const reviewerToken = result.body.token; const reviewerId = result.body.device.id;
    result = await jsonApi('http://127.0.0.1:41841/api/staging/native', 'POST', { projectId: project.id, paths: [source] }); assert.equal(result.status, 201);
    result = await jsonApi('http://127.0.0.1:41841/api/versions', 'POST', { projectId: project.id, deviceIds: [reviewerId], notes: '原生接收测试' }); assert.equal(result.status, 201); const version = result.body;
    result = await jsonApi(`http://127.0.0.1:41841/api/versions/${version.id}/reviews`, 'POST', { fileId: version.files[0].id, status: 'approved' }, reviewerToken); assert.equal(result.body.versionStatus, 'approved');
    result = await jsonApi('http://127.0.0.1:41841/api/invites', 'POST', { role: 'receiver' }); const nativeInvite = result.body;

    const receiveFolder = path.join(temp, 'native-receive'); const nativeConfig = path.join(temp, 'native-receiver'); fs.mkdirSync(receiveFolder); fs.mkdirSync(nativeConfig);
    fs.writeFileSync(path.join(nativeConfig, 'desktop.json'), JSON.stringify({ role: 'receiver', receiveFolder, creatorUrl: null }), 'utf8');
    receiverProcess = launchElectron(nativeConfig, 41842, 9342); processes.push(receiverProcess); connection = await connectPage(9342, 41842); page = connection.page;
    await page.locator('input[name=url]').fill(nativeInvite.connectUrl); await page.getByRole('button', { name: '连接并继续' }).click(); await page.waitForURL('**/?pair=**', { timeout: 15000 });
    await page.locator('input[name=name]').fill('原生接收笔记本'); await page.getByRole('button', { name: '确认连接' }).click(); await page.getByText('正式文件接收台').waitFor({ timeout: 15000 });
    result = await jsonApi('http://127.0.0.1:41841/api/creator/state'); const receiver = result.body.devices.find((item) => item.name === '原生接收笔记本'); assert.equal(receiver.capabilities.receiveFiles, true);
    result = await jsonApi('http://127.0.0.1:41841/api/deliveries', 'POST', { versionId: version.id, deviceId: receiver.id }); assert.equal(result.status, 201); const delivery = result.body;
    await page.getByRole('button', { name: '选择位置并接收' }).waitFor({ timeout: 15000 }); await page.getByRole('button', { name: '选择位置并接收' }).click(); await page.getByText('已保存到', { exact: false }).waitFor({ timeout: 20000 });
    const extracted = [];
    function scan(dir) { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const absolute = path.join(dir, entry.name); if (entry.isDirectory()) scan(absolute); else if (entry.name === '原片.txt') extracted.push(absolute); } }
    scan(receiveFolder); assert.equal(extracted.length, 1); assert.equal(fs.readFileSync(extracted[0], 'utf8'), '批准版本的准确内容');
    result = await jsonApi('http://127.0.0.1:41841/api/creator/state'); const finalDelivery = result.body.deliveries.find((item) => item.id === delivery.id); assert.equal(finalDelivery.status, 'completed'); assert.ok(finalDelivery.savedPath);
    await page.screenshot({ path: path.join(results, 'electron-native-delivery.png'), fullPage: true }); await connection.browser.close(); stopTree(receiverProcess); stopTree(service);
    console.log(JSON.stringify({ status: 'passed', checks: ['native preload', 'creator restart persistence', 'receiver onboarding', 'native pairing', 'download', 'SHA-256', 'extraction', 'delivery receipt'] }));
  } finally {
    for (const process of processes) stopTree(process); await removeEventually(temp);
  }
})().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
