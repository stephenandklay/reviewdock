// R1 验收基准：状态含 5000 条评论时的 API P95 延迟，以及 10 台设备心跳下的落盘频率。
// 用法：node scripts/bench-state.js [--heartbeat-window-ms 60000]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createReviewDockServer } = require('../src/server/app');

const heartbeatWindowMs = Number(process.argv.includes('--heartbeat-window-ms')
  ? process.argv[process.argv.indexOf('--heartbeat-window-ms') + 1]
  : 60000);

function percentile(samples, p) {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function timed(fn, rounds) {
  const samples = [];
  for (let index = 0; index < rounds; index += 1) {
    const started = process.hrtime.bigint();
    await fn(index);
    samples.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  return { p50: percentile(samples, 50), p95: percentile(samples, 95), max: percentile(samples, 100) };
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewdock-bench-'));
  const configDir = path.join(root, 'config');
  const workspace = path.join(root, 'workspace');
  const service = await createReviewDockServer({ configDir, port: 0 });
  const base = service.urls[0];
  const json = (method, body, token) => ({ method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });

  try {
    await fetch(`${base}/api/workspace`, json('POST', { path: workspace }));
    await fetch(`${base}/api/projects`, json('POST', { date: '2026-07-26', brand: '基准', name: '性能测试' }));

    // 配对 10 台审核设备
    const tokens = [];
    for (let index = 0; index < 10; index += 1) {
      const invite = await (await fetch(`${base}/api/invites`, json('POST', { role: 'reviewer' }))).json();
      const claim = await (await fetch(`${base}/api/pair/${invite.code}/claim`, json('POST', { name: `压测设备 ${index + 1}`, secret: invite.secret }))).json();
      tokens.push(claim.token);
    }

    // 构造一个含 1 个文件的版本，并直接注入 5000 条评论
    const sample = path.join(root, '样片说明.txt');
    fs.writeFileSync(sample, '基准测试文件', 'utf8');
    const state = await (await fetch(`${base}/api/creator/state`)).json();
    const projectId = state.projects[0].id;
    await fetch(`${base}/api/staging/native`, json('POST', { projectId, paths: [sample] }));
    const deviceIds = state.devices.length ? state.devices.map((d) => d.id) : (await (await fetch(`${base}/api/creator/state`)).json()).devices.map((d) => d.id);
    const submitted = await (await fetch(`${base}/api/versions`, json('POST', { projectId, deviceIds }))).json();
    let version = null;
    while (!version) {
      const current = await (await fetch(`${base}/api/creator/state`)).json();
      version = current.versions.find((item) => item.label === submitted.label) || null;
      if (!version) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const fileId = version.files[0].id;
    service.store.mutate((current) => {
      for (let index = 0; index < 5000; index += 1) {
        current.comments.push({ id: `comment_seed_${index}`, versionId: version.id, fileId, deviceId: current.devices[index % current.devices.length].id, deviceName: `压测设备 ${(index % 10) + 1}`, body: `第 ${index + 1} 条基准评论，用于放大状态体积。`, timecode: index % 2 ? index / 10 : null, createdAt: new Date().toISOString() });
      }
    });
    service.store.persist();

    // 各关键 API 的延迟（本机回环）
    const latency = {
      'GET /api/creator/state': await timed(() => fetch(`${base}/api/creator/state`).then((r) => r.json()), 120),
      'GET /api/review/tasks': await timed((i) => fetch(`${base}/api/review/tasks`, json('GET', undefined, tokens[i % tokens.length])).then((r) => r.json()), 120),
      'POST comment': await timed((i) => fetch(`${base}/api/versions/${version.id}/comments`, json('POST', { fileId, body: `延迟采样评论 ${i}` }, tokens[i % tokens.length])).then((r) => r.json()), 100),
      'POST heartbeat': await timed((i) => fetch(`${base}/api/devices/heartbeat`, json('POST', undefined, tokens[i % tokens.length])).then((r) => r.json()), 200)
    };

    // 心跳落盘频率：10 台设备按真实节奏（5 秒/次）心跳一个完整窗口
    await new Promise((resolve) => setTimeout(resolve, 300));
    const before = { ...service.store.stats.writes };
    const windowStart = Date.now();
    while (Date.now() - windowStart < heartbeatWindowMs) {
      await Promise.all(tokens.map((token) => fetch(`${base}/api/devices/heartbeat`, json('POST', undefined, token))));
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    const after = { ...service.store.stats.writes };
    const minutes = heartbeatWindowMs / 60000;

    const report = {
      commentCount: 5001 + 100,
      latencyMs: Object.fromEntries(Object.entries(latency).map(([k, v]) => [k, { p50: +v.p50.toFixed(2), p95: +v.p95.toFixed(2), max: +v.max.toFixed(2) }])),
      heartbeatWindowMinutes: +minutes.toFixed(2),
      writesPerMinute: {
        'state.json': +((after.state - before.state) / minutes).toFixed(2),
        'comments.json': +((after.comments - before.comments) / minutes).toFixed(2),
        'reviews.json': +((after.reviews - before.reviews) / minutes).toFixed(2)
      },
      acceptance: {
        'state.json 每分钟落盘 ≤ 6': (after.state - before.state) / minutes <= 6,
        '全部 API P95 < 100ms': Object.values(latency).every((v) => v.p95 < 100)
      }
    };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exit(1); });
