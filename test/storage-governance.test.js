const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createReviewDockServer } = require('../src/server/app');

function makeDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewdock-storage-test-'));
  return { root, configDir: path.join(root, 'config'), workspace: path.join(root, 'workspace') };
}

function jsonOptions(method, body, token) {
  return { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) };
}

const NO_MEDIA = { ffmpegPath: null, systemLookup: false };

function countObjects(workspace) {
  const objectsDir = path.join(workspace, '.reviewdock', 'objects');
  if (!fs.existsSync(objectsDir)) return 0;
  let count = 0;
  for (const bucket of fs.readdirSync(objectsDir)) {
    const bucketDir = path.join(objectsDir, bucket);
    if (fs.statSync(bucketDir).isDirectory()) count += fs.readdirSync(bucketDir).length;
  }
  return count;
}

async function pairReviewer(base) {
  const invite = await (await fetch(`${base}/api/invites`, jsonOptions('POST', { role: 'reviewer' }))).json();
  return (await fetch(`${base}/api/pair/${invite.code}/claim`, jsonOptions('POST', { name: '存储设备', secret: invite.secret, capabilities: { review: true } }))).json();
}

async function createVersion(base, projectId, deviceIds, paths) {
  await fetch(`${base}/api/staging/native`, jsonOptions('POST', { projectId, paths }));
  const job = await (await fetch(`${base}/api/versions`, jsonOptions('POST', { projectId, deviceIds }))).json();
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const state = await (await fetch(`${base}/api/creator/state`)).json();
    const version = state.versions.find((item) => item.label === job.label && item.projectId === projectId);
    if (version) return version;
    const failed = (state.snapshotJobs || []).find((item) => item.id === job.jobId && item.status === 'failed');
    if (failed) throw new Error(failed.error);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('版本生成超时');
}

test('R17：相同内容跨版本与跨文件只存一份，磁盘增量约等于新文件', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100, mediaOptions: NO_MEDIA });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  await fetch(`${base}/api/workspace`, jsonOptions('POST', { path: workspace }));
  await fetch(`${base}/api/projects`, jsonOptions('POST', { date: '2026-07-26', brand: '去重', name: '对象库' }));
  const state = await (await fetch(`${base}/api/creator/state`)).json();
  const projectId = state.projects[0].id;
  const claim = await pairReviewer(base);

  const bigBytes = crypto.randomBytes(256 * 1024);
  const fileA = path.join(root, '素材A.bin');
  const fileACopy = path.join(root, '素材A副本.bin');
  const fileB = path.join(root, '素材B.bin');
  fs.writeFileSync(fileA, bigBytes);
  fs.writeFileSync(fileACopy, bigBytes); // 同内容不同文件名
  fs.writeFileSync(fileB, crypto.randomBytes(64 * 1024));

  // V01：A + A 副本 + B → 内容只有两种 → 2 个对象
  const v1 = await createVersion(base, projectId, [claim.device.id], [fileA, fileACopy, fileB]);
  assert.equal(countObjects(workspace), 2, '同版本内相同内容只存一份');
  const dupFiles = v1.files.filter((file) => file.sha256 === crypto.createHash('sha256').update(bigBytes).digest('hex'));
  assert.equal(dupFiles.length, 2);
  assert.equal(dupFiles[0].snapshotPath, dupFiles[1].snapshotPath, '相同内容指向同一对象');

  // V02：重复 A + 新文件 C → 只新增 1 个对象
  const fileC = path.join(root, '素材C.bin');
  fs.writeFileSync(fileC, crypto.randomBytes(32 * 1024));
  const objectsSizeBefore = fs.readdirSync(path.join(workspace, '.reviewdock', 'objects'), { recursive: true }).length;
  const v2 = await createVersion(base, projectId, [claim.device.id], [fileA, fileC]);
  assert.equal(countObjects(workspace), 3, '仅新增内容产生新对象');
  const v2FileA = v2.files.find((file) => file.displayName === '素材A.bin');
  const v1FileA = v1.files.find((file) => file.displayName === '素材A.bin');
  assert.equal(v2FileA.snapshotPath, v1FileA.snapshotPath, '跨版本相同内容复用同一对象');
  assert.ok((fs.statSync(v2FileA.snapshotPath).mode & 0o222) === 0, '对象保持只读不可变');

  // 预览内容与原件一致（对象路径服务正常）
  const single = await (await fetch(`${base}/api/tickets`, jsonOptions('POST', { versionId: v2.id, fileId: v2FileA.id }, claim.token))).json();
  const served = await fetch(`${base}/api/versions/${v2.id}/files/${v2FileA.id}/content?ticket=${encodeURIComponent(single.ticket)}`);
  assert.ok(crypto.timingSafeEqual(Buffer.from(await served.arrayBuffer()), bigBytes));
});

test('R17：旧目录结构首次启动自动迁移到对象库，服务与数据无损', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  // 手工构造旧结构：versions/<pid>/V01/files/文案.txt + v2 拆分状态文件
  const content = Buffer.from('旧结构迁移测试内容');
  const sha = crypto.createHash('sha256').update(content).digest('hex');
  const dataDir = path.join(workspace, '.reviewdock');
  const legacyPath = path.join(dataDir, 'versions', 'project_legacy', 'V01', 'files', '文案.txt');
  fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
  fs.writeFileSync(legacyPath, content);
  const project = { id: 'project_legacy', date: '2026-07-01', brand: '旧', name: '迁移项目', folder: path.join(workspace, 'legacy'), createdAt: '2026-07-01T00:00:00.000Z' };
  fs.mkdirSync(project.folder, { recursive: true });
  const version = { id: 'version_legacy', projectId: 'project_legacy', number: 1, label: 'V01', notes: '', status: 'in_review', assignedDeviceIds: [], createdAt: '2026-07-01T00:00:00.000Z', files: [{ id: 'file_legacy', relativePath: '文案.txt', displayName: '文案.txt', size: content.length, mime: 'text/plain', category: 'text', sha256: sha, snapshotPath: legacyPath, sourceModifiedAt: '2026-07-01T00:00:00.000Z' }] };
  const mainState = { schemaVersion: 2, settings: { activeProjectId: 'project_legacy' }, projects: [project], devices: [], invites: [], stagedFiles: [], versions: [version], deliveries: [], pendingClaims: [], securityEvents: [] };
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(mainState, null, 2));
  fs.writeFileSync(path.join(dataDir, 'comments.json'), '[]');
  fs.writeFileSync(path.join(dataDir, 'reviews.json'), '[]');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'bootstrap.json'), JSON.stringify({ workspace }));

  const service = await createReviewDockServer({ configDir, port: 0, mediaOptions: NO_MEDIA });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];

  const migrated = service.store.state.versions[0].files[0];
  assert.ok(migrated.snapshotPath.includes(`objects`), '快照路径应指向对象库');
  assert.ok(fs.existsSync(migrated.snapshotPath), '对象文件应存在');
  assert.ok(!fs.existsSync(legacyPath), '旧位置文件应已迁走');
  assert.ok(!fs.existsSync(path.join(dataDir, 'versions')), '旧版本目录应清理');
  assert.equal(service.store.state.settings.snapshotStoreVersion, 2);
  const stateRes = await (await fetch(`${base}/api/creator/state`)).json();
  assert.equal(stateRes.versions[0].files[0].sha256, sha);
  const content2 = await fetch(`${base}/api/versions/version_legacy/files/file_legacy/content`);
  assert.equal(content2.status, 200);
  assert.equal(await content2.text(), content.toString());
});

test('R18：占用统计精确、项目归档导出可在另一工作区完整还原', async (t) => {
  const first = makeDirs();
  const service = await createReviewDockServer({ configDir: first.configDir, port: 0, pairRateLimit: 100, mediaOptions: NO_MEDIA });
  t.after(async () => { await service.close(); fs.rmSync(first.root, { recursive: true, force: true }); });
  const base = service.urls[0];
  await fetch(`${base}/api/workspace`, jsonOptions('POST', { path: first.workspace }));
  await fetch(`${base}/api/projects`, jsonOptions('POST', { date: '2026-07-26', brand: '治理', name: '归档还原' }));
  const state = await (await fetch(`${base}/api/creator/state`)).json();
  const projectId = state.projects[0].id;
  const claim = await pairReviewer(base);
  const payload = crypto.randomBytes(128 * 1024);
  const source = path.join(first.root, '成片.bin');
  fs.writeFileSync(source, payload);
  const version = await createVersion(base, projectId, [claim.device.id], [source]);
  await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: version.files[0].id, body: '导出前的评论' }, claim.token));
  await fetch(`${base}/api/versions/${version.id}/reviews`, jsonOptions('POST', { fileId: version.files[0].id, status: 'approved' }, claim.token));

  // 占用统计：快照对象字节应与对象库实际大小一致
  const usage = await (await fetch(`${base}/api/storage/usage`)).json();
  assert.equal(usage.snapshots, payload.length, '快照占用应精确到字节');
  assert.ok(usage.workspaceTotal >= usage.snapshots);

  // 导出归档
  const archivePath = path.join(first.root, '项目归档.zip');
  const exported = await (await fetch(`${base}/api/projects/${projectId}/export`, jsonOptions('POST', { path: archivePath }))).json();
  assert.ok(exported.ok);
  assert.equal(exported.objects, 1);
  assert.ok(fs.existsSync(archivePath));

  // 在全新工作区导入还原
  const second = makeDirs();
  const other = await createReviewDockServer({ configDir: second.configDir, port: 0, mediaOptions: NO_MEDIA });
  t.after(async () => { await other.close(); fs.rmSync(second.root, { recursive: true, force: true }); });
  const otherBase = other.urls[0];
  await fetch(`${otherBase}/api/workspace`, jsonOptions('POST', { path: second.workspace }));
  const imported = await (await fetch(`${otherBase}/api/projects/import-archive`, jsonOptions('POST', { path: archivePath }))).json();
  assert.equal(imported.project.name, '归档还原');
  assert.equal(imported.versions, 1);
  const otherState = await (await fetch(`${otherBase}/api/creator/state`)).json();
  assert.equal(otherState.comments.length, 1, '评论应随归档还原');
  assert.equal(otherState.reviews.length, 1, '审批记录应随归档还原');
  const restoredFile = otherState.versions[0].files[0];
  assert.ok(fs.existsSync(restoredFile.snapshotPath), '对象应落入新机对象库');
  const restored = await fetch(`${otherBase}/api/versions/${otherState.versions[0].id}/files/${restoredFile.id}/content`);
  assert.ok(crypto.timingSafeEqual(Buffer.from(await restored.arrayBuffer()), payload), '还原内容逐字节一致');

  // 重复导入 → 409
  const duplicate = await fetch(`${otherBase}/api/projects/import-archive`, jsonOptions('POST', { path: archivePath }));
  assert.equal(duplicate.status, 409);
});

test('R18：删除项目回收独占对象、保留共享对象；孤儿 staged 启动时清理', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  let service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100, mediaOptions: NO_MEDIA });
  const base0 = service.urls[0];
  await fetch(`${base0}/api/workspace`, jsonOptions('POST', { path: workspace }));
  await fetch(`${base0}/api/projects`, jsonOptions('POST', { date: '2026-07-26', brand: '治理', name: '甲' }));
  await fetch(`${base0}/api/projects`, jsonOptions('POST', { date: '2026-07-26', brand: '治理', name: '乙' }));
  const state = await (await fetch(`${base0}/api/creator/state`)).json();
  const [projectA, projectB] = state.projects;
  const claim = await pairReviewer(base0);

  const shared = path.join(root, '共享素材.bin');
  const exclusive = path.join(root, '甲独占.bin');
  fs.writeFileSync(shared, crypto.randomBytes(96 * 1024));
  fs.writeFileSync(exclusive, crypto.randomBytes(48 * 1024));
  await createVersion(base0, projectA.id, [claim.device.id], [shared, exclusive]);
  await createVersion(base0, projectB.id, [claim.device.id], [shared]);
  assert.equal(countObjects(workspace), 2);

  // 释放空间预告：甲独占 = exclusive 文件大小
  const preview = await (await fetch(`${base0}/api/projects/${projectA.id}/usage`)).json();
  assert.equal(preview.exclusiveBytes, 48 * 1024, '预告应只计独占对象');

  const removed = await (await fetch(`${base0}/api/projects/${projectA.id}`, { method: 'DELETE' })).json();
  assert.equal(removed.freedBytes, 48 * 1024, '删除应回收独占对象');
  assert.equal(countObjects(workspace), 1, '共享对象保留');
  const afterDelete = await (await fetch(`${base0}/api/creator/state`)).json();
  assert.equal(afterDelete.projects.length, 1);
  assert.equal(afterDelete.versions.length, 1);

  // 孤儿 staged：暂存后删除源文件 → 重启后记录被清理
  const ghost = path.join(root, '幽灵文件.txt');
  fs.writeFileSync(ghost, '即将消失', 'utf8');
  await fetch(`${base0}/api/staging/native`, jsonOptions('POST', { projectId: projectB.id, paths: [ghost] }));
  assert.equal((await (await fetch(`${base0}/api/creator/state`)).json()).stagedFiles.length, 1);
  fs.rmSync(ghost);
  await service.close();
  service = await createReviewDockServer({ configDir, port: 0, mediaOptions: NO_MEDIA });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base1 = service.urls[0];
  assert.equal((await (await fetch(`${base1}/api/creator/state`)).json()).stagedFiles.length, 0, '孤儿 staged 记录应被清理');
});
