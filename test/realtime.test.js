const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createReviewDockServer } = require('../src/server/app');

function makeDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewdock-realtime-test-'));
  return { root, configDir: path.join(root, 'config'), workspace: path.join(root, 'workspace') };
}

function jsonOptions(method, body, token) {
  return { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) };
}

// 原生 SSE 客户端：解析事件帧并支持按条件等待
function openSse(base, route) {
  return new Promise((resolve, reject) => {
    const url = new URL(route, base);
    const request = http.get({ host: url.hostname, port: url.port, path: url.pathname + url.search, headers: { Accept: 'text/event-stream' } }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(Object.assign(new Error(`SSE ${response.statusCode}`), { status: response.statusCode }));
        return;
      }
      const events = [];
      const waiters = [];
      let buffer = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
          if (!dataLine) continue;
          try {
            events.push(JSON.parse(dataLine.slice(6)));
            for (const waiter of waiters.splice(0)) waiter();
          } catch (_) {}
        }
      });
      resolve({
        events,
        close: () => request.destroy(),
        waitFor(predicate, timeout = 5000) {
          return new Promise((resolveWait, rejectWait) => {
            let timer = null;
            const check = () => {
              const found = events.find(predicate);
              if (found) { clearTimeout(timer); resolveWait(found); return true; }
              return false;
            };
            if (check()) return;
            timer = setTimeout(() => rejectWait(new Error('等待事件超时')), timeout);
            const poke = () => { if (!check()) waiters.push(poke); };
            waiters.push(poke);
          });
        }
      });
    });
    request.on('error', reject);
  });
}

async function setupProject(base, workspace) {
  await fetch(`${base}/api/workspace`, jsonOptions('POST', { path: workspace }));
  await fetch(`${base}/api/projects`, jsonOptions('POST', { date: '2026-07-26', brand: '实时', name: '事件回归' }));
  const state = await (await fetch(`${base}/api/creator/state`)).json();
  const invite = await (await fetch(`${base}/api/invites`, jsonOptions('POST', { role: 'reviewer' }))).json();
  const claim = await (await fetch(`${base}/api/pair/${invite.code}/claim`, jsonOptions('POST', { name: '实时手机', secret: invite.secret, capabilities: { review: true } }))).json();
  return { projectId: state.projects[0].id, token: claim.token, deviceId: claim.device.id };
}

async function submitAndWait(base, projectId, deviceIds, timeout = 20000) {
  const job = await (await fetch(`${base}/api/versions`, jsonOptions('POST', { projectId, deviceIds }))).json();
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const state = await (await fetch(`${base}/api/creator/state`)).json();
    const version = state.versions.find((item) => item.projectId === projectId && item.label === job.label);
    if (version) return version;
    const failed = (state.snapshotJobs || []).find((item) => item.id === job.jobId && item.status === 'failed');
    if (failed) throw new Error(failed.error || '快照失败');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('等待版本生成超时');
}

test('R11：评论提交后管理端 2 秒内收到事件；设备端只收到相关事件', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100 });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  const { projectId, token, deviceId } = await setupProject(base, workspace);

  const sample = path.join(root, '实时样例.txt');
  fs.writeFileSync(sample, '实时事件测试', 'utf8');
  await fetch(`${base}/api/staging/native`, jsonOptions('POST', { projectId, paths: [sample] }));
  const version = await submitAndWait(base, projectId, [deviceId]);

  // 管理端（回环）与设备端（events 票据）各开一条 SSE
  const adminStream = await openSse(base, '/api/events');
  const grant = await (await fetch(`${base}/api/tickets`, jsonOptions('POST', { scope: 'events' }, token))).json();
  const deviceStream = await openSse(base, `/api/events?ticket=${encodeURIComponent(grant.ticket)}`);
  t.after(() => { adminStream.close(); deviceStream.close(); });
  await adminStream.waitFor((event) => event.type === 'hello');
  await deviceStream.waitFor((event) => event.type === 'hello');

  // 评论 → 管理端 2 秒内可见（R11 验收）
  const before = Date.now();
  await fetch(`${base}/api/versions/${version.id}/comments`, jsonOptions('POST', { fileId: version.files[0].id, body: '实时评论' }, token));
  const commentEvent = await adminStream.waitFor((event) => event.type === 'comment.created', 2000);
  assert.ok(Date.now() - before < 2000, '评论事件应在 2 秒内到达管理端');
  assert.equal(commentEvent.versionId, version.id);
  await deviceStream.waitFor((event) => event.type === 'comment.created', 2000);

  // 手输码待确认请求 → 只有管理端可见（目标过滤）
  const invite2 = await (await fetch(`${base}/api/invites`, jsonOptions('POST', { role: 'reviewer' }))).json();
  await fetch(`${base}/api/pair/${invite2.code}/claim`, jsonOptions('POST', { name: '路人设备' }));
  await adminStream.waitFor((event) => event.type === 'claim.requested', 2000);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(!deviceStream.events.some((event) => event.type === 'claim.requested'), '设备端不应收到仅管理端事件');

  // 无效票据直接 403
  await assert.rejects(openSse(base, '/api/events?ticket=bad-ticket'), (error) => error.status === 403);
});

test('R2：大文件快照期间服务保持可响应，进度事件完整，完成后校验一致', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100 });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  const { projectId, deviceId } = await setupProject(base, workspace);

  // 4 × 60MB：足以产生可观测的复制窗口
  const sources = [];
  const chunk = crypto.randomBytes(1024 * 1024);
  for (let index = 0; index < 4; index += 1) {
    const file = path.join(root, `大文件${index}.bin`);
    const handle = fs.openSync(file, 'w');
    for (let mb = 0; mb < 60; mb += 1) fs.writeSync(handle, chunk);
    fs.closeSync(handle);
    sources.push(file);
  }
  const expectedSha = (() => { const hash = crypto.createHash('sha256'); for (let mb = 0; mb < 60; mb += 1) hash.update(chunk); return hash.digest('hex'); })();
  await fetch(`${base}/api/staging/native`, jsonOptions('POST', { projectId, paths: sources }));

  const adminStream = await openSse(base, '/api/events');
  t.after(() => adminStream.close());
  const job = await (await fetch(`${base}/api/versions`, jsonOptions('POST', { projectId, deviceIds: [deviceId] }))).json();
  assert.ok(job.jobId);

  // 快照进行中并发探测：事件循环不被阻塞
  const probes = [];
  for (let index = 0; index < 6; index += 1) {
    const started = Date.now();
    const response = await fetch(`${base}/api/bootstrap`);
    assert.equal(response.status, 200);
    probes.push(Date.now() - started);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  assert.ok(Math.max(...probes) < 500, `快照期间 API 应保持可响应（实测最大 ${Math.max(...probes)}ms）`);

  const completed = await adminStream.waitFor((event) => event.type === 'snapshot.completed', 30000);
  assert.equal(completed.jobId, job.jobId);
  const progressEvents = adminStream.events.filter((event) => event.type === 'snapshot.progress');
  assert.ok(progressEvents.length >= 2, '应收到按文件推进的进度事件');
  assert.ok(progressEvents.some((event) => event.currentFile), '进度事件应包含当前文件名');

  const state = await (await fetch(`${base}/api/creator/state`)).json();
  const version = state.versions.find((item) => item.id === completed.versionId);
  assert.equal(version.files.length, 4);
  for (const file of version.files) {
    assert.equal(file.sha256, expectedSha, '流式哈希应与内容一致');
    assert.ok((fs.statSync(file.snapshotPath).mode & 0o222) === 0, '快照文件应为只读');
  }
  assert.equal(state.stagedFiles.filter((item) => item.projectId === projectId).length, 0, '成功后待审列表应清空');
});

test('R2：进行中任务可取消且无残留，同项目并发提交被拒绝', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100 });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  const { projectId, deviceId } = await setupProject(base, workspace);

  const chunk = crypto.randomBytes(1024 * 1024);
  const sources = [];
  for (let index = 0; index < 8; index += 1) {
    const file = path.join(root, `取消样本${index}.bin`);
    const handle = fs.openSync(file, 'w');
    for (let mb = 0; mb < 45; mb += 1) fs.writeSync(handle, chunk);
    fs.closeSync(handle);
    sources.push(file);
  }
  await fetch(`${base}/api/staging/native`, jsonOptions('POST', { projectId, paths: sources }));
  const stagedBefore = (await (await fetch(`${base}/api/creator/state`)).json()).stagedFiles.length;

  const adminStream = await openSse(base, '/api/events');
  t.after(() => adminStream.close());
  const job = await (await fetch(`${base}/api/versions`, jsonOptions('POST', { projectId, deviceIds: [deviceId] }))).json();

  // 同项目并发提交 → 409
  const concurrent = await fetch(`${base}/api/versions`, jsonOptions('POST', { projectId, deviceIds: [deviceId] }));
  const cancelRes = await fetch(`${base}/api/versions/jobs/${job.jobId}/cancel`, jsonOptions('POST'));

  if (cancelRes.status === 202) {
    assert.equal(concurrent.status, 409, '快照进行中不允许并发提交');
    assert.equal((await concurrent.json()).error.code, 'SNAPSHOT_IN_PROGRESS');
    await adminStream.waitFor((event) => event.type === 'snapshot.cancelled', 15000);
    const versionRoot = path.join(workspace, '.reviewdock', 'versions', projectId, job.label);
    assert.ok(!fs.existsSync(versionRoot), '取消后不应残留半成品目录');
    const state = await (await fetch(`${base}/api/creator/state`)).json();
    assert.equal(state.versions.length, 0, '取消的任务不应产生版本记录');
    assert.equal(state.stagedFiles.length, stagedBefore, '取消不应清空待审列表');
    // 取消后可立即重新提交并成功
    const retry = await submitAndWait(base, projectId, [deviceId], 40000);
    assert.equal(retry.files.length, 8);
  } else {
    // 磁盘极快导致任务在取消前完成：验证完成路径
    t.diagnostic('任务在取消前已完成，改验完成路径');
    const state = await (await fetch(`${base}/api/creator/state`)).json();
    assert.equal(state.versions.length, 1);
  }
});
