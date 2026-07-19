const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const executable = path.join(root, 'dist', 'win-unpacked', '审阅坞.exe');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(url, timeout = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try { const response = await fetch(url); if (response.ok) return; } catch (_) {}
    await delay(200);
  }
  throw new Error(`等待超时：${url}`);
}

(async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewdock-packaged-node-'));
  const workspace = path.join(temp, 'workspace'); fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(temp, 'bootstrap.json'), JSON.stringify({ workspace }), 'utf8');
  fs.writeFileSync(path.join(temp, 'desktop.json'), JSON.stringify({ role: 'creator' }), 'utf8');
  const child = spawn(executable, ['--remote-debugging-port=9351', `--user-data-dir=${path.join(temp, 'chromium')}`], {
    cwd: path.dirname(executable), detached: false, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, REVIEWDOCK_CONFIG_DIR: temp, REVIEWDOCK_PORT: '41851' }
  });
  try {
    await waitFor('http://127.0.0.1:9351/json/version'); await waitFor('http://127.0.0.1:41851/api/bootstrap');
    const browser = await chromium.connectOverCDP('http://127.0.0.1:9351');
    const page = browser.contexts().flatMap((context) => context.pages()).find((item) => item.url().includes(':41851/'));
    assert.ok(page, '打包版窗口未加载'); await page.waitForLoadState('networkidle');
    assert.ok(await page.getByText('从一个清楚的项目开始').isVisible());
    assert.equal(await page.evaluate(() => window.reviewDockDesktop?.isNative), true);
    assert.equal(await page.getByRole('button', { name: '更换' }).count(), 1, '打包版应包含工作区更换入口');
    await page.screenshot({ path: path.join(root, 'test-results', 'packaged-windows.png'), fullPage: true });
    await browser.close();
    console.log(JSON.stringify({ status: 'passed', artifact: executable }));
  } finally {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    for (let attempt = 0; attempt < 12; attempt++) {
      try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); break; }
      catch (error) { if (attempt === 11) console.warn(`临时测试目录将在系统释放文件锁后清理：${temp}`); await delay(250); }
    }
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
