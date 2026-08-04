const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createReviewDockServer } = require('../src/server/app');

function makeDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewdock-store-test-'));
  return { root, configDir: path.join(root, 'config'), workspace: path.join(root, 'workspace') };
}

function jsonOptions(method, body, token) {
  return { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) };
}

function writeLegacyState(configDir, workspace, state) {
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'bootstrap.json'), JSON.stringify({ workspace }), 'utf8');
  const dataDir = path.join(workspace, '.reviewdock');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(state, null, 2), 'utf8');
}

const LEGACY_STATE = () => ({
  schemaVersion: 1,
  settings: { activeProjectId: 'project_a' },
  projects: [{ id: 'project_a', date: '2026-07-01', brand: '品牌', name: '旧版项目', folder: '/tmp/legacy', createdAt: '2026-07-01T00:00:00.000Z' }],
  devices: [],
  invites: [],
  stagedFiles: [],
  versions: [],
  comments: [
    { id: 'comment_1', versionId: 'version_a', fileId: 'file_a', deviceId: 'device_a', deviceName: '旧手机', body: '第一条历史评论', timecode: null, createdAt: '2026-07-01T01:00:00.000Z' },
    { id: 'comment_2', versionId: 'version_a', fileId: 'file_a', deviceId: 'device_a', deviceName: '旧手机', body: '第二条历史评论', timecode: 3.5, createdAt: '2026-07-01T02:00:00.000Z' }
  ],
  reviews: [{ id: 'review_1', versionId: 'version_a', fileId: 'file_a', deviceId: 'device_a', deviceName: '旧手机', status: 'approved', note: '', createdAt: '2026-07-01T03:00:00.000Z' }],
  deliveries: []
});

test('v1 状态首次启动自动迁移到 v2，原文件保留 .bak 备份', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  writeLegacyState(configDir, workspace, LEGACY_STATE());
  const service = await createReviewDockServer({ configDir, port: 0 });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const dataDir = path.join(workspace, '.reviewdock');
  const main = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  assert.equal(main.schemaVersion, 2, '主文件应升级到 schemaVersion 2');
  assert.equal(main.comments, undefined, '主文件不应再包含 comments');
  assert.equal(main.reviews, undefined, '主文件不应再包含 reviews');
  const backup = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.v1.bak'), 'utf8'));
  assert.equal(backup.schemaVersion, 1, '备份应是迁移前的旧文件');
  assert.equal(backup.comments.length, 2);
  const comments = JSON.parse(fs.readFileSync(path.join(dataDir, 'comments.json'), 'utf8'));
  const reviews = JSON.parse(fs.readFileSync(path.join(dataDir, 'reviews.json'), 'utf8'));
  assert.equal(comments.length, 2);
  assert.equal(reviews.length, 1);

  const state = await (await fetch(`${service.urls[0]}/api/creator/state`)).json();
  assert.equal(state.comments.length, 2, '迁移后评论仍可通过 API 读取');
  assert.equal(state.comments[0].body, '第一条历史评论');
  assert.equal(state.reviews.length, 1);
  assert.equal(state.projects[0].name, '旧版项目');
});

test('拆分文件缺失时从 .bak 自愈恢复评论与审批', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  writeLegacyState(configDir, workspace, LEGACY_STATE());
  const first = await createReviewDockServer({ configDir, port: 0 });
  await first.close();
  const dataDir = path.join(workspace, '.reviewdock');
  fs.rmSync(path.join(dataDir, 'comments.json'));
  fs.rmSync(path.join(dataDir, 'reviews.json'));
  const service = await createReviewDockServer({ configDir, port: 0 });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const state = await (await fetch(`${service.urls[0]}/api/creator/state`)).json();
  assert.equal(state.comments.length, 2, '评论应从备份恢复');
  assert.equal(state.reviews.length, 1, '审批应从备份恢复');
});

test('高频心跳只批量回写主文件，频率受控', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0, storeOptions: { heartbeatFlushMs: 250 } });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  await fetch(`${base}/api/workspace`, jsonOptions('POST', { path: workspace }));

  const invite = await (await fetch(`${base}/api/invites`, jsonOptions('POST', { role: 'reviewer' }))).json();
  const claim = await (await fetch(`${base}/api/pair/${invite.code}/claim`, jsonOptions('POST', { name: '节流测试机', secret: invite.secret }))).json();
  await new Promise((resolve) => setTimeout(resolve, 300));

  const before = { ...service.store.stats.writes };
  for (let round = 0; round < 6; round += 1) {
    await Promise.all(Array.from({ length: 5 }, () => fetch(`${base}/api/devices/heartbeat`, jsonOptions('POST', undefined, claim.token))));
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await new Promise((resolve) => setTimeout(resolve, 350));
  const after = { ...service.store.stats.writes };
  const stateWrites = after.state - before.state;
  assert.ok(stateWrites >= 1 && stateWrites <= 4, `30 次心跳在 ~600ms 内应合并为少量主文件写入，实际 ${stateWrites} 次`);
  assert.equal(after.comments, before.comments, '心跳不应触发评论文件写入');
  assert.equal(after.reviews, before.reviews, '心跳不应触发审批文件写入');
});

test('业务写入防抖合并，关闭时强制刷盘不丢数据', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  let service = await createReviewDockServer({ configDir, port: 0, storeOptions: { flushDelayMs: 120 } });
  const base = service.urls[0];
  await fetch(`${base}/api/workspace`, jsonOptions('POST', { path: workspace }));
  await new Promise((resolve) => setTimeout(resolve, 200));

  const before = { ...service.store.stats.writes };
  for (let index = 0; index < 50; index += 1) {
    service.store.mutate((state) => state.comments.push({ id: `comment_burst_${index}`, versionId: 'v', fileId: 'f', deviceId: 'd', deviceName: '压测', body: `第 ${index} 条`, timecode: null, createdAt: new Date().toISOString() }));
  }
  await new Promise((resolve) => setTimeout(resolve, 250));
  const flushed = service.store.stats.writes.comments - before.comments;
  assert.ok(flushed >= 1 && flushed <= 3, `50 次连续写入应合并为极少量落盘，实际 ${flushed} 次`);

  service.store.mutate((state) => state.comments.push({ id: 'comment_last_minute', versionId: 'v', fileId: 'f', deviceId: 'd', deviceName: '压测', body: '关闭前最后一条', timecode: null, createdAt: new Date().toISOString() }));
  await service.close();

  service = await createReviewDockServer({ configDir, port: 0 });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const state = await (await fetch(`${service.urls[0]}/api/creator/state`)).json();
  assert.equal(state.comments.length, 51, '重启后 50 条合并写入与关闭前未刷盘的 1 条都应存在');
  assert.ok(state.comments.some((item) => item.id === 'comment_last_minute'));
});
