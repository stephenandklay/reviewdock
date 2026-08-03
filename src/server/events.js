// SSE 事件枢纽：管理端（桌面）收到全部事件，设备端只收到与自己相关的事件。
// 事件体只携带类型与 id（通知式），前端收到后按端拉取一次最新状态。

class EventHub {
  constructor() {
    this.subscribers = new Set();
    this.keepAlive = setInterval(() => {
      for (const subscriber of this.subscribers) {
        try { subscriber.res.write(': keep-alive\n\n'); } catch (_) {}
      }
    }, 15000);
    if (typeof this.keepAlive.unref === 'function') this.keepAlive.unref();
  }

  subscribe(res, meta = {}) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(`data: ${JSON.stringify({ type: 'hello', role: meta.admin ? 'admin' : 'device', at: new Date().toISOString() })}\n\n`);
    const subscriber = { res, admin: Boolean(meta.admin), deviceId: meta.deviceId || null };
    this.subscribers.add(subscriber);
    const remove = () => this.subscribers.delete(subscriber);
    res.on('close', remove);
    res.on('error', remove);
    return remove;
  }

  // targets: { adminOnly: true } 或 { deviceIds: [...] }（同时总是发给管理端）
  emit(type, payload = {}, targets = {}) {
    const frame = `data: ${JSON.stringify({ type, ...payload, at: new Date().toISOString() })}\n\n`;
    for (const subscriber of this.subscribers) {
      if (!subscriber.admin) {
        if (targets.adminOnly) continue;
        if (Array.isArray(targets.deviceIds) && !targets.deviceIds.includes(subscriber.deviceId)) continue;
      }
      try { subscriber.res.write(frame); } catch (_) {}
    }
  }

  get size() {
    return this.subscribers.size;
  }

  close() {
    clearInterval(this.keepAlive);
    for (const subscriber of this.subscribers) {
      try { subscriber.res.end(); } catch (_) {}
    }
    this.subscribers.clear();
  }
}

module.exports = { EventHub };
