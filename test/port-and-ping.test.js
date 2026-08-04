const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createReviewDockServer } = require('../src/server/app');

function tempConfigDir() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reviewdock-port-test-')), 'config');
}

test('默认端口被占用时自动顺延到 41734–41743', async (t) => {
  const blocker = net.createServer();
  const blocked = await new Promise((resolve) => {
    blocker.once('error', () => resolve(false));
    blocker.listen(41733, '0.0.0.0', () => resolve(true));
  });
  if (!blocked) {
    t.skip('41733 已被当前环境占用，跳过');
    return;
  }
  const configDir = tempConfigDir();
  let service;
  try {
    service = await createReviewDockServer({ configDir, port: 41733 });
    assert.ok(service.port >= 41734 && service.port <= 41743, `实际端口 ${service.port} 应落在顺延区间`);
    assert.ok(service.urls.length > 0);
    for (const url of service.urls) assert.ok(url.endsWith(`:${service.port}`), `${url} 应使用实际端口 ${service.port}`);
    const response = await fetch(`http://127.0.0.1:${service.port}/api/bootstrap`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.product, '审阅坞');
  } finally {
    if (service) await service.close();
    await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(path.dirname(configDir), { recursive: true, force: true });
  }
});

test('/api/ping 无需授权即可访问，用于连接自检', async () => {
  const configDir = tempConfigDir();
  let service;
  try {
    service = await createReviewDockServer({ configDir, port: 0 });
    const response = await fetch(`${service.urls[0]}/api/ping`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.product, '审阅坞');
    assert.ok(body.serverTime);
  } finally {
    if (service) await service.close();
    fs.rmSync(path.dirname(configDir), { recursive: true, force: true });
  }
});
