const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createReviewDockServer } = require('../src/server/app');

function makeDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewdock-jbatch-test-'));
  return { root, configDir: path.join(root, 'config'), workspace: path.join(root, 'workspace') };
}

function jsonOptions(method, body, token) {
  return { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) };
}

const NO_MEDIA = { ffmpegPath: null, systemLookup: false };

// 探测容器是否支持多播回环（不支持则跳过发现用例）
function multicastAvailable() {
  return new Promise((resolve) => {
    try {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      const timer = setTimeout(() => { try { socket.close(); } catch (_) {} resolve(false); }, 1500);
      socket.on('error', () => { clearTimeout(timer); resolve(false); });
      socket.on('message', () => { clearTimeout(timer); try { socket.close(); } catch (_) {} resolve(true); });
      socket.bind(41798, () => {
        try {
          socket.addMembership('239.255.77.42');
          socket.setMulticastLoopback(true);
          const probe = Buffer.from('ping');
          socket.send(probe, 0, probe.length, 41798, '239.255.77.42');
        } catch (_) { clearTimeout(timer); resolve(false); }
      });
    } catch (_) { resolve(false); }
  });
}

test('R20：两个实例互相自动发现；关闭广播后从列表消失', async (t) => {
  if (!(await multicastAvailable())) { t.skip('当前环境不支持 UDP 多播回环'); return; }
  const first = makeDirs();
  const second = makeDirs();
  const fast = { beatMs: 250, staleMs: 1200 };
  const serverA = await createReviewDockServer({ configDir: first.configDir, port: 0, mediaOptions: NO_MEDIA, discoveryOptions: fast });
  const serverB = await createReviewDockServer({ configDir: second.configDir, port: 0, mediaOptions: NO_MEDIA, discoveryOptions: fast });
  t.after(async () => { await serverA.close(); await serverB.close(); fs.rmSync(first.root, { recursive: true, force: true }); fs.rmSync(second.root, { recursive: true, force: true }); });
  await fetch(`${serverA.urls[0]}/api/workspace`, jsonOptions('POST', { path: first.workspace }));
  await fetch(`${serverB.urls[0]}/api/workspace`, jsonOptions('POST', { path: second.workspace }));

  // B 应在数秒内发现 A（验收：10 秒内互相发现）
  let peers = [];
  const started = Date.now();
  while (Date.now() - started < 8000) {
    const result = await (await fetch(`${serverB.urls[0]}/api/discovery/peers`)).json();
    peers = result.peers;
    if (peers.some((peer) => peer.port === serverA.port)) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.ok(peers.some((peer) => peer.port === serverA.port), 'B 应自动发现 A');
  const aFromB = peers.find((peer) => peer.port === serverA.port);
  assert.ok(aFromB.urls.length > 0, '发现条目应携带连接地址');
  const mutual = await (await fetch(`${serverA.urls[0]}/api/discovery/peers`)).json();
  assert.ok(mutual.peers.some((peer) => peer.port === serverB.port), 'A 也应发现 B（互相发现）');

  // 关闭 A 的广播 → A 在 B 的列表中按新鲜度过期消失
  await fetch(`${serverA.urls[0]}/api/settings`, jsonOptions('POST', { discoveryEnabled: false }));
  const disabledAt = Date.now();
  let gone = false;
  while (Date.now() - disabledAt < 5000) {
    const result = await (await fetch(`${serverB.urls[0]}/api/discovery/peers`)).json();
    if (!result.peers.some((peer) => peer.port === serverA.port)) { gone = true; break; }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.ok(gone, '关闭广播后应无法再被发现');
  const aStatus = await (await fetch(`${serverA.urls[0]}/api/discovery/peers`)).json();
  assert.equal(aStatus.enabled, false);
});

test('R19：审核报告 HTML/CSV 完整且校验值与交付记录一致', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100, mediaOptions: NO_MEDIA, discovery: false });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  await fetch(`${base}/api/workspace`, jsonOptions('POST', { path: workspace }));
  await fetch(`${base}/api/projects`, jsonOptions('POST', { date: '2026-07-26', brand: '报告', name: '证据链' }));
  const state = await (await fetch(`${base}/api/creator/state`)).json();
  const projectId = state.projects[0].id;

  const image = path.join(root, '画面.png');
  fs.writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  const video = path.join(root, '片段.webm');
  fs.writeFileSync(video, crypto.randomBytes(4096));
  await fetch(`${base}/api/staging/native`, jsonOptions('POST', { projectId, paths: [image, video] }));

  const invite = await (await fetch(`${base}/api/invites`, jsonOptions('POST', { role: 'reviewer' }))).json();
  const reviewer = await (await fetch(`${base}/api/pair/${invite.code}/claim`, jsonOptions('POST', { name: '报告审核机', secret: invite.secret, capabilities: { review: true } }))).json();
  const receiverInvite = await (await fetch(`${base}/api/invites`, jsonOptions('POST', { role: 'receiver' }))).json();
  const receiver = await (await fetch(`${base}/api/pair/${receiverInvite.code}/claim`, jsonOptions('POST', { name: '报告接收机', secret: receiverInvite.secret, capabilities: { nativeFileReceiver: true } }))).json();

  const job = await (await fetch(`${base}/api/versions`, jsonOptions('POST', { projectId, deviceIds: [reviewer.device.id] }))).json();
  let version = null;
  for (let attempt = 0; attempt < 100 && !version; attempt += 1) {
    version = (await (await fetch(`${base}/api/creator/state`)).json()).versions.find((item) => item.label === job.label) || null;
    if (!version) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const imageFile = version.files.find((file) => file.category === 'image');
  const videoFile = version.files.find((file) => file.category === 'video');

  // 时间码 + fps 评论、标注评论、回复、逐文件审批、完成交付
  await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: videoFile.id, body: '第 36 帧闪烁', timecode: 1.5, fps: 24 }, reviewer.token));
  const annotated = await (await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: imageFile.id, body: '构图偏右', annotation: { type: 'rect', x: 0.2, y: 0.2, w: 0.4, h: 0.3 } }, reviewer.token))).json();
  await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: imageFile.id, body: '已调整构图', parentId: annotated.id }));
  for (const file of version.files) await fetch(`${base}/api/versions/${version.id}/reviews`, jsonOptions('POST', { fileId: file.id, status: 'approved' }, reviewer.token));
  await fetch(`${base}/api/devices/heartbeat`, jsonOptions('POST', undefined, receiver.token));
  const delivery = await (await fetch(`${base}/api/deliveries`, jsonOptions('POST', { versionId: version.id, deviceId: receiver.device.id }))).json();
  await fetch(`${base}/api/receiver/deliveries/${delivery.id}/complete`, jsonOptions('POST', { sha256: delivery.archiveSha256, savedPath: 'D:/收件/证据链_V01' }, receiver.token));

  // HTML 报告
  const htmlRes = await fetch(`${base}/api/versions/${version.id}/report?format=html`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-disposition'), /attachment/);
  const html = await htmlRes.text();
  for (const expected of ['证据链', 'V01', imageFile.sha256, videoFile.sha256, '报告审核机', '通过', '第 36 帧闪烁', '00:00:01:12', '构图偏右', '<svg class="annotation"', '已调整构图', '报告接收机', delivery.archiveSha256, 'D:/收件/证据链_V01']) {
    assert.ok(html.includes(expected), `HTML 报告应包含：${expected}`);
  }
  // 校验值与交付清单一致：报告中的文件 SHA-256 与快照记录一致（交付清单来自同一来源）
  const record = (await (await fetch(`${base}/api/creator/state`)).json()).deliveries[0];
  assert.ok(html.includes(record.archiveSha256), '报告交付包校验值应与交付记录一致');

  // CSV 报告
  const csvRes = await fetch(`${base}/api/versions/${version.id}/report?format=csv`);
  const csvBytes = Buffer.from(await csvRes.arrayBuffer());
  assert.deepEqual([...csvBytes.slice(0, 3)], [0xef, 0xbb, 0xbf], 'CSV 应带 BOM 便于 Excel 打开');
  const csv = csvBytes.toString('utf8');
  assert.ok(csv.includes('审批') && csv.includes(imageFile.sha256), 'CSV 应含审批行与校验值');
  assert.ok(csv.includes('第 36 帧闪烁') && csv.includes('00:00:01:12'), 'CSV 应含评论与帧时间码');
  assert.ok(csv.includes(delivery.archiveSha256), 'CSV 应含交付校验值');
});
