const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createReviewDockServer } = require('../src/server/app');

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function makeDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewdock-media-test-'));
  return { root, configDir: path.join(root, 'config'), workspace: path.join(root, 'workspace') };
}

function jsonOptions(method, body, token) {
  return { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) };
}

function writeFakeFfmpeg(root) {
  const script = path.join(root, 'fake-ffmpeg.sh');
  fs.writeFileSync(script, `#!/bin/sh
# 测试用伪 ffmpeg：向最后一个参数写入固定内容，可用 FAKE_FFMPEG_FAIL 触发失败
for last in "$@"; do :; done
echo "  Duration: 00:00:02.00, start: 0.000000" 1>&2
echo "frame=    1 time=00:00:01.00 bitrate=ok" 1>&2
if [ -n "$FAKE_FFMPEG_FAIL" ]; then exit 1; fi
printf 'FAKE-DERIVED' > "$last"
exit 0
`, { mode: 0o755 });
  return script;
}

async function setupVersion(base, root, workspace, extraFiles = []) {
  await fetch(`${base}/api/workspace`, jsonOptions('POST', { path: workspace }));
  await fetch(`${base}/api/projects`, jsonOptions('POST', { date: '2026-07-26', brand: '媒体', name: '派生' }));
  const state = await (await fetch(`${base}/api/creator/state`)).json();
  const projectId = state.projects[0].id;
  const image = path.join(root, '画面.png');
  fs.writeFileSync(image, PNG_1PX);
  const paths = [image, ...extraFiles];
  await fetch(`${base}/api/staging/native`, jsonOptions('POST', { projectId, paths }));
  const invite = await (await fetch(`${base}/api/invites`, jsonOptions('POST', { role: 'reviewer' }))).json();
  const claim = await (await fetch(`${base}/api/pair/${invite.code}/claim`, jsonOptions('POST', { name: '媒体手机', secret: invite.secret, capabilities: { review: true } }))).json();
  const job = await (await fetch(`${base}/api/versions`, jsonOptions('POST', { projectId, deviceIds: [claim.device.id] }))).json();
  let version = null;
  for (let attempt = 0; attempt < 100 && !version; attempt += 1) {
    version = (await (await fetch(`${base}/api/creator/state`)).json()).versions.find((item) => item.label === job.label) || null;
    if (!version) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { projectId, version, token: claim.token };
}

async function waitForDerived(base, predicate, timeout = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const state = await (await fetch(`${base}/api/creator/state`)).json();
    const version = state.versions[0];
    if (version && predicate(version)) return version;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('等待派生文件超时');
}

test('R7/R14：伪 ffmpeg——缩略图与代理入队、落盘、票据服务与 Range', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const fake = writeFakeFfmpeg(root);
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100, mediaOptions: { ffmpegPath: fake, systemLookup: false } });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];

  const mov = path.join(root, '片段.mov');
  fs.writeFileSync(mov, Buffer.from('fake-quicktime-bytes'));
  const { version, token } = await setupVersion(base, root, workspace, [mov]);

  const status = await (await fetch(`${base}/api/media/status`)).json();
  assert.equal(status.available, true);
  assert.equal(status.source, 'env');

  // 等待：图片缩略图 + 视频缩略图 + MOV 代理全部就绪
  const ready = await waitForDerived(base, (item) => item.files.every((file) => file.thumbPath) && item.files.some((file) => file.proxy?.kind === 'video'));
  const imageFile = ready.files.find((file) => file.category === 'image');
  const movFile = ready.files.find((file) => file.category === 'video');
  assert.ok(fs.existsSync(imageFile.thumbPath), '图片缩略图应落盘');
  assert.equal(fs.readFileSync(movFile.thumbPath, 'utf8'), 'FAKE-DERIVED');
  assert.equal(movFile.proxyStatus, 'ready');
  assert.equal(movFile.proxy.mime, 'video/mp4');
  assert.ok(movFile.proxy.path.endsWith('.proxy.mp4'));

  // 批量票据 → 缩略图与代理服务（含 Range）
  const batch = await (await fetch(`${base}/api/tickets/batch`, jsonOptions('POST', { versionId: ready.id, fileIds: ready.files.map((file) => file.id) }, token))).json();
  assert.equal(Object.keys(batch.tickets).length, 2, '批量票据应覆盖全部文件');
  const thumbRes = await fetch(`${base}/api/versions/${ready.id}/files/${imageFile.id}/thumb?ticket=${encodeURIComponent(batch.tickets[imageFile.id])}`);
  assert.equal(thumbRes.status, 200);
  assert.equal(thumbRes.headers.get('content-type'), 'image/jpeg');
  assert.equal(await thumbRes.text(), 'FAKE-DERIVED');
  const proxyRange = await fetch(`${base}/api/versions/${ready.id}/files/${movFile.id}/proxy?ticket=${encodeURIComponent(batch.tickets[movFile.id])}`, { headers: { Range: 'bytes=0-3' } });
  assert.equal(proxyRange.status, 206, '代理应支持 Range 分段');
  assert.equal(await proxyRange.text(), 'FAKE');

  // 交付校验值始终基于原件：内容接口返回的仍是原始字节
  const original = await fetch(`${base}/api/versions/${ready.id}/files/${movFile.id}/content?ticket=${encodeURIComponent(batch.tickets[movFile.id])}`);
  assert.equal(await original.text(), 'fake-quicktime-bytes');
  assert.equal(movFile.sha256, crypto.createHash('sha256').update('fake-quicktime-bytes').digest('hex'), '快照校验值与代理无关');
});

test('R7：组件缺失时整体降级——版本、预览、交付全部不受影响', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100, mediaOptions: { ffmpegPath: null, systemLookup: false } });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  const mov = path.join(root, '无组件.mov');
  fs.writeFileSync(mov, Buffer.from('degraded'));
  const { version, token } = await setupVersion(base, root, workspace, [mov]);

  const status = await (await fetch(`${base}/api/media/status`)).json();
  assert.equal(status.available, false);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const current = (await (await fetch(`${base}/api/creator/state`)).json()).versions[0];
  for (const file of current.files) {
    assert.equal(file.thumbPath, undefined, '无组件时不应生成缩略图');
    assert.equal(file.proxyStatus, undefined, '无组件时不应标记代理任务');
  }
  const single = await (await fetch(`${base}/api/tickets`, jsonOptions('POST', { versionId: current.id, fileId: current.files[0].id }, token))).json();
  const thumb = await fetch(`${base}/api/versions/${current.id}/files/${current.files[0].id}/thumb?ticket=${encodeURIComponent(single.ticket)}`);
  assert.equal(thumb.status, 404);
  assert.equal((await thumb.json()).error.code, 'THUMB_NOT_AVAILABLE');
  const content = await fetch(`${base}/api/versions/${current.id}/files/${current.files[0].id}/content?ticket=${encodeURIComponent(single.ticket)}`);
  assert.equal(content.status, 200, '原有预览行为不回退、不报错');
});

test('R7：转码失败不影响服务，状态标记为 failed', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const fake = writeFakeFfmpeg(root);
  process.env.FAKE_FFMPEG_FAIL = '1';
  t.after(() => { delete process.env.FAKE_FFMPEG_FAIL; });
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100, mediaOptions: { ffmpegPath: fake, systemLookup: false } });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  const mov = path.join(root, '失败.mov');
  fs.writeFileSync(mov, Buffer.from('will-fail'));
  await setupVersion(base, root, workspace, [mov]);
  const failed = await waitForDerived(base, (item) => item.files.some((file) => file.proxyStatus === 'failed'));
  const movFile = failed.files.find((file) => file.category === 'video');
  assert.equal(movFile.proxyStatus, 'failed');
  assert.equal(movFile.thumbPath, undefined, '缩略图任务同样失败但不产生半成品记录');
  const ping = await fetch(`${base}/api/ping`);
  assert.equal(ping.status, 200, '转码失败不影响服务');
});

test('R7：组件下载安装——SHA-256 校验通过则安装、不匹配则拒绝', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const binaryBytes = Buffer.from('#!/bin/sh\nexit 0\n');
  const digest = crypto.createHash('sha256').update(binaryBytes).digest('hex');
  const download = http.createServer((req, res) => { res.setHeader('Content-Length', binaryBytes.length); res.end(binaryBytes); });
  await new Promise((resolve) => download.listen(0, '127.0.0.1', resolve));
  const downloadUrl = `http://127.0.0.1:${download.address().port}/ffmpeg`;
  t.after(() => new Promise((resolve) => download.close(resolve)));

  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'components.json'), JSON.stringify({ ffmpeg: { url: downloadUrl, sha256: 'deadbeef'.repeat(8) } }));
  const service = await createReviewDockServer({ configDir, port: 0, mediaOptions: { systemLookup: false, ffmpegPath: null } });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  await fetch(`${base}/api/workspace`, jsonOptions('POST', { path: workspace }));

  // 错误校验值 → 拒绝安装并清理下载
  const bad = await fetch(`${base}/api/media/install`, jsonOptions('POST'));
  assert.equal(bad.status, 500);
  assert.match((await bad.json()).error.message, /SHA-256/);
  const statusAfterBad = await (await fetch(`${base}/api/media/status`)).json();
  assert.equal(statusAfterBad.available, false);

  // 正确校验值 → 安装成功并被识别为组件来源
  fs.writeFileSync(path.join(configDir, 'components.json'), JSON.stringify({ ffmpeg: { url: downloadUrl, sha256: digest } }));
  const ok = await fetch(`${base}/api/media/install`, jsonOptions('POST'));
  assert.equal(ok.status, 200);
  const statusAfterOk = await (await fetch(`${base}/api/media/status`)).json();
  assert.equal(statusAfterOk.available, true);
  assert.equal(statusAfterOk.source, 'component');
  assert.ok(fs.existsSync(statusAfterOk.binaryPath));
});

test('R7/R14：真实 ffmpeg 冒烟——JPEG 缩略图与 H.264 代理', { skip: (() => { try { execFileSync('which', ['ffmpeg']); return false; } catch (_) { return '系统无 ffmpeg，跳过真机冒烟'; } })() }, async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100 });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  const mov = path.join(root, '真实样片.mov');
  execFileSync('ffmpeg', ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x180:rate=25', '-pix_fmt', 'yuv420p', mov], { stdio: 'ignore' });
  const { token } = await setupVersion(base, root, workspace, [mov]);
  const ready = await waitForDerived(base, (item) => item.files.every((file) => file.thumbPath) && item.files.some((file) => file.proxy?.kind === 'video'), 60000);
  const imageFile = ready.files.find((file) => file.category === 'image');
  const movFile = ready.files.find((file) => file.category === 'video');
  const thumbBytes = fs.readFileSync(imageFile.thumbPath);
  assert.equal(thumbBytes[0], 0xff);
  assert.equal(thumbBytes[1], 0xd8, '缩略图应为真实 JPEG');
  const proxyBytes = fs.readFileSync(movFile.proxy.path);
  assert.ok(proxyBytes.slice(0, 64).includes('ftyp'), '代理应为真实 MP4 容器');
  const single = await (await fetch(`${base}/api/tickets`, jsonOptions('POST', { versionId: ready.id, fileId: movFile.id }, token))).json();
  const served = await fetch(`${base}/api/versions/${ready.id}/files/${movFile.id}/proxy?ticket=${encodeURIComponent(single.ticket)}`, { headers: { Range: 'bytes=0-1023' } });
  assert.equal(served.status, 206);
});
