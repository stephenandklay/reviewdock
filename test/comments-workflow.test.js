const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createReviewDockServer } = require('../src/server/app');

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function makeDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewdock-comments-test-'));
  return { root, configDir: path.join(root, 'config'), workspace: path.join(root, 'workspace') };
}

function jsonOptions(method, body, token) {
  return { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) };
}

async function pairReviewer(base, name) {
  const invite = await (await fetch(`${base}/api/invites`, jsonOptions('POST', { role: 'reviewer' }))).json();
  return (await fetch(`${base}/api/pair/${invite.code}/claim`, jsonOptions('POST', { name, secret: invite.secret, capabilities: { review: true } }))).json();
}

async function setup(base, root, workspace, reviewerCount = 1) {
  await fetch(`${base}/api/workspace`, jsonOptions('POST', { path: workspace }));
  await fetch(`${base}/api/projects`, jsonOptions('POST', { date: '2026-07-26', brand: '评论', name: '工作流' }));
  const state = await (await fetch(`${base}/api/creator/state`)).json();
  const projectId = state.projects[0].id;
  const text = path.join(root, '文案.txt');
  const image = path.join(root, '画面.png');
  fs.writeFileSync(text, '评论工作流测试', 'utf8');
  fs.writeFileSync(image, PNG_1PX);
  await fetch(`${base}/api/staging/native`, jsonOptions('POST', { projectId, paths: [text, image] }));
  const reviewers = [];
  for (let index = 0; index < reviewerCount; index += 1) reviewers.push(await pairReviewer(base, `评论设备${index + 1}`));
  const job = await (await fetch(`${base}/api/versions`, jsonOptions('POST', { projectId, deviceIds: reviewers.map((item) => item.device.id) }))).json();
  let version = null;
  for (let attempt = 0; attempt < 100 && !version; attempt += 1) {
    const current = await (await fetch(`${base}/api/creator/state`)).json();
    version = current.versions.find((item) => item.label === job.label) || null;
    if (!version) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const textFile = version.files.find((item) => item.category === 'text');
  const imageFile = version.files.find((item) => item.category === 'image');
  return { projectId, version, textFile, imageFile, reviewers };
}

test('R13：单层回复、解决权限与创作者参与', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100 });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  const { version, textFile, reviewers } = await setup(base, root, workspace, 2);
  const [alice, bob] = reviewers;

  // 顶层评论 + 回复
  const top = await (await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: textFile.id, body: '第二行需要改' }, alice.token))).json();
  const reply = await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: textFile.id, body: '收到', parentId: top.id }, bob.token));
  assert.equal(reply.status, 201);
  const replyBody = await reply.json();
  assert.equal(replyBody.parentId, top.id);

  // 回复的回复 → 拒绝（单层）
  const nested = await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: textFile.id, body: '再回', parentId: replyBody.id }, alice.token));
  assert.equal(nested.status, 400);
  assert.equal((await nested.json()).error.code, 'REPLY_DEPTH_EXCEEDED');

  // 创作者（本机）直接回复，作者标记为“创作者”
  const creatorReply = await (await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: textFile.id, body: '已按建议修改', parentId: top.id }))).json();
  assert.equal(creatorReply.deviceName, '创作者');

  // 解决权限：他人不可标，作者可标，创作者可重开
  const byOther = await fetch(`${base}/api/comments/${top.id}/resolution`, jsonOptions('POST', { resolved: true }, bob.token));
  assert.equal(byOther.status, 403);
  const byAuthor = await (await fetch(`${base}/api/comments/${top.id}/resolution`, jsonOptions('POST', { resolved: true }, alice.token))).json();
  assert.ok(byAuthor.resolvedAt);
  assert.equal(byAuthor.resolvedBy, '评论设备1');
  const reopened = await (await fetch(`${base}/api/comments/${top.id}/resolution`, jsonOptions('POST', { resolved: false }))).json();
  assert.equal(reopened.resolvedAt, undefined);

  // 回复不可单独标记
  const resolveReply = await fetch(`${base}/api/comments/${replyBody.id}/resolution`, jsonOptions('POST', { resolved: true }, bob.token));
  assert.equal(resolveReply.status, 400);
});

test('R8：标注只允许图片、坐标归一化、旧评论兼容', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100 });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  const { version, textFile, imageFile, reviewers } = await setup(base, root, workspace);
  const token = reviewers[0].token;

  // 框选与画笔标注往返
  const rect = await (await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: imageFile.id, body: '这里偏色', annotation: { type: 'rect', x: 0.2, y: 0.3, w: 0.25, h: 0.15 } }, token))).json();
  assert.deepEqual(rect.annotation, { type: 'rect', x: 0.2, y: 0.3, w: 0.25, h: 0.15 });
  const pathComment = await (await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: imageFile.id, body: '沿这条线裁切', annotation: { type: 'path', points: [[0.1, 0.1], [0.4, 0.5], [0.8, 0.6]] } }, token))).json();
  assert.equal(pathComment.annotation.type, 'path');
  assert.equal(pathComment.annotation.points.length, 3);

  // 越界坐标被夹取到 0–1
  const clamped = await (await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: imageFile.id, body: '越界测试', annotation: { type: 'rect', x: -0.5, y: 0.2, w: 3, h: 0.4 } }, token))).json();
  assert.equal(clamped.annotation.x, 0);
  assert.equal(clamped.annotation.w, 1);

  // 非图片文件不接受标注
  const onText = await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: textFile.id, body: '文本标注', annotation: { type: 'rect', x: 0, y: 0, w: 0.5, h: 0.5 } }, token));
  assert.equal(onText.status, 400);
  assert.equal((await onText.json()).error.code, 'ANNOTATION_NOT_SUPPORTED');

  // 非法标注结构
  const invalid = await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: imageFile.id, body: '坏数据', annotation: { type: 'circle', r: 1 } }, token));
  assert.equal(invalid.status, 400);

  // 回复不带标注
  const replyWithAnnotation = await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: imageFile.id, body: '回复带标注', parentId: rect.id, annotation: { type: 'rect', x: 0, y: 0, w: 0.5, h: 0.5 } }, token));
  assert.equal(replyWithAnnotation.status, 400);

  // 无标注评论完全不受影响（向后兼容）
  const plain = await (await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: imageFile.id, body: '普通评论' }, token))).json();
  assert.equal(plain.annotation, undefined);

  // 重启后标注仍在
  await service.close();
  const reopened = await createReviewDockServer({ configDir, port: 0 });
  t.after(async () => { await reopened.close(); });
  const persisted = await (await fetch(`${reopened.urls[0]}/api/creator/state`)).json();
  const kept = persisted.comments.find((item) => item.id === rect.id);
  assert.deepEqual(kept.annotation, { type: 'rect', x: 0.2, y: 0.3, w: 0.25, h: 0.15 });
});

test('R13：配置管理令牌时创作者评论也需要桌面令牌', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const adminToken = 'comment_admin_token';
  const service = await createReviewDockServer({ configDir, port: 0, adminToken, pairRateLimit: 100 });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  const withAdmin = (method, body) => ({ method, headers: { 'Content-Type': 'application/json', 'X-ReviewDock-Admin': adminToken }, body: JSON.stringify(body) });
  await fetch(`${base}/api/workspace`, withAdmin('POST', { path: workspace }));
  await fetch(`${base}/api/projects`, withAdmin('POST', { date: '2026-07-26', brand: '令牌', name: '评论' }));
  const state = await (await fetch(`${base}/api/creator/state`)).json();
  const text = path.join(root, '样.txt');
  fs.writeFileSync(text, 'x', 'utf8');
  await fetch(`${base}/api/staging/native`, withAdmin('POST', { projectId: state.projects[0].id, paths: [text] }));
  const invite = await (await fetch(`${base}/api/invites`, withAdmin('POST', { role: 'reviewer' }))).json();
  const claim = await (await fetch(`${base}/api/pair/${invite.code}/claim`, jsonOptions('POST', { name: '设备', secret: invite.secret, capabilities: { review: true } }))).json();
  await fetch(`${base}/api/versions`, withAdmin('POST', { projectId: state.projects[0].id, deviceIds: [claim.device.id] }));
  let version = null;
  for (let attempt = 0; attempt < 100 && !version; attempt += 1) {
    version = (await (await fetch(`${base}/api/creator/state`)).json()).versions[0] || null;
    if (!version) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const noToken = await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: version.files[0].id, body: '无令牌' }));
  assert.equal(noToken.status, 403, '严格模式下本机评论也需要桌面令牌');
  const withToken = await fetch(`${base}/api/versions/${version.id}/comments`, withAdmin('POST', { fileId: version.files[0].id, body: '有令牌' }));
  assert.equal(withToken.status, 201);
  assert.equal((await withToken.json()).deviceName, '创作者');
});

test('R9：时间码评论可携带 fps，无效值静默丢弃', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100 });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  await fetch(`${base}/api/workspace`, jsonOptions('POST', { path: workspace }));
  await fetch(`${base}/api/projects`, jsonOptions('POST', { date: '2026-07-26', brand: '帧', name: 'fps' }));
  const state = await (await fetch(`${base}/api/creator/state`)).json();
  const projectId = state.projects[0].id;
  const video = path.join(root, '片段.webm');
  fs.writeFileSync(video, Buffer.from('webm-placeholder'));
  await fetch(`${base}/api/staging/native`, jsonOptions('POST', { projectId, paths: [video] }));
  const claim = await pairReviewer(base, '帧设备');
  const job = await (await fetch(`${base}/api/versions`, jsonOptions('POST', { projectId, deviceIds: [claim.device.id] }))).json();
  let version = null;
  for (let attempt = 0; attempt < 100 && !version; attempt += 1) {
    version = (await (await fetch(`${base}/api/creator/state`)).json()).versions.find((item) => item.label === job.label) || null;
    if (!version) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const fileId = version.files[0].id;

  const withFps = await (await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId, body: '第 30 帧闪烁', timecode: 1.234, fps: 29.97 }, claim.token))).json();
  assert.equal(withFps.fps, 29.97, '有效 fps 应随评论存储');
  const badFps = await (await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId, body: '坏 fps', timecode: 2, fps: 999 }, claim.token))).json();
  assert.equal(badFps.fps, undefined, '超范围 fps 应静默丢弃');
  const noTimecode = await (await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId, body: '无时间码', fps: 25 }, claim.token))).json();
  assert.equal(noTimecode.fps, undefined, '无时间码的评论不应存储 fps');
});
