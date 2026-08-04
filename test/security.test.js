const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createReviewDockServer } = require('../src/server/app');

function makeDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewdock-security-test-'));
  return { root, configDir: path.join(root, 'config'), workspace: path.join(root, 'workspace') };
}

function jsonOptions(method, body, token) {
  return { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) };
}

// 用原生 http 发起可伪造 Host/Origin 的请求（fetch 不允许覆盖 Host）。
function rawRequest(port, { method = 'GET', route = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: route, headers, setHost: false }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('R4：DNS 重绑定与跨站表单攻击全部 403，桌面令牌链路正常', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const adminToken = 'test_admin_token_1';
  const service = await createReviewDockServer({ configDir, port: 0, adminToken });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  const port = service.port;

  // 1) DNS 重绑定：Host 是外部域名（读与写都拒绝）
  const rebindRead = await rawRequest(port, { route: '/api/creator/state', headers: { Host: 'evil.example' } });
  assert.equal(rebindRead.status, 403, 'DNS 重绑定读取应 403');
  assert.match(rebindRead.body, /HOST_NOT_ALLOWED/);
  const rebindWrite = await rawRequest(port, { method: 'POST', route: '/api/projects', headers: { Host: 'evil.example:41733', 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(rebindWrite.status, 403, 'DNS 重绑定写入应 403');

  // 2) 跨站 urlencoded 表单 POST（带外部 Origin）
  const crossSiteForm = await rawRequest(port, {
    method: 'POST', route: '/api/projects',
    headers: { Host: `127.0.0.1:${port}`, Origin: 'http://evil.example', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'date=2026-07-26&brand=x&name=y'
  });
  assert.equal(crossSiteForm.status, 403, '跨站表单应 403');
  assert.match(crossSiteForm.body, /ORIGIN_NOT_ALLOWED/);

  // 3) 回环但没有桌面令牌：写操作拒绝，读操作放行
  const noTokenWrite = await fetch(`${base}/api/workspace`, jsonOptions('POST', { path: workspace }));
  assert.equal(noTokenWrite.status, 403, '无管理令牌的写操作应 403');
  assert.equal((await noTokenWrite.json()).error.code, 'ADMIN_TOKEN_REQUIRED');
  const read = await fetch(`${base}/api/creator/state`);
  assert.equal(read.status, 200, '本机读取不要求令牌');

  // 4) 携带正确令牌：完整管理流程可用
  const withToken = (method, body) => ({ ...jsonOptions(method, body), headers: { 'Content-Type': 'application/json', 'X-ReviewDock-Admin': adminToken } });
  const workspaceRes = await fetch(`${base}/api/workspace`, withToken('POST', { path: workspace }));
  assert.equal(workspaceRes.status, 200, '带令牌的写操作应成功');
  const projectRes = await fetch(`${base}/api/projects`, withToken('POST', { date: '2026-07-26', brand: '安全', name: '令牌链路' }));
  assert.equal(projectRes.status, 201);

  // 5) 同源 Origin（本机地址）不拦截
  const sameOrigin = await rawRequest(port, {
    method: 'POST', route: '/api/projects',
    headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-ReviewDock-Admin': adminToken },
    body: JSON.stringify({ date: '2026-07-26', brand: '安全', name: '同源放行' })
  });
  assert.equal(sameOrigin.status, 201, '同源请求不应被拦截');
});

test('R4：未配置管理令牌时保持旧行为（dev/测试兼容），Host 校验仍然生效', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0 });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];

  const write = await fetch(`${base}/api/workspace`, jsonOptions('POST', { path: workspace }));
  assert.equal(write.status, 200, '兼容模式下回环写操作仍可用');
  const rebind = await rawRequest(service.port, { route: '/api/creator/state', headers: { Host: 'evil.example' } });
  assert.equal(rebind.status, 403, '兼容模式下 Host 校验依旧拦截重绑定');
});

test('R3：配对限频与错误码来源锁定', async (t) => {
  // 限频：使用合法邀请信息请求，避免错码锁定干扰
  const first = makeDirs();
  const limitedService = await createReviewDockServer({ configDir: first.configDir, port: 0, pairRateLimit: 3 });
  t.after(async () => { await limitedService.close(); fs.rmSync(first.root, { recursive: true, force: true }); });
  const limitedBase = limitedService.urls[0];
  await fetch(`${limitedBase}/api/workspace`, jsonOptions('POST', { path: first.workspace }));
  const okInvite = await (await fetch(`${limitedBase}/api/invites`, jsonOptions('POST', { role: 'reviewer' }))).json();
  for (let index = 0; index < 3; index += 1) {
    const info = await fetch(`${limitedBase}/api/pair/${okInvite.code}?s=${okInvite.secret}`);
    assert.equal(info.status, 200);
  }
  const limited = await fetch(`${limitedBase}/api/pair/${okInvite.code}?s=${okInvite.secret}`);
  assert.equal(limited.status, 429, '超过限频阈值应 429');
  assert.equal((await limited.json()).error.code, 'PAIR_RATE_LIMITED');

  // 错码锁定：连续尝试无效连接码的来源被临时锁定并告警
  const second = makeDirs();
  const lockService = await createReviewDockServer({ configDir: second.configDir, port: 0, pairRateLimit: 100 });
  t.after(async () => { await lockService.close(); fs.rmSync(second.root, { recursive: true, force: true }); });
  const lockBase = lockService.urls[0];
  await fetch(`${lockBase}/api/workspace`, jsonOptions('POST', { path: second.workspace }));
  for (let index = 0; index < 4; index += 1) {
    const miss = await fetch(`${lockBase}/api/pair/00000${index}`);
    assert.equal(miss.status, 404);
  }
  const locked = await fetch(`${lockBase}/api/pair/000009`);
  assert.equal(locked.status, 429, '第 5 次错误码应触发来源锁定');
  assert.equal((await locked.json()).error.code, 'PAIR_SOURCE_LOCKED');
  const lockState = await (await fetch(`${lockBase}/api/creator/state`)).json();
  assert.ok(lockState.securityEvents.some((event) => event.type === 'pair_bruteforce'), '应记录暴力尝试安全事件');
});

test('R3：双因子邀请与手输码待确认流', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100 });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  await fetch(`${base}/api/workspace`, jsonOptions('POST', { path: workspace }));

  // 2) 双因子：正确 code + 正确 secret 直接授权
  const invite = await (await fetch(`${base}/api/invites`, jsonOptions('POST', { role: 'reviewer' }))).json();
  assert.ok(invite.secret, '邀请应包含 URL 秘钥');
  assert.ok(invite.connectUrl.includes(`s=${invite.secret}`), '连接地址应携带秘钥');
  const good = await fetch(`${base}/api/pair/${invite.code}/claim`, jsonOptions('POST', { name: '扫码手机', secret: invite.secret, capabilities: { review: true } }));
  assert.equal(good.status, 201, '扫码（带秘钥）应立即授权');

  // 3) 错误 secret 5 次后邀请作废并产生安全事件
  const invite2 = await (await fetch(`${base}/api/invites`, jsonOptions('POST', { role: 'reviewer' }))).json();
  for (let index = 0; index < 5; index += 1) {
    const bad = await fetch(`${base}/api/pair/${invite2.code}/claim`, jsonOptions('POST', { name: '伪造设备', secret: 'wrong-secret' }));
    assert.equal(bad.status, 403);
  }
  const afterLock = await fetch(`${base}/api/pair/${invite2.code}${`?s=${invite2.secret}`}`);
  assert.equal(afterLock.status, 404, '作废后原二维码应立即失效');
  const stateAfterLock = await (await fetch(`${base}/api/creator/state`)).json();
  assert.ok(stateAfterLock.securityEvents.some((event) => event.type === 'invite_locked'), '应记录邀请锁定安全事件');

  // 4) 手输码（无 secret）进入待确认流：批准后轮询取得令牌
  const invite3 = await (await fetch(`${base}/api/invites`, jsonOptions('POST', { role: 'reviewer' }))).json();
  const pendingRes = await fetch(`${base}/api/pair/${invite3.code}/claim`, jsonOptions('POST', { name: '手输码手机', capabilities: { review: true } }));
  assert.equal(pendingRes.status, 202, '无秘钥的手输码应进入待确认');
  const { claimId } = await pendingRes.json();
  let status = await (await fetch(`${base}/api/pair/claims/${claimId}`)).json();
  assert.equal(status.status, 'pending');
  const stateWithClaim = await (await fetch(`${base}/api/creator/state`)).json();
  assert.equal(stateWithClaim.pendingClaims.length, 1, '创作者端应看到待确认请求');
  const approve = await fetch(`${base}/api/pair/claims/${claimId}/approve`, jsonOptions('POST'));
  assert.equal(approve.status, 200);
  status = await (await fetch(`${base}/api/pair/claims/${claimId}`)).json();
  assert.equal(status.status, 'approved');
  assert.ok(status.token, '批准后轮询应取得设备令牌');
  const heartbeat = await fetch(`${base}/api/devices/heartbeat`, jsonOptions('POST', undefined, status.token));
  assert.equal(heartbeat.status, 200, '批准的设备令牌应可用');
  const again = await (await fetch(`${base}/api/pair/claims/${claimId}`)).json();
  assert.equal(again.status, 'expired', '令牌只能被取走一次');

  // 5) 拒绝流
  const invite4 = await (await fetch(`${base}/api/invites`, jsonOptions('POST', { role: 'reviewer' }))).json();
  const pending2 = await (await fetch(`${base}/api/pair/${invite4.code}/claim`, jsonOptions('POST', { name: '被拒设备' }))).json();
  await fetch(`${base}/api/pair/claims/${pending2.claimId}/reject`, jsonOptions('POST'));
  const rejected = await (await fetch(`${base}/api/pair/claims/${pending2.claimId}`)).json();
  assert.equal(rejected.status, 'rejected');
});

test('R3：令牌有效期与一键撤销全部设备', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0 });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  await fetch(`${base}/api/workspace`, jsonOptions('POST', { path: workspace }));

  // TTL 设置：之后新配对的设备带过期时间
  await fetch(`${base}/api/settings`, jsonOptions('POST', { deviceTokenTtlDays: 7 }));
  const invite = await (await fetch(`${base}/api/invites`, jsonOptions('POST', { role: 'reviewer' }))).json();
  const claim = await (await fetch(`${base}/api/pair/${invite.code}/claim`, jsonOptions('POST', { name: '限期设备', secret: invite.secret }))).json();
  const device = service.store.state.devices.find((item) => item.id === claim.device.id);
  assert.ok(device.expiresAt, '开启 TTL 后新设备应带过期时间');

  // 模拟过期：直接把过期时间拨到过去
  service.store.mutate(() => { device.expiresAt = new Date(Date.now() - 1000).toISOString(); });
  const expired = await fetch(`${base}/api/devices/heartbeat`, jsonOptions('POST', undefined, claim.token));
  assert.equal(expired.status, 403);
  assert.equal((await expired.json()).error.code, 'AUTH_EXPIRED');

  // 撤销全部：所有设备下一次请求即登出
  service.store.mutate(() => { delete device.expiresAt; });
  const okAgain = await fetch(`${base}/api/devices/heartbeat`, jsonOptions('POST', undefined, claim.token));
  assert.equal(okAgain.status, 200);
  const revokeAll = await (await fetch(`${base}/api/devices/revoke-all`, jsonOptions('POST'))).json();
  assert.equal(revokeAll.revoked, 1);
  const loggedOut = await fetch(`${base}/api/devices/heartbeat`, jsonOptions('POST', undefined, claim.token));
  assert.equal(loggedOut.status, 403, '撤销全部后所有远端会话应登出');
});

test('R6：预览票据——长期令牌退出 URL，票据滑动续期且支持 Range', async (t) => {
  const { root, configDir, workspace } = makeDirs();
  const service = await createReviewDockServer({ configDir, port: 0, pairRateLimit: 100, ticketUnusedTtlMs: 400 });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = service.urls[0];
  await fetch(`${base}/api/workspace`, jsonOptions('POST', { path: workspace }));
  await fetch(`${base}/api/projects`, jsonOptions('POST', { date: '2026-07-26', brand: '安全', name: '票据回归' }));
  const state = await (await fetch(`${base}/api/creator/state`)).json();
  const projectId = state.projects[0].id;
  const sample = path.join(root, '票据样例.txt');
  fs.writeFileSync(sample, '0123456789ABCDEF', 'utf8');
  await fetch(`${base}/api/staging/native`, jsonOptions('POST', { projectId, paths: [sample] }));
  const invite = await (await fetch(`${base}/api/invites`, jsonOptions('POST', { role: 'reviewer' }))).json();
  const claim = await (await fetch(`${base}/api/pair/${invite.code}/claim`, jsonOptions('POST', { name: '票据手机', secret: invite.secret, capabilities: { review: true } }))).json();
  const job = await (await fetch(`${base}/api/versions`, jsonOptions('POST', { projectId, deviceIds: [claim.device.id] }))).json();
  assert.ok(job.jobId, '版本创建应返回任务号');
  let version = null;
  for (let attempt = 0; attempt < 100 && !version; attempt += 1) {
    const current = await (await fetch(`${base}/api/creator/state`)).json();
    version = current.versions.find((item) => item.projectId === projectId && item.label === job.label) || null;
    if (!version) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(version, '后台快照应在超时前完成');
  const fileId = version.files[0].id;
  const contentUrl = `${base}/api/versions/${version.id}/files/${fileId}/content`;

  // 1) 查询串长期令牌默认失效（设备接口层面验证）
  const queryToken = await fetch(`${base}/api/review/tasks?access_token=${encodeURIComponent(claim.token)}`);
  assert.equal(queryToken.status, 401, '默认不再接受 ?access_token= 长期令牌');
  process.env.REVIEWDOCK_COMPAT_TOKEN_QUERY = '1';
  const compatQuery = await fetch(`${base}/api/review/tasks?access_token=${encodeURIComponent(claim.token)}`);
  assert.equal(compatQuery.status, 200, '兼容开关开启时旧方式仍可用一版');
  delete process.env.REVIEWDOCK_COMPAT_TOKEN_QUERY;

  // 2) 无效与过期票据 403
  const badTicket = await fetch(`${contentUrl}?ticket=not-a-ticket`);
  assert.equal(badTicket.status, 403);
  const expired = await (await fetch(`${base}/api/tickets`, jsonOptions('POST', { versionId: version.id, fileId }, claim.token))).json();
  await new Promise((resolve) => setTimeout(resolve, 550));
  const expiredUse = await fetch(`${contentUrl}?ticket=${encodeURIComponent(expired.ticket)}`);
  assert.equal(expiredUse.status, 403, '签发后超时未使用的票据应失效');

  // 3) 正常票据：完整读取 + Range 分段 + 超过签发窗口后的滑动续期
  const good = await (await fetch(`${base}/api/tickets`, jsonOptions('POST', { versionId: version.id, fileId }, claim.token))).json();
  const full = await fetch(`${contentUrl}?ticket=${encodeURIComponent(good.ticket)}`);
  assert.equal(full.status, 200);
  assert.equal(await full.text(), '0123456789ABCDEF');
  const ranged = await fetch(`${contentUrl}?ticket=${encodeURIComponent(good.ticket)}`, { headers: { Range: 'bytes=4-7' } });
  assert.equal(ranged.status, 206, '票据应支持 Range 分段');
  assert.equal(await ranged.text(), '4567');
  assert.equal(ranged.headers.get('content-range'), 'bytes 4-7/16');
  await new Promise((resolve) => setTimeout(resolve, 550));
  const slide = await fetch(`${contentUrl}?ticket=${encodeURIComponent(good.ticket)}`, { headers: { Range: 'bytes=8-15' } });
  assert.equal(slide.status, 206, '已激活票据在使用中应滑动续期（超过签发窗口仍可用）');

  // 4) 票据不可跨文件复用；设备撤销后立即失效
  const crossFile = await fetch(`${base}/api/versions/${version.id}/files/not-exist/content?ticket=${encodeURIComponent(good.ticket)}`);
  assert.equal(crossFile.status, 403, '票据不能用于其他文件');
  await fetch(`${base}/api/devices/${claim.device.id}`, { method: 'DELETE' });
  const afterRevoke = await fetch(`${contentUrl}?ticket=${encodeURIComponent(good.ticket)}`);
  assert.equal(afterRevoke.status, 403, '设备撤销后票据应立即失效');

  // 5) 响应头收紧
  assert.equal(full.headers.get('referrer-policy'), 'no-referrer');
});
