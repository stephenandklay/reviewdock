const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const extract = require('extract-zip');
const { createReviewDockServer } = require('../src/server/app');
const { downloadArchive } = require('../desktop/receive');

function makeDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewdock-delivery-test-'));
  return { root, configDir: path.join(root, 'config'), workspace: path.join(root, 'workspace') };
}

function jsonOptions(method, body, token) {
  return { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) };
}

async function pairDevice(base, role, capabilities) {
  const invite = await (await fetch(`${base}/api/invites`, jsonOptions('POST', { role }))).json();
  return (await fetch(`${base}/api/pair/${invite.code}/claim`, jsonOptions('POST', { name: `${role}-设备`, secret: invite.secret, capabilities }))).json();
}

// 完整跑到「交付就绪」：工作区 → 项目 → 暂存 → 审核通过 → 交付
async function setupReadyDelivery(base, root, workspace, sourceFiles) {
  await fetch(`${base}/api/workspace`, jsonOptions('POST', { path: workspace }));
  await fetch(`${base}/api/projects`, jsonOptions('POST', { date: '2026-07-26', brand: '韧性', name: '交付' }));
  const state = await (await fetch(`${base}/api/creator/state`)).json();
  const projectId = state.projects[0].id;
  await fetch(`${base}/api/staging/native`, jsonOptions('POST', { projectId, paths: sourceFiles }));
  const reviewer = await pairDevice(base, 'reviewer', { review: true });
  const receiver = await pairDevice(base, 'receiver', { nativeFileReceiver: true });
  const job = await (await fetch(`${base}/api/versions`, jsonOptions('POST', { projectId, deviceIds: [reviewer.device.id] }))).json();
  let version = null;
  for (let attempt = 0; attempt < 100 && !version; attempt += 1) {
    version = (await (await fetch(`${base}/api/creator/state`)).json()).versions.find((item) => item.label === job.label) || null;
    if (!version) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  for (const file of version.files) {
    await fetch(`${base}/api/versions/${version.id}/reviews`, jsonOptions('POST', { fileId: file.id, status: 'approved' }, reviewer.token));
  }
  await fetch(`${base}/api/devices/heartbeat`, jsonOptions('POST', undefined, receiver.token));
  const deliveryRes = await fetch(`${base}/api/deliveries`, jsonOptions('POST', { versionId: version.id, deviceId: receiver.device.id }));
  assert.equal(deliveryRes.status, 201);
  const delivery = await deliveryRes.json();
  return { projectId, version, delivery, receiver };
}

// 在传输约 half 处切断流的 fetch 包装，模拟弱网中断
function truncatingFetch(cutBytes) {
  return async (url, options) => {
    const response = await fetch(url, options);
    const reader = response.body.getReader();
    let sent = 0;
    const body = new ReadableStream({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) { controller.close(); return; }
        if (sent + value.length > cutBytes) {
          const slice = value.slice(0, Math.max(0, cutBytes - sent));
          if (slice.length) controller.enqueue(slice);
          controller.error(new Error('模拟网络中断'));
          reader.cancel().catch(() => {});
          return;
        }
        sent += value.length;
        controller.enqueue(value);
      }
    });
    return new Response(body, { status: response.status, headers: response.headers });
  };
}

test('R15：下载中断后从断点续传，最终整包校验通过', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100, mediaOptions: { ffmpegPath: null, systemLookup: false } });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];

  // 1MB 随机内容，保证归档体积可观、断点位置有意义
  const payload = crypto.randomBytes(1024 * 1024);
  const sourceFile = path.join(root, '成片.bin');
  fs.writeFileSync(sourceFile, payload);
  const { delivery, receiver } = await setupReadyDelivery(base, root, workspace, [sourceFile]);
  const url = `${base}/api/receiver/deliveries/${delivery.id}/archive`;
  const partPath = path.join(root, '交付包.zip.part');

  // 第一次：约 50% 处中断 → 保留 .part
  const cut = Math.floor(delivery.archiveSize / 2);
  await assert.rejects(downloadArchive({ url, token: receiver.token, partPath, expectedSha256: delivery.archiveSha256, expectedSize: delivery.archiveSize, fetchImpl: truncatingFetch(cut) }));
  assert.ok(fs.existsSync(partPath), '中断后应保留临时文件');
  const partial = fs.statSync(partPath).size;
  assert.ok(partial > 0 && partial < delivery.archiveSize, `断点大小应在中间（${partial}/${delivery.archiveSize}）`);

  // 第二次：真实 fetch 从断点继续 → 校验通过
  const progress = [];
  const result = await downloadArchive({ url, token: receiver.token, partPath, expectedSha256: delivery.archiveSha256, expectedSize: delivery.archiveSize, onProgress: (p) => progress.push(p) });
  assert.equal(result.resumedFrom, partial, '应从断点字节继续');
  assert.equal(result.sha256, delivery.archiveSha256, '整包 SHA-256 校验语义不变');
  assert.equal(result.bytes, delivery.archiveSize);
  assert.ok(progress.every((p) => p.resumedFrom === partial), '进度应携带续传起点');

  // 解压并核对内容与原件一致
  const archivePath = path.join(root, '交付包.zip');
  fs.renameSync(partPath, archivePath);
  const outDir = path.join(root, '展开');
  await extract(archivePath, { dir: outDir });
  assert.ok(crypto.timingSafeEqual(fs.readFileSync(path.join(outDir, '成片.bin')), payload), '展开内容与原件逐字节一致');

  // 服务端不支持续传时的兜底：剥掉 Range → 200 → 自动从零完整重下
  fs.writeFileSync(partPath, payload.slice(0, 1000));
  const stripRange = (input, options) => fetch(input, { ...options, headers: { Authorization: options.headers.Authorization } });
  const fallback = await downloadArchive({ url, token: receiver.token, partPath, expectedSha256: delivery.archiveSha256, expectedSize: delivery.archiveSize, fetchImpl: stripRange });
  assert.equal(fallback.resumedFrom, 0, '无 Range 支持时应完整重下');
  assert.equal(fallback.sha256, delivery.archiveSha256);
  fs.rmSync(partPath, { force: true });

  // 校验失败：删除临时文件，不产生脏数据
  await assert.rejects(
    downloadArchive({ url, token: receiver.token, partPath, expectedSha256: 'f'.repeat(64), expectedSize: delivery.archiveSize }),
    (error) => error.checksumMismatch === true
  );
  assert.ok(!fs.existsSync(partPath), '校验失败应删除临时文件');
});

test('R16：已压缩媒体 store、文本 deflate；打包体积符合预期', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100, mediaOptions: { ffmpegPath: null, systemLookup: false } });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];

  // 1MB 高度可压缩的“视频”与 200KB 可压缩文本：若视频被 deflate，体积会骤降；store 则保持原大小
  const videoBytes = Buffer.alloc(1024 * 1024, 7);
  const textBytes = Buffer.alloc(200 * 1024, 65);
  const mp4 = path.join(root, '样片.mp4');
  const txt = path.join(root, '说明.txt');
  fs.writeFileSync(mp4, videoBytes);
  fs.writeFileSync(txt, textBytes);
  const { delivery } = await setupReadyDelivery(base, root, workspace, [mp4, txt]);

  assert.ok(delivery.archiveSize >= videoBytes.length, `视频应按 store 打包（归档 ${delivery.archiveSize} ≥ ${videoBytes.length}）`);
  assert.ok(delivery.archiveSize < videoBytes.length + 60 * 1024, `文本应被压缩（归档 ${delivery.archiveSize} 应远小于 ${videoBytes.length + textBytes.length}）`);
});

test('R16：交付完成超过保留期自动清理归档，记录与校验值保留；未完成不清理', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100, deliverySweepMs: 150, mediaOptions: { ffmpegPath: null, systemLookup: false } });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  const sourceFile = path.join(root, '交付物.txt');
  fs.writeFileSync(sourceFile, '清理策略测试', 'utf8');
  const { delivery, receiver } = await setupReadyDelivery(base, root, workspace, [sourceFile]);

  const archivePath = service.store.state.deliveries[0].archivePath;
  assert.ok(fs.existsSync(archivePath));

  // 保留期设为极小值；此时交付仍是 ready（未完成）→ 不清理
  await fetch(`${base}/api/settings`, jsonOptions('POST', { deliveryRetentionDays: 1e-7 }));
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.ok(fs.existsSync(archivePath), '未完成的交付不清理');

  // 完成交付 → 超过保留期 → 归档被清理，记录与校验值保留
  await fetch(`${base}/api/receiver/deliveries/${delivery.id}/complete`, jsonOptions('POST', { sha256: delivery.archiveSha256, savedPath: '/tmp/收到' }, receiver.token));
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.ok(!fs.existsSync(archivePath), '超过保留期的归档包应被清理');
  const state = await (await fetch(`${base}/api/creator/state`)).json();
  const record = state.deliveries[0];
  assert.ok(record.archiveCleanedAt, '清理时间应记录在案');
  assert.equal(record.archiveSha256, delivery.archiveSha256, '校验值仍完整可查');
  assert.equal(record.status, 'completed');
});
