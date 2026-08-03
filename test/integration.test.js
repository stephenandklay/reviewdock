const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const extract = require('extract-zip');
const { createReviewDockServer } = require('../src/server/app');

async function jsonRequest(base, route, options = {}) {
  const response = await fetch(`${base}${route}`, options);
  const body = (response.headers.get('content-type') || '').includes('application/json') ? await response.json() : null;
  return { response, body };
}
function jsonOptions(method, body, token) {
  return { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) };
}

// R2 之后版本创建为异步任务：等待后台快照完成并返回版本对象
async function waitForVersion(base, projectId, label, timeout = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const { body } = await jsonRequest(base, '/api/creator/state');
    const version = body.versions.find((item) => item.projectId === projectId && item.label === label);
    if (version) return version;
    const failed = (body.snapshotJobs || []).find((job) => job.projectId === projectId && job.label === label && job.status === 'failed');
    if (failed) throw new Error(`快照任务失败：${failed.error}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等待版本 ${label} 生成超时`);
}

test('完整业务流：授权、不可变版本、逐文件审批、准确交付与重启持久化', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewdock-test-'));
  const configDir = path.join(root, 'config');
  const workspace = path.join(root, 'workspace');
  const sourceDir = path.join(root, 'sources');
  fs.mkdirSync(sourceDir, { recursive: true });
  const source = path.join(sourceDir, '文案.txt');
  fs.writeFileSync(source, 'V01 审核内容\n这是不可变快照。', 'utf8');
  let service = await createReviewDockServer({ configDir, port: 0 });
  t.after(async () => { if (service) await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];

  let result = await jsonRequest(base, '/api/review/tasks');
  assert.equal(result.response.status, 401, '未授权设备不能读取审核任务');

  result = await jsonRequest(base, '/api/workspace', jsonOptions('POST', { path: workspace }));
  assert.equal(result.response.status, 200);
  assert.equal(result.body.workspace, path.resolve(workspace));

  const projectInput = { date: '2026-07-19', brand: '北岸', name: '夏季短片' };
  result = await jsonRequest(base, '/api/projects', jsonOptions('POST', projectInput));
  assert.equal(result.response.status, 201);
  const project = result.body;
  assert.ok(fs.existsSync(project.folder));
  result = await jsonRequest(base, '/api/projects', jsonOptions('POST', projectInput));
  assert.equal(result.response.status, 409);
  assert.equal(result.body.error.code, 'PROJECT_EXISTS', '同名项目不会被静默覆盖');

  result = await jsonRequest(base, '/api/invites', jsonOptions('POST', { role: 'reviewer' }));
  const reviewerInvite = result.body;
  result = await jsonRequest(base, `/api/pair/${reviewerInvite.code}/claim`, jsonOptions('POST', { name: '审核手机', secret: reviewerInvite.secret, capabilities: { review: true } }));
  assert.equal(result.response.status, 201);
  const reviewer = result.body.device; const reviewerToken = result.body.token;

  result = await jsonRequest(base, '/api/invites', jsonOptions('POST', { role: 'receiver' }));
  const receiverInvite = result.body;
  result = await jsonRequest(base, `/api/pair/${receiverInvite.code}/claim`, jsonOptions('POST', { name: '交付电脑', secret: receiverInvite.secret, capabilities: { nativeFileReceiver: true } }));
  assert.equal(result.response.status, 201);
  const receiver = result.body.device; const receiverToken = result.body.token;
  assert.equal(receiver.capabilities.receiveFiles, true);
  await jsonRequest(base, '/api/devices/heartbeat', jsonOptions('POST', {}, receiverToken));

  result = await jsonRequest(base, '/api/staging/native', jsonOptions('POST', { projectId: project.id, paths: [source] }));
  const firstStagedId = result.body[0].id;
  fs.writeFileSync(source, '选择之后发生变化', 'utf8');
  result = await jsonRequest(base, '/api/versions', jsonOptions('POST', { projectId: project.id, deviceIds: [reviewer.id], notes: '首次提审' }));
  assert.equal(result.response.status, 409);
  assert.equal(result.body.error.code, 'SOURCE_CHANGED', '选择后变化的文件不能悄悄进入版本');
  await jsonRequest(base, `/api/staging/${firstStagedId}`, { method: 'DELETE' });

  fs.writeFileSync(source, 'V01 审核内容\n这是不可变快照。', 'utf8');
  await jsonRequest(base, '/api/staging/native', jsonOptions('POST', { projectId: project.id, paths: [source] }));
  result = await jsonRequest(base, '/api/versions', jsonOptions('POST', { projectId: project.id, deviceIds: [reviewer.id], notes: '首次提审' }));
  assert.equal(result.response.status, 202, '版本创建应异步化并立即返回任务');
  assert.ok(result.body.jobId);
  assert.equal(result.body.label, 'V01');
  const version = await waitForVersion(base, project.id, 'V01');
  const file = version.files[0];
  assert.equal(version.status, 'in_review');
  assert.ok(fs.existsSync(file.snapshotPath));

  fs.writeFileSync(source, '工作文件随后已经改成 V02，但不应影响 V01。', 'utf8');
  result = await jsonRequest(base, `/api/versions/${version.id}/files/${file.id}/content?access_token=${encodeURIComponent(reviewerToken)}`);
  assert.equal(result.response.status, 200);
  assert.equal(await result.response.text(), 'V01 审核内容\n这是不可变快照。');

  result = await jsonRequest(base, '/api/review/tasks', { headers: { Authorization: `Bearer ${reviewerToken}` } });
  assert.equal(result.body.versions[0].id, version.id);
  result = await jsonRequest(base, `/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: file.id, body: '请确认第二行措辞。' }, reviewerToken));
  assert.equal(result.response.status, 201);
  assert.equal(result.body.versionId, version.id);
  assert.equal(result.body.fileId, file.id);
  result = await jsonRequest(base, `/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: file.id, body: '错误时间码', timecode: 3.2 }, reviewerToken));
  assert.equal(result.response.status, 400, '文本文件不能伪造时间码评论');

  result = await jsonRequest(base, '/api/deliveries', jsonOptions('POST', { versionId: version.id, deviceId: receiver.id }));
  assert.equal(result.response.status, 409);
  assert.equal(result.body.error.code, 'VERSION_NOT_APPROVED', '未通过版本不能正式交付');

  result = await jsonRequest(base, `/api/versions/${version.id}/reviews`, jsonOptions('POST', { fileId: file.id, status: 'approved' }, reviewerToken));
  assert.equal(result.response.status, 201);
  assert.equal(result.body.versionStatus, 'approved');

  result = await jsonRequest(base, '/api/deliveries', jsonOptions('POST', { versionId: version.id, deviceId: receiver.id }));
  assert.equal(result.response.status, 201);
  const delivery = result.body;
  assert.equal(delivery.status, 'ready');
  assert.ok(delivery.archiveSha256);

  result = await jsonRequest(base, `/api/receiver/deliveries/${delivery.id}/archive`, { headers: { Authorization: `Bearer ${receiverToken}` } });
  assert.equal(result.response.status, 200);
  const archiveBytes = Buffer.from(await result.response.arrayBuffer());
  assert.equal(crypto.createHash('sha256').update(archiveBytes).digest('hex'), delivery.archiveSha256);
  const archiveFile = path.join(root, 'delivery.zip'); const extracted = path.join(root, 'extracted');
  fs.writeFileSync(archiveFile, archiveBytes); await extract(archiveFile, { dir: extracted });
  assert.equal(fs.readFileSync(path.join(extracted, file.relativePath), 'utf8'), 'V01 审核内容\n这是不可变快照。', '正式交付内容必须等于批准快照');
  const manifest = JSON.parse(fs.readFileSync(path.join(extracted, '交付清单.json'), 'utf8'));
  assert.equal(manifest.version, 'V01'); assert.equal(manifest.files[0].sha256, file.sha256);

  result = await jsonRequest(base, `/api/receiver/deliveries/${delivery.id}/complete`, jsonOptions('POST', { sha256: 'bad', savedPath: 'X' }, receiverToken));
  assert.equal(result.response.status, 409);
  result = await jsonRequest(base, `/api/receiver/deliveries/${delivery.id}/archive`, { headers: { Authorization: `Bearer ${receiverToken}` } });
  assert.equal(result.response.status, 200, '校验失败后仍可重新接收');
  result = await jsonRequest(base, `/api/receiver/deliveries/${delivery.id}/complete`, jsonOptions('POST', { sha256: delivery.archiveSha256, savedPath: 'D:\\正式交付\\夏季短片_V01' }, receiverToken));
  assert.equal(result.response.status, 200); assert.equal(result.body.status, 'completed');

  await service.close(); service = null;
  service = await createReviewDockServer({ configDir, port: 0 });
  result = await jsonRequest(service.urls[0], '/api/creator/state');
  assert.equal(result.body.projects.length, 1);
  assert.equal(result.body.versions[0].status, 'approved');
  assert.equal(result.body.comments.length, 1);
  assert.equal(result.body.deliveries[0].status, 'completed', '重启后项目、版本、评论、审批和交付记录仍存在');
});
