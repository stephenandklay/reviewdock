// R20：局域网自动发现——零依赖 UDP 多播信标。
// 周期广播 announce，同时应答 query（新上线的接收端能秒级发现）；
// 广播可随设置开关，条目按新鲜度自动过期；任何网络错误只降级、不影响主服务。
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const os = require('node:os');

const MULTICAST_GROUP = '239.255.77.41';
const MULTICAST_PORT = 41799;

class DiscoveryService {
  constructor({ getInfo, isEnabled, beatMs = 3000, staleMs = 10000, group = MULTICAST_GROUP, port = MULTICAST_PORT } = {}) {
    this.instanceId = crypto.randomUUID();
    this.getInfo = getInfo;
    this.isEnabled = isEnabled || (() => true);
    this.beatMs = beatMs;
    this.staleMs = staleMs;
    this.group = group;
    this.port = port;
    this.peers = new Map();
    this.socket = null;
    this.timer = null;
    this.available = false;
  }

  start() {
    try {
      this.socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.socket.on('error', () => { this.available = false; try { this.socket.close(); } catch (_) {} this.socket = null; });
      this.socket.on('message', (buffer, rinfo) => this.onMessage(buffer, rinfo));
      this.socket.bind(this.port, () => {
        try {
          this.socket.addMembership(this.group);
          this.socket.setMulticastTTL(4);
          this.socket.setMulticastLoopback(true);
          this.available = true;
          this.announce();
          this.send({ type: 'query', instanceId: this.instanceId });
        } catch (_) {
          this.available = false;
        }
      });
      this.timer = setInterval(() => { this.announce(); this.sweep(); }, this.beatMs);
      if (typeof this.timer.unref === 'function') this.timer.unref();
    } catch (_) {
      this.available = false;
    }
    return this;
  }

  onMessage(buffer, rinfo) {
    let message = null;
    try { message = JSON.parse(String(buffer)); } catch (_) { return; }
    if (!message || message.product !== 'reviewdock' && message.type !== 'query') return;
    if (message.instanceId === this.instanceId) return;
    if (message.type === 'query') {
      this.announce();
      return;
    }
    if (message.type === 'announce' && message.instanceId) {
      this.peers.set(message.instanceId, {
        instanceId: message.instanceId,
        name: String(message.name || '').slice(0, 80),
        urls: Array.isArray(message.urls) ? message.urls.slice(0, 8).map(String) : [],
        port: Number(message.port) || null,
        address: rinfo.address,
        lastSeenAt: Date.now()
      });
    }
  }

  send(payload) {
    if (!this.socket || !this.available) return;
    const buffer = Buffer.from(JSON.stringify(payload));
    try { this.socket.send(buffer, 0, buffer.length, this.port, this.group); } catch (_) {}
  }

  announce() {
    if (!this.isEnabled()) return;
    let info = {};
    try { info = this.getInfo ? this.getInfo() : {}; } catch (_) {}
    this.send({ product: 'reviewdock', type: 'announce', instanceId: this.instanceId, name: info.name || os.hostname(), port: info.port, urls: info.urls || [] });
  }

  sweep() {
    const cutoff = Date.now() - this.staleMs;
    for (const [key, peer] of this.peers) {
      if (peer.lastSeenAt < cutoff) this.peers.delete(key);
    }
  }

  peersList() {
    this.sweep();
    return [...this.peers.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  stop() {
    clearInterval(this.timer);
    if (this.socket) { try { this.socket.close(); } catch (_) {} }
    this.socket = null;
    this.available = false;
  }
}

module.exports = { DiscoveryService, MULTICAST_GROUP, MULTICAST_PORT };
