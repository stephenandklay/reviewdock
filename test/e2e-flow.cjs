const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const base = 'http://127.0.0.1:41734';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitForServer(timeout = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try { if ((await fetch(`${base}/api/bootstrap`)).ok) return; } catch (_) {}
    await delay(150);
  }
  throw new Error('端到端测试服务启动超时');
}
async function generateVideo(page, target) {
  const encoded = await page.evaluate(async () => {
    if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) return null;
    const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 180;
    const ctx = canvas.getContext('2d'); const recorder = new MediaRecorder(canvas.captureStream(12), { mimeType: 'video/webm' });
    const chunks = []; recorder.ondataavailable = (event) => event.data.size && chunks.push(event.data);
    const stopped = new Promise((resolve) => { recorder.onstop = resolve; }); recorder.start();
    const started = performance.now(); const timer = setInterval(() => { const tick = (performance.now() - started) / 1000; ctx.fillStyle = tick % 2 < 1 ? '#ef5b32' : '#51715b'; ctx.fillRect(0, 0, 320, 180); ctx.fillStyle = 'white'; ctx.font = '28px sans-serif'; ctx.fillText('REVIEW DOCK', 60, 98); }, 80);
    await new Promise((resolve) => setTimeout(resolve, 1500)); clearInterval(timer); recorder.stop(); await stopped;
    const bytes = new Uint8Array(await new Blob(chunks, { type: 'video/webm' }).arrayBuffer());
    let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte); return btoa(binary);
  });
  if (!encoded) return false; fs.writeFileSync(target, Buffer.from(encoded, 'base64')); return true;
}
async function pairDevice(creator, browser, role, name, initScript) {
  await creator.getByRole('button', { name: '设备连接' }).click();
  await creator.getByRole('button', { name: role === 'receiver' ? '连接接收电脑' : '连接审核设备' }).click();
  const modal = creator.locator('.modal'); await modal.waitFor(); const link = (await modal.locator('.path-box').innerText()).trim();
  const context = await browser.newContext({ viewport: role === 'reviewer' ? { width: 390, height: 844 } : { width: 1200, height: 800 }, isMobile: role === 'reviewer' });
  if (initScript) await context.addInitScript(initScript);
  const page = await context.newPage(); await page.goto(link); await page.waitForLoadState('networkidle');
  await page.locator('input[name=name]').fill(name); await page.getByRole('button', { name: '确认连接' }).click();
  return { context, page, link };
}

(async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewdock-e2e-node-'));
  const configDir = path.join(temp, 'config'); const workspace = path.join(temp, 'workspace'); const fixtures = path.join(temp, 'fixtures');
  fs.mkdirSync(fixtures, { recursive: true });
  const server = spawn('node', ['src/server/standalone.js'], { cwd: root, windowsHide: true, stdio: 'ignore', env: { ...process.env, REVIEWDOCK_CONFIG_DIR: configDir, PORT: '41734' } });
  let browser;
  try {
    await waitForServer();
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const creatorContext = await browser.newContext({ viewport: { width: 1440, height: 940 } }); const creator = await creatorContext.newPage();
    const pageErrors = []; creator.on('pageerror', (error) => pageErrors.push(`creator: ${error.message}`));
    await creator.goto(base); await creator.waitForLoadState('networkidle');
    let response = await fetch(`${base}/api/workspace`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: workspace }) }); assert.equal(response.status, 200);
    await creator.reload(); await creator.getByRole('button', { name: '项目与提审' }).click();
    await creator.locator('input[name=brand]').fill('北岸'); await creator.locator('input[name=name]').fill('Node 端到端短片'); await creator.getByRole('button', { name: '创建项目' }).click();
    const text = path.join(fixtures, '提审文案.txt'); const png = path.join(fixtures, '封面.png'); const pdf = path.join(fixtures, '说明.pdf'); const video = path.join(fixtures, '片头.webm');
    fs.writeFileSync(text, 'V01 文案\n请确认第二行。', 'utf8'); fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')); fs.writeFileSync(pdf, '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
    const hasVideo = await generateVideo(creator, video); const files = [text, png, ...(hasVideo ? [video] : []), pdf];
    await creator.locator('#browser-files').setInputFiles(files); await creator.locator('.list-row').first().waitFor(); assert.equal(await creator.locator('.list-row').count(), files.length);
    const reviewerPair = await pairDevice(creator, browser, 'reviewer', 'Node 审核手机'); const reviewer = reviewerPair.page; reviewer.on('pageerror', (error) => pageErrors.push(`reviewer: ${error.message}`));
    await creator.reload(); await creator.getByRole('button', { name: '项目与提审' }).click(); await creator.locator('input[name=reviewer]').waitFor(); await creator.locator('#submit-version').click();
    await reviewer.locator('.review-task').waitFor({ timeout: 15000 }); await reviewer.getByRole('button', { name: '封面.png' }).click();
    await reviewer.locator('.preview-stage img').waitFor(); assert.equal(await reviewer.locator('.preview-stage img').evaluate((image) => image.naturalWidth), 1);
    if (hasVideo) {
      await reviewer.getByRole('button', { name: '片头.webm' }).click(); const media = reviewer.locator('#review-media'); await media.waitFor(); await media.evaluate((element) => element.play()); await delay(800); assert.ok(await media.evaluate((element) => element.currentTime) > 0);
      await reviewer.locator('#comment-body').fill('片头时间点需要调整。'); await reviewer.getByRole('button', { name: '发送评论' }).click();
    }
    await reviewer.getByRole('button', { name: '需要修改' }).click(); await delay(500);
    await creator.reload(); await creator.getByRole('button', { name: '反馈与版本' }).click(); await creator.getByText('需要修改', { exact: false }).first().waitFor();
    await creator.getByRole('button', { name: '项目与提审' }).click(); const revised = path.join(fixtures, 'V02-修改后.txt'); fs.writeFileSync(revised, 'V02 修改后的文案', 'utf8'); await creator.locator('#browser-files').setInputFiles(revised); await creator.locator('#submit-version').click();
    await reviewer.locator('.review-task').nth(1).waitFor({ timeout: 15000 }); const v02 = reviewer.locator('.review-task').filter({ hasText: 'V02' }); await v02.click(); await reviewer.getByRole('button', { name: '审核通过' }).click(); await reviewer.getByText('已通过').first().waitFor();
    const receiverBridge = `window.reviewDockDesktop={isNative:true,getDesktopState:async()=>({role:'receiver'}),onDeliveryProgress:()=>()=>{},receiveDelivery:async p=>{const r=await fetch(p.url,{headers:{Authorization:'Bearer '+p.token}});if(!r.ok)throw new Error('download '+r.status);await r.arrayBuffer();return{canceled:false,sha256:p.sha256,savedPath:'模拟接收目录/Node_V02'}},revealPath:()=>{},returnHome:()=>{}};`;
    const receiverPair = await pairDevice(creator, browser, 'receiver', 'Node 接收笔记本', receiverBridge); const receiver = receiverPair.page;
    await creator.reload(); await creator.getByRole('button', { name: '正式交付' }).click(); await creator.getByRole('button', { name: '核对并正式交付' }).click(); await creator.getByRole('button', { name: '校验并发送' }).click();
    await receiver.getByRole('button', { name: '选择位置并接收' }).waitFor({ timeout: 15000 }); await receiver.getByRole('button', { name: '选择位置并接收' }).click(); await receiver.getByText('已保存到', { exact: false }).waitFor({ timeout: 15000 });
    const unauthorized = await browser.newPage(); const lanOrigin = new URL(reviewerPair.link).origin; await unauthorized.goto(lanOrigin); await unauthorized.getByText('等待设备连接').waitFor();
    fs.mkdirSync(path.join(root, 'test-results'), { recursive: true }); await creator.screenshot({ path: path.join(root, 'test-results', 'node-e2e-creator.png'), fullPage: true }); await reviewer.screenshot({ path: path.join(root, 'test-results', 'node-e2e-reviewer.png'), fullPage: true });
    assert.deepEqual(pageErrors, []); await unauthorized.close(); await receiverPair.context.close(); await reviewerPair.context.close(); await creatorContext.close();
    console.log(JSON.stringify({ status: 'passed', files: files.length, videoPlayback: hasVideo, versions: ['V01 changes_requested', 'V02 approved'], delivery: 'completed' }));
  } finally {
    if (browser) await browser.close();
    spawnSync('taskkill', ['/PID', String(server.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    for (let attempt = 0; attempt < 8; attempt++) { try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); break; } catch (_) { await delay(200); } }
  }
})().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
