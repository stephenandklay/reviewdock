const express = require('express');
const extractZip = require('extract-zip');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const multer = require('multer');
const archiver = require('archiver');
const QRCode = require('qrcode');
const { Store } = require('./store');
const { EventHub } = require('./events');
const { MediaService } = require('./media');
const { DiscoveryService } = require('./discovery');
const { createSnapshotJob, objectPathFor } = require('./snapshot');
const { createRateLimiter, createFailureTracker } = require('./security');
const { sanitizeSegment, walkInput, describeFile, sha256File, uniqueRelativePath } = require('./files');

function now() { return new Date().toISOString(); }
function tokenHash(token) { return crypto.createHash('sha256').update(token).digest('hex'); }
function randomToken() { return crypto.randomBytes(32).toString('base64url'); }
function inviteCode() { return String(crypto.randomInt(100000, 1000000)); }
function uploadFileName(value) {
  const name = String(value || '文件');
  if (/[^\u0000-\u00ff]/.test(name)) return name;
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('\uFFFD') ? name : decoded;
}
function isLoopback(req) {
  const address = req.socket.remoteAddress || '';
  return address === '127.0.0.1' || address === '::1' || address.endsWith('127.0.0.1');
}
function hostnameOf(hostHeader) {
  const value = String(hostHeader || '').trim();
  if (!value) return '';
  if (value.startsWith('[')) return value.slice(1, value.indexOf(']'));
  const colon = value.lastIndexOf(':');
  return colon >= 0 && value.indexOf(':') === colon ? value.slice(0, colon) : value;
}
let localHostnamesCache = { at: 0, set: new Set() };
function localHostnames() {
  if (Date.now() - localHostnamesCache.at > 10000) {
    const set = new Set(['127.0.0.1', 'localhost', '::1']);
    for (const values of Object.values(os.networkInterfaces())) {
      for (const item of values || []) set.add(item.address);
    }
    localHostnamesCache = { at: Date.now(), set };
  }
  return localHostnamesCache.set;
}
// 防 DNS 重绑定与跨站请求：Host 与 Origin 必须指向本机可信名称。
function trustedLocalFailure(req) {
  if (!localHostnamesCache.set.size) localHostnames();
  if (!localHostnames().has(hostnameOf(req.headers.host))) return 'HOST_NOT_ALLOWED';
  const origin = req.headers.origin;
  if (origin) {
    let originHost = null;
    try { originHost = new URL(origin).hostname; } catch (_) {}
    if (!originHost || !localHostnames().has(originHost)) return 'ORIGIN_NOT_ALLOWED';
  }
  return null;
}
function lanAddresses(port) {
  const urls = [`http://127.0.0.1:${port}`];
  const v6 = [];
  for (const values of Object.values(os.networkInterfaces())) {
    for (const item of values || []) {
      if (item.internal) continue;
      if (item.family === 'IPv4') urls.push(`http://${item.address}:${port}`);
      else if (item.family === 'IPv6' && !item.address.startsWith('fe80')) v6.push(`http://[${item.address}]:${port}`); // R20：IPv6 地址收集（链路本地除外）
    }
  }
  return [...new Set([...urls, ...v6])];
}
function publicDevice(device) {
  const { tokenHash: _, ...safe } = device;
  return { ...safe, online: !device.revokedAt && Date.now() - new Date(device.lastSeenAt || 0).getTime() < 25000 };
}
function errorResponse(res, status, code, message, details) {
  return res.status(status).json({ error: { code, message, details } });
}
function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

// R16：已压缩媒体直接 store（避免二次压缩空耗 CPU），文本类保持 deflate
const STORE_EXTENSIONS = new Set([
  '.mp4', '.mov', '.m4v', '.mkv', '.avi', '.webm', '.wmv', '.mts', '.m2ts', '.flv',
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif', '.avif',
  '.mp3', '.aac', '.m4a', '.ogg', '.opus', '.flac',
  '.zip', '.rar', '.7z', '.gz', '.bz2', '.xz', '.pdf'
]);

async function createArchive(version, project, store, deliveryId) {
  const deliveryDir = path.join(store.dataDir, 'deliveries');
  fs.mkdirSync(deliveryDir, { recursive: true });
  const archivePath = path.join(deliveryDir, `${deliveryId}.zip`);
  const output = fs.createWriteStream(archivePath);
  const archive = archiver('zip', { zlib: { level: 6 } });
  const finished = new Promise((resolve, reject) => {
    output.on('close', resolve);
    output.on('error', reject);
    archive.on('error', reject);
  });
  archive.pipe(output);
  for (const file of version.files) {
    archive.file(file.snapshotPath, { name: file.relativePath, store: STORE_EXTENSIONS.has(path.extname(file.relativePath).toLowerCase()) });
  }
  archive.append(JSON.stringify({
    product: '审阅坞', project: project.name, version: version.label,
    approvedAt: version.approvedAt, files: version.files.map(({ relativePath, size, sha256 }) => ({ relativePath, size, sha256 }))
  }, null, 2), { name: '交付清单.json' });
  await archive.finalize();
  await finished;
  return { archivePath, archiveSha256: await sha256File(archivePath), archiveSize: fs.statSync(archivePath).size };
}

async function verifyVersion(version) {
  for (const file of version.files) {
    if (!fs.existsSync(file.snapshotPath)) return { ok: false, file, reason: '快照文件缺失' };
    const stat = fs.statSync(file.snapshotPath);
    if (stat.size !== file.size) return { ok: false, file, reason: '快照文件大小发生变化' };
    if (await sha256File(file.snapshotPath) !== file.sha256) return { ok: false, file, reason: '快照校验失败' };
  }
  return { ok: true };
}

async function createReviewDockServer(options = {}) {
  const configDir = options.configDir || path.join(os.homedir(), '.reviewdock');
  const requestedPort = Number(options.port ?? 41733);
  const store = new Store(configDir, options.storeOptions);
  // R17：旧“每版本全量复制”结构一次性迁移到内容寻址对象库（幂等，可安全重试）
  function migrateSnapshotObjects() {
    if (!store.workspace || store.state.settings.snapshotStoreVersion === 2) return;
    const objectsDir = path.join(store.dataDir, 'objects');
    let failures = 0;
    let moved = 0;
    for (const version of store.state.versions) {
      for (const file of version.files) {
        if (!file.snapshotPath || !file.sha256) continue;
        if (file.snapshotPath.startsWith(objectsDir)) continue;
        const target = objectPathFor(objectsDir, file.sha256);
        try {
          if (!fs.existsSync(target)) {
            if (!fs.existsSync(file.snapshotPath)) continue; // 缺失文件保持原样，由完整性校验兜底报告
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.renameSync(file.snapshotPath, target);
            try { fs.chmodSync(target, 0o444); } catch (_) {}
          } else if (fs.existsSync(file.snapshotPath)) {
            try { fs.chmodSync(file.snapshotPath, 0o644); } catch (_) {}
            fs.rmSync(file.snapshotPath, { force: true });
          }
          file.snapshotPath = target;
          moved += 1;
        } catch (error) {
          failures += 1;
          console.error('快照对象迁移失败（该文件保留原位）：', file.relativePath, error.message);
        }
      }
    }
    if (!failures) {
      const legacyDir = path.join(store.dataDir, 'versions');
      try { if (fs.existsSync(legacyDir)) fs.rmSync(legacyDir, { recursive: true, force: true }); } catch (_) {}
      store.mutate((state) => { state.settings.snapshotStoreVersion = 2; });
    }
    if (moved || !failures) store.persist();
    if (moved) console.log(`快照存储已迁移到内容寻址对象库（${moved} 个文件${failures ? `，${failures} 个失败将在下次启动重试` : ''}）。`);
  }
  migrateSnapshotObjects();
  // R18：清理孤儿 staged 记录（源文件或项目已不存在）与 incoming 残留临时文件
  function cleanupOrphans() {
    if (store.workspace) {
      store.mutate((state) => {
        state.stagedFiles = state.stagedFiles.filter((item) => state.projects.some((project) => project.id === item.projectId) && fs.existsSync(item.sourcePath));
      });
    }
    const incomingDir = path.join(configDir, 'incoming');
    try {
      for (const name of fs.readdirSync(incomingDir)) {
        const entry = path.join(incomingDir, name);
        try { if (Date.now() - fs.statSync(entry).mtimeMs > 24 * 60 * 60 * 1000) fs.rmSync(entry, { force: true }); } catch (_) {}
      }
    } catch (_) {}
  }
  cleanupOrphans();
  // R18：回收不再被任何版本引用的对象，返回释放的字节数
  function gcObjects() {
    const objectsDir = path.join(store.dataDir, 'objects');
    if (!fs.existsSync(objectsDir)) return 0;
    const referenced = new Set();
    for (const version of store.state.versions) for (const file of version.files) referenced.add(file.sha256);
    let freed = 0;
    for (const bucket of fs.readdirSync(objectsDir)) {
      const bucketDir = path.join(objectsDir, bucket);
      let bucketStat = null;
      try { bucketStat = fs.statSync(bucketDir); } catch (_) { continue; }
      if (!bucketStat.isDirectory()) {
        try { fs.rmSync(bucketDir, { force: true }); } catch (_) {} // 对象库根部残留的 tmp- 临时文件
        continue;
      }
      let entries = [];
      try { entries = fs.readdirSync(bucketDir); } catch (_) { continue; }
      for (const name of entries) {
        if (referenced.has(name)) continue; // 未引用对象一并回收
        const objectPath = path.join(bucketDir, name);
        try {
          const size = fs.statSync(objectPath).size;
          fs.chmodSync(objectPath, 0o644);
          fs.rmSync(objectPath, { force: true });
          freed += size;
        } catch (_) {}
      }
      try { if (!fs.readdirSync(bucketDir).length) fs.rmdirSync(bucketDir); } catch (_) {}
    }
    return freed;
  }
  const app = express();
  const upload = multer({ dest: path.join(configDir, 'incoming'), limits: { fileSize: 20 * 1024 * 1024 * 1024 } });

  app.disable('x-powered-by');
  app.use((req, res, next) => { res.setHeader('Referrer-Policy', 'no-referrer'); next(); });
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));

  const adminToken = options.adminToken || null;
  const compatLoopbackAdmin = (options.allowLoopbackAdmin ?? !adminToken) || process.env.REVIEWDOCK_ALLOW_LOOPBACK_ADMIN === '1';
  const adminOnly = (req, res, next) => {
    if (!isLoopback(req)) return errorResponse(res, 403, 'CREATOR_LOCAL_ONLY', '创作者管理功能只能在主机桌面程序中使用。');
    const failure = trustedLocalFailure(req);
    if (failure) return errorResponse(res, 403, failure, '请求来源不可信，已拒绝管理操作。');
    if (req.method !== 'GET' && !compatLoopbackAdmin && req.headers['x-reviewdock-admin'] !== adminToken) {
      return errorResponse(res, 403, 'ADMIN_TOKEN_REQUIRED', '管理操作只能由审阅坞桌面程序发起。');
    }
    next();
  };
  const deviceAuth = (req, res, next) => {
    const compatQueryToken = process.env.REVIEWDOCK_COMPAT_TOKEN_QUERY === '1' ? req.query.access_token : undefined;
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || compatQueryToken;
    if (!token) return errorResponse(res, 401, 'AUTH_REQUIRED', '请先连接并获得授权。');
    const device = store.state.devices.find((item) => item.tokenHash === tokenHash(token) && !item.revokedAt);
    if (!device) return errorResponse(res, 403, 'AUTH_INVALID', '设备授权已失效，请重新连接。');
    if (device.expiresAt && new Date(device.expiresAt) <= new Date()) return errorResponse(res, 403, 'AUTH_EXPIRED', '设备授权已过期，请重新连接。');
    store.touchDevice(device, now());
    req.device = device;
    req.deviceToken = token;
    next();
  };
  const pairLimiter = createRateLimiter({ windowMs: 60000, max: options.pairRateLimit ?? 10 });
  const wrongCodeTracker = createFailureTracker({ windowMs: 15 * 60000, max: 5 });
  const pendingTokens = new Map();
  // 短时预览票据：签发后 60 秒内需首次使用，使用中滑动续期；避免长期令牌进入 URL。
  const tickets = new Map();
  const ticketUnusedTtlMs = Number(options.ticketUnusedTtlMs ?? 60 * 1000);
  const ticketIdleTtlMs = Number(options.ticketIdleTtlMs ?? 10 * 60 * 1000);
  const ticketSweeper = setInterval(() => {
    const nowTs = Date.now();
    for (const [key, ticket] of tickets) {
      if (!ticket.activatedAt && nowTs - ticket.issuedAt > ticketUnusedTtlMs) tickets.delete(key);
      else if (ticket.activatedAt && nowTs - ticket.lastUsedAt > ticketIdleTtlMs) tickets.delete(key);
    }
  }, 60000);
  if (typeof ticketSweeper.unref === 'function') ticketSweeper.unref();
  function liveTicket(value) {
    const key = String(value || '');
    const ticket = tickets.get(key);
    if (!ticket) return null;
    const nowTs = Date.now();
    if (!ticket.activatedAt) {
      if (nowTs - ticket.issuedAt > ticketUnusedTtlMs) { tickets.delete(key); return null; }
    } else if (nowTs - ticket.lastUsedAt > ticketIdleTtlMs) { tickets.delete(key); return null; }
    const device = store.state.devices.find((item) => item.id === ticket.deviceId && !item.revokedAt);
    if (!device) { tickets.delete(key); return null; }
    if (device.expiresAt && new Date(device.expiresAt) <= new Date()) { tickets.delete(key); return null; }
    return { ticket, device, nowTs };
  }
  function consumeTicket(value, versionId, fileId) {
    const live = liveTicket(value);
    if (!live || live.ticket.scope !== 'file') return null;
    if (live.ticket.versionId !== versionId || live.ticket.fileId !== fileId) return null;
    if (!live.ticket.activatedAt) live.ticket.activatedAt = live.nowTs;
    live.ticket.lastUsedAt = live.nowTs;
    return live.device;
  }
  function consumeEventsTicket(value) {
    const live = liveTicket(value);
    if (!live || live.ticket.scope !== 'events') return null;
    if (!live.ticket.activatedAt) live.ticket.activatedAt = live.nowTs;
    live.ticket.lastUsedAt = live.nowTs;
    return live.device;
  }
  function clearDeviceTickets(deviceId) {
    for (const [key, ticket] of tickets) {
      if (!deviceId || ticket.deviceId === deviceId) tickets.delete(key);
    }
  }
  const pairGuard = (req, res, next) => {
    const key = req.socket.remoteAddress || 'unknown';
    if (!pairLimiter.check(key)) return errorResponse(res, 429, 'PAIR_RATE_LIMITED', '连接尝试过于频繁，请一分钟后再试。');
    next();
  };
  function recordSecurityEvent(type, message) {
    store.mutate((state) => {
      state.securityEvents.push({ id: store.id('event'), type, message, createdAt: now() });
      if (state.securityEvents.length > 50) state.securityEvents = state.securityEvents.slice(-50);
    });
  }
  function deviceExpiry() {
    const ttlDays = Number(store.state.settings.deviceTokenTtlDays || 0);
    return ttlDays > 0 ? new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000).toISOString() : undefined;
  }
  function registerDevice(invite, name, requestedCapabilities) {
    const token = randomToken();
    const capabilities = {
      review: invite.role === 'reviewer' || Boolean(requestedCapabilities?.review),
      receiveFiles: invite.role === 'receiver' && Boolean(requestedCapabilities?.nativeFileReceiver)
    };
    const device = { id: store.id('device'), name: String(name || '').slice(0, 60), role: invite.role, capabilities, tokenHash: tokenHash(token), pairedAt: now(), lastSeenAt: now() };
    const expiresAt = deviceExpiry();
    if (expiresAt) device.expiresAt = expiresAt;
    return { device, token };
  }
  const adminOrAssignedDevice = (req, res, next) => {
    if (isLoopback(req) && !trustedLocalFailure(req)) return next();
    return deviceAuth(req, res, next);
  };
  // 写操作版：创作者桌面（回环 + 管理令牌）或已授权设备均可，用于评论与解决标记。
  // 显式携带设备令牌的请求始终按设备身份处理（同机接收端/测试场景也来自回环）。
  const adminOrDeviceWrite = (req, res, next) => {
    const hasBearer = /^Bearer\s+/i.test(String(req.headers.authorization || ''));
    if (!hasBearer && isLoopback(req) && !trustedLocalFailure(req)) {
      if (!compatLoopbackAdmin && req.headers['x-reviewdock-admin'] !== adminToken) {
        return errorResponse(res, 403, 'ADMIN_TOKEN_REQUIRED', '管理操作只能由审阅坞桌面程序发起。');
      }
      req.creatorAuthor = true;
      return next();
    }
    return deviceAuth(req, res, next);
  };
  // R8：标注数据校验——归一化坐标，向后兼容无标注评论
  function sanitizeAnnotation(raw) {
    if (raw === null || raw === undefined) return { ok: true, value: null };
    const clamp = (value) => Math.min(1, Math.max(0, Number(value)));
    if (raw.type === 'rect') {
      const rect = { type: 'rect', x: clamp(raw.x), y: clamp(raw.y), w: clamp(raw.w), h: clamp(raw.h) };
      if ([rect.x, rect.y, rect.w, rect.h].some((value) => Number.isNaN(value)) || rect.w <= 0 || rect.h <= 0) return { ok: false };
      return { ok: true, value: rect };
    }
    if (raw.type === 'path') {
      if (!Array.isArray(raw.points) || raw.points.length < 2 || raw.points.length > 600) return { ok: false };
      const points = raw.points.map((point) => [clamp(point?.[0]), clamp(point?.[1])]);
      if (points.some((point) => point.some((value) => Number.isNaN(value)))) return { ok: false };
      return { ok: true, value: { type: 'path', points } };
    }
    return { ok: false };
  }
  const requireWorkspace = (req, res, next) => store.workspace ? next() : errorResponse(res, 409, 'WORKSPACE_REQUIRED', '请先选择工作区。');

  app.get('/api/bootstrap', (req, res) => {
    const trustedLocal = isLoopback(req) && !trustedLocalFailure(req);
    res.json({
      product: '审阅坞', localCreator: trustedLocal, workspaceReady: Boolean(store.workspace),
      workspace: trustedLocal ? store.workspace : undefined,
      serverTime: now()
    });
  });

  app.get('/api/ping', (req, res) => {
    res.json({ ok: true, product: '审阅坞', serverTime: now() });
  });

  app.get('/api/creator/state', adminOnly, (req, res) => {
    res.json({
      workspace: store.workspace,
      settings: store.state.settings,
      projects: store.state.projects,
      devices: store.state.devices.map(publicDevice),
      invites: store.state.invites.filter((item) => !item.claimedAt && !item.revokedAt && new Date(item.expiresAt) > new Date()),
      pendingClaims: store.state.pendingClaims.filter((item) => item.status === 'pending'),
      securityEvents: store.state.securityEvents.slice(-10).reverse(),
      stagedFiles: store.state.stagedFiles,
      snapshotJobs: publicJobs(),
      versions: store.state.versions,
      comments: store.state.comments,
      reviews: store.state.reviews,
      deliveries: store.state.deliveries,
      urls: req.app.locals.urls || []
    });
  });

  app.post('/api/workspace', adminOnly, (req, res) => {
    if (!req.body.path) return errorResponse(res, 400, 'PATH_REQUIRED', '请选择工作区文件夹。');
    try {
      const workspace = store.setWorkspace(req.body.path);
      migrateSnapshotObjects();
      res.json({ workspace });
    } catch (error) {
      errorResponse(res, 400, 'WORKSPACE_UNAVAILABLE', '无法使用这个工作区，请检查权限或剩余空间。', error.message);
    }
  });

  app.post('/api/projects', adminOnly, requireWorkspace, (req, res) => {
    const date = String(req.body.date || '').trim();
    const brand = String(req.body.brand || '').trim();
    const name = String(req.body.name || '').trim();
    if (!date || !brand || !name) return errorResponse(res, 400, 'PROJECT_FIELDS_REQUIRED', '请填写日期、品牌和项目名称。');
    const folderName = `${sanitizeSegment(date)}_${sanitizeSegment(brand)}_${sanitizeSegment(name)}`;
    const folder = path.join(store.workspace, folderName);
    if (fs.existsSync(folder)) {
      const existing = store.state.projects.find((item) => path.resolve(item.folder) === path.resolve(folder));
      return errorResponse(res, 409, 'PROJECT_EXISTS', '目标位置已经存在同名项目。', { folder, existingProjectId: existing?.id || null });
    }
    fs.mkdirSync(folder, { recursive: false });
    const project = { id: store.id('project'), date, brand, name, folder, createdAt: now() };
    store.mutate((state) => { state.projects.push(project); state.settings.activeProjectId = project.id; });
    res.status(201).json(project);
  });

  app.post('/api/projects/import', adminOnly, requireWorkspace, (req, res) => {
    const folder = path.resolve(String(req.body.path || ''));
    if (!folder || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) return errorResponse(res, 400, 'PROJECT_FOLDER_INVALID', '请选择一个现有项目文件夹。');
    let project = store.state.projects.find((item) => path.resolve(item.folder) === folder);
    if (!project) {
      project = { id: store.id('project'), date: '', brand: '', name: path.basename(folder), folder, imported: true, createdAt: now() };
      store.mutate((state) => state.projects.push(project));
    }
    store.mutate((state) => { state.settings.activeProjectId = project.id; });
    res.status(201).json(project);
  });

  // R18：磁盘占用统计（字节级精确统计，误差仅来自统计瞬间的并发写入）
  async function directorySize(target) {
    let total = 0;
    const stack = [target];
    while (stack.length) {
      const current = stack.pop();
      let entries = [];
      try { entries = await fs.promises.readdir(current, { withFileTypes: true }); } catch (_) { continue; }
      for (const entry of entries) {
        const absolute = path.join(current, entry.name);
        if (entry.isDirectory()) stack.push(absolute);
        else if (entry.isFile()) { try { total += (await fs.promises.stat(absolute)).size; } catch (_) {} }
      }
    }
    return total;
  }

  app.get('/api/storage/usage', adminOnly, requireWorkspace, asyncRoute(async (req, res) => {
    const dataDir = store.dataDir;
    const [snapshots, derived, deliveries, dataDirTotal, workspaceTotal, incoming] = await Promise.all([
      directorySize(path.join(dataDir, 'objects')),
      directorySize(path.join(dataDir, 'derived')),
      directorySize(path.join(dataDir, 'deliveries')),
      directorySize(dataDir),
      directorySize(store.workspace),
      directorySize(path.join(configDir, 'incoming'))
    ]);
    res.json({ workspaceTotal, workFiles: Math.max(0, workspaceTotal - dataDirTotal), snapshots, derived, deliveries, stateAndOther: Math.max(0, dataDirTotal - snapshots - derived - deliveries), incoming });
  }));

  // R18：项目将释放空间预告（仅该项目独占的快照对象 + 其交付包 + 派生文件）
  app.get('/api/projects/:id/usage', adminOnly, requireWorkspace, asyncRoute(async (req, res) => {
    const project = store.state.projects.find((item) => item.id === req.params.id);
    if (!project) return errorResponse(res, 404, 'PROJECT_NOT_FOUND', '找不到该项目。');
    const mine = new Set();
    const others = new Set();
    const versionIds = [];
    for (const version of store.state.versions) {
      const target = version.projectId === project.id ? mine : others;
      if (version.projectId === project.id) versionIds.push(version.id);
      for (const file of version.files) target.add(file.sha256);
    }
    let exclusiveBytes = 0;
    const objectsDir = path.join(store.dataDir, 'objects');
    for (const sha of mine) {
      if (others.has(sha)) continue;
      try { exclusiveBytes += fs.statSync(objectPathFor(objectsDir, sha)).size; } catch (_) {}
    }
    for (const delivery of store.state.deliveries) {
      if (delivery.projectId === project.id && delivery.archivePath && !delivery.archiveCleanedAt) {
        try { exclusiveBytes += fs.statSync(delivery.archivePath).size; } catch (_) {}
      }
    }
    for (const versionId of versionIds) exclusiveBytes += await directorySize(path.join(store.dataDir, 'derived', versionId));
    res.json({ projectId: project.id, exclusiveBytes, versionCount: versionIds.length, commentCount: store.state.comments.filter((item) => versionIds.includes(item.versionId)).length });
  }));

  // R18：删除项目——移除记录、派生与交付包并回收独占对象；项目工作文件夹保持不动
  app.delete('/api/projects/:id', adminOnly, requireWorkspace, asyncRoute(async (req, res) => {
    const project = store.state.projects.find((item) => item.id === req.params.id);
    if (!project) return errorResponse(res, 404, 'PROJECT_NOT_FOUND', '找不到该项目。');
    const versionIds = new Set(store.state.versions.filter((item) => item.projectId === project.id).map((item) => item.id));
    for (const versionId of versionIds) {
      try { fs.rmSync(path.join(store.dataDir, 'derived', versionId), { recursive: true, force: true }); } catch (_) {}
    }
    for (const delivery of store.state.deliveries) {
      if (delivery.projectId === project.id && delivery.archivePath) { try { fs.rmSync(delivery.archivePath, { force: true }); } catch (_) {} }
    }
    store.mutate((state) => {
      state.projects = state.projects.filter((item) => item.id !== project.id);
      state.versions = state.versions.filter((item) => item.projectId !== project.id);
      state.comments = state.comments.filter((item) => !versionIds.has(item.versionId));
      state.reviews = state.reviews.filter((item) => !versionIds.has(item.versionId));
      state.deliveries = state.deliveries.filter((item) => item.projectId !== project.id);
      state.stagedFiles = state.stagedFiles.filter((item) => item.projectId !== project.id);
      if (state.settings.activeProjectId === project.id) state.settings.activeProjectId = state.projects[0]?.id || null;
    });
    store.persist();
    const freedBytes = gcObjects();
    hub.emit('project.deleted', { projectId: project.id }, { adminOnly: true });
    res.json({ ok: true, freedBytes });
  }));

  // R18：项目归档导出（状态 + 快照对象），可在另一台机器完整还原
  app.post('/api/projects/:id/export', adminOnly, requireWorkspace, asyncRoute(async (req, res) => {
    const project = store.state.projects.find((item) => item.id === req.params.id);
    if (!project) return errorResponse(res, 404, 'PROJECT_NOT_FOUND', '找不到该项目。');
    const targetPath = path.resolve(String(req.body.path || ''));
    if (!req.body.path) return errorResponse(res, 400, 'PATH_REQUIRED', '请选择归档保存位置。');
    const versions = store.state.versions.filter((item) => item.projectId === project.id);
    const versionIds = new Set(versions.map((item) => item.id));
    const payload = {
      format: 'reviewdock-project-archive', formatVersion: 1, exportedAt: now(),
      project,
      versions,
      comments: store.state.comments.filter((item) => versionIds.has(item.versionId)),
      reviews: store.state.reviews.filter((item) => versionIds.has(item.versionId)),
      deliveries: store.state.deliveries.filter((item) => item.projectId === project.id).map(({ archivePath, ...rest }) => rest)
    };
    const output = fs.createWriteStream(targetPath);
    const archive = archiver('zip', { zlib: { level: 6 } });
    const finished = new Promise((resolve, reject) => { output.on('close', resolve); output.on('error', reject); archive.on('error', reject); });
    archive.pipe(output);
    archive.append(JSON.stringify(payload, null, 2), { name: 'project-export.json' });
    const packed = new Set();
    for (const version of versions) {
      for (const file of version.files) {
        if (packed.has(file.sha256) || !fs.existsSync(file.snapshotPath)) continue;
        packed.add(file.sha256);
        archive.file(file.snapshotPath, { name: `objects/${file.sha256}`, store: true });
      }
    }
    await archive.finalize();
    await finished;
    res.json({ ok: true, path: targetPath, size: fs.statSync(targetPath).size, objects: packed.size });
  }));

  // R18：项目归档导入还原（含评论与审批记录；快照对象并入本机对象库）
  app.post('/api/projects/import-archive', adminOnly, requireWorkspace, asyncRoute(async (req, res) => {
    const source = path.resolve(String(req.body.path || ''));
    if (!req.body.path || !fs.existsSync(source)) return errorResponse(res, 400, 'ARCHIVE_INVALID', '请选择有效的项目归档文件。');
    const unpackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewdock-import-'));
    try {
      await extractZip(source, { dir: unpackDir });
      let payload = null;
      try { payload = JSON.parse(fs.readFileSync(path.join(unpackDir, 'project-export.json'), 'utf8')); } catch (_) {}
      if (payload?.format !== 'reviewdock-project-archive' || !payload.project) return errorResponse(res, 400, 'ARCHIVE_INVALID', '这不是有效的审阅坞项目归档。');
      if (store.state.projects.some((item) => item.id === payload.project.id)) return errorResponse(res, 409, 'PROJECT_EXISTS', '该项目已存在于当前工作区，无需重复导入。');
      const objectsDir = path.join(store.dataDir, 'objects');
      const importedObjects = path.join(unpackDir, 'objects');
      if (fs.existsSync(importedObjects)) {
        for (const name of fs.readdirSync(importedObjects)) {
          const target = objectPathFor(objectsDir, name);
          if (fs.existsSync(target)) continue;
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.copyFileSync(path.join(importedObjects, name), target);
          try { fs.chmodSync(target, 0o444); } catch (_) {}
        }
      }
      const project = { ...payload.project };
      if (!project.folder || !fs.existsSync(project.folder)) {
        project.folder = path.join(store.workspace, sanitizeSegment(path.basename(project.folder || project.name || '导入项目')));
        fs.mkdirSync(project.folder, { recursive: true });
        project.imported = true;
      }
      const versions = (payload.versions || []).map((version) => ({ ...version, files: version.files.map((file) => ({ ...file, snapshotPath: objectPathFor(objectsDir, file.sha256) })) }));
      store.mutate((state) => {
        state.projects.push(project);
        state.versions.push(...versions);
        state.comments.push(...(payload.comments || []));
        state.reviews.push(...(payload.reviews || []));
        state.deliveries.push(...(payload.deliveries || []).map((delivery) => ({ ...delivery, archiveCleanedAt: delivery.archiveCleanedAt || now() })));
        state.settings.activeProjectId = project.id;
      });
      store.persist();
      res.status(201).json({ project, versions: versions.length, comments: (payload.comments || []).length });
    } finally {
      fs.rmSync(unpackDir, { recursive: true, force: true });
    }
  }));

  app.post('/api/projects/:id/activate', adminOnly, requireWorkspace, (req, res) => {
    const project = store.state.projects.find((item) => item.id === req.params.id);
    if (!project) return errorResponse(res, 404, 'PROJECT_NOT_FOUND', '找不到该项目。');
    store.mutate((state) => { state.settings.activeProjectId = project.id; });
    res.json(project);
  });

  app.post('/api/staging/native', adminOnly, requireWorkspace, (req, res) => {
    const project = store.state.projects.find((item) => item.id === req.body.projectId);
    if (!project) return errorResponse(res, 404, 'PROJECT_NOT_FOUND', '请先选择项目。');
    const inputs = Array.isArray(req.body.paths) ? req.body.paths : [];
    try {
      const staged = inputs.flatMap(walkInput).map((file) => ({ ...file, id: store.id('staged'), projectId: project.id, addedAt: now() }));
      store.mutate((state) => {
        const keys = new Set(state.stagedFiles.filter((item) => item.projectId === project.id).map((item) => item.sourcePath));
        state.stagedFiles.push(...staged.filter((item) => !keys.has(item.sourcePath)));
      });
      res.status(201).json(staged);
    } catch (error) {
      errorResponse(res, 400, 'FILES_UNAVAILABLE', '有文件无法读取，请确认文件仍然存在且有访问权限。', error.message);
    }
  });

  app.post('/api/staging/upload', adminOnly, requireWorkspace, upload.array('files'), (req, res) => {
    const project = store.state.projects.find((item) => item.id === req.body.projectId);
    if (!project) {
      for (const file of req.files || []) fs.rmSync(file.path, { force: true });
      return errorResponse(res, 404, 'PROJECT_NOT_FOUND', '请先选择项目。');
    }
    const workDir = path.join(project.folder, '待审工作文件');
    fs.mkdirSync(workDir, { recursive: true });
    const staged = [];
    for (const file of req.files || []) {
      const originalName = uploadFileName(file.originalname);
      let target = path.join(workDir, sanitizeSegment(originalName, '文件'));
      const ext = path.extname(target); const base = target.slice(0, -ext.length || undefined); let index = 2;
      while (fs.existsSync(target)) target = `${base}-${index++}${ext}`;
      fs.copyFileSync(file.path, target); fs.rmSync(file.path, { force: true });
      staged.push({ ...describeFile(target), id: store.id('staged'), projectId: project.id, addedAt: now(), uploaded: true });
    }
    store.mutate((state) => state.stagedFiles.push(...staged));
    res.status(201).json(staged);
  });

  app.delete('/api/staging/:id', adminOnly, requireWorkspace, (req, res) => {
    const before = store.state.stagedFiles.length;
    store.mutate((state) => { state.stagedFiles = state.stagedFiles.filter((item) => item.id !== req.params.id); });
    if (before === store.state.stagedFiles.length) return errorResponse(res, 404, 'STAGED_NOT_FOUND', '待审列表中没有这个文件。');
    res.status(204).end();
  });

  app.post('/api/invites', adminOnly, requireWorkspace, asyncRoute(async (req, res) => {
    const role = req.body.role === 'receiver' ? 'receiver' : 'reviewer';
    const code = inviteCode();
    const secret = crypto.randomBytes(12).toString('base64url');
    const invite = { id: store.id('invite'), code, secret, role, failedAttempts: 0, createdAt: now(), expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString() };
    store.mutate((state) => state.invites.push(invite));
    const baseUrl = (req.app.locals.urls || [])[1] || (req.app.locals.urls || [])[0];
    const connectUrl = `${baseUrl}/?pair=${code}&s=${secret}`;
    res.status(201).json({ ...invite, connectUrl, qrDataUrl: await QRCode.toDataURL(connectUrl, { margin: 1, width: 320 }) });
  }));

  function findActiveInvite(code) {
    return store.state.invites.find((item) => item.code === code && !item.claimedAt && !item.revokedAt && new Date(item.expiresAt) > new Date());
  }
  function trackWrongCode(req, res) {
    const key = req.socket.remoteAddress || 'unknown';
    const count = wrongCodeTracker.fail(key);
    if (count === 5) recordSecurityEvent('pair_bruteforce', `局域网设备（${key}）连续 ${count} 次尝试无效连接码，已临时锁定该来源。`);
    if (wrongCodeTracker.isBlocked(key)) return errorResponse(res, 429, 'PAIR_SOURCE_LOCKED', '无效尝试过多，该设备已被临时锁定，请稍后再试。');
    return errorResponse(res, 404, 'INVITE_INVALID', '连接码无效或已过期，请让创作者重新生成。');
  }

  app.get('/api/pair/:code', pairGuard, (req, res) => {
    const invite = findActiveInvite(req.params.code);
    if (!invite) return trackWrongCode(req, res);
    res.json({ role: invite.role, expiresAt: invite.expiresAt, requiresApproval: Boolean(invite.secret) && req.query.s !== invite.secret });
  });

  app.post('/api/pair/:code/claim', pairGuard, (req, res) => {
    const invite = findActiveInvite(req.params.code);
    if (!invite) return trackWrongCode(req, res);
    const name = String(req.body.name || '').trim();
    if (!name) return errorResponse(res, 400, 'DEVICE_NAME_REQUIRED', '请输入这台设备的名称。');
    const providedSecret = String(req.body.secret || '');
    if (invite.secret && providedSecret && providedSecret !== invite.secret) {
      // 连接码正确但 URL 秘钥错误：计入失败，5 次后作废该邀请并告警。
      store.mutate(() => { invite.failedAttempts = (invite.failedAttempts || 0) + 1; });
      if (invite.failedAttempts >= 5) {
        store.mutate(() => { invite.revokedAt = now(); });
        recordSecurityEvent('invite_locked', `连接码 ${invite.code} 连续 ${invite.failedAttempts} 次校验失败，已自动作废，原二维码同时失效。`);
      }
      store.persist();
      return errorResponse(res, 403, 'INVITE_SECRET_INVALID', '连接地址校验失败，请重新扫码或让创作者重新生成。');
    }
    if (invite.secret && providedSecret === invite.secret) {
      const { device, token } = registerDevice(invite, name, req.body.capabilities);
      store.mutate((state) => { state.devices.push(device); invite.claimedAt = now(); invite.deviceId = device.id; });
      store.persist();
      hub.emit('device.updated', { deviceId: device.id }, { adminOnly: true });
      return res.status(201).json({ device: publicDevice(device), token });
    }
    // 纯手输 6 位码（无 URL 秘钥）：进入待确认队列，由创作者在桌面端二次确认。
    const claim = { id: store.id('claim'), inviteId: invite.id, code: invite.code, role: invite.role, name: name.slice(0, 60), capabilities: { review: Boolean(req.body.capabilities?.review), nativeFileReceiver: Boolean(req.body.capabilities?.nativeFileReceiver) }, status: 'pending', requestedAt: now() };
    store.mutate((state) => state.pendingClaims.push(claim));
    store.persist();
    hub.emit('claim.requested', { claimId: claim.id, name: claim.name }, { adminOnly: true });
    res.status(202).json({ pending: true, claimId: claim.id, role: invite.role });
  });

  app.get('/api/pair/claims/:claimId', pairGuard, (req, res) => {
    const claim = store.state.pendingClaims.find((item) => item.id === req.params.claimId);
    if (!claim) return errorResponse(res, 404, 'CLAIM_NOT_FOUND', '确认请求不存在或已过期。');
    if (claim.status === 'pending') {
      const invite = store.state.invites.find((item) => item.id === claim.inviteId);
      if (!invite || invite.revokedAt || new Date(invite.expiresAt) <= new Date()) {
        store.mutate(() => { claim.status = 'expired'; });
        return res.json({ status: 'expired' });
      }
      return res.json({ status: 'pending' });
    }
    if (claim.status === 'approved' && pendingTokens.has(claim.id)) {
      const payload = pendingTokens.get(claim.id);
      pendingTokens.delete(claim.id);
      return res.json({ status: 'approved', ...payload });
    }
    res.json({ status: claim.status === 'approved' ? 'expired' : claim.status });
  });

  app.post('/api/pair/claims/:claimId/approve', adminOnly, (req, res) => {
    const claim = store.state.pendingClaims.find((item) => item.id === req.params.claimId && item.status === 'pending');
    if (!claim) return errorResponse(res, 404, 'CLAIM_NOT_FOUND', '确认请求不存在或已处理。');
    const invite = store.state.invites.find((item) => item.id === claim.inviteId);
    if (!invite || invite.revokedAt || invite.claimedAt || new Date(invite.expiresAt) <= new Date()) {
      store.mutate(() => { claim.status = 'expired'; });
      return errorResponse(res, 409, 'INVITE_INVALID', '关联的连接码已失效，请重新生成并让设备重试。');
    }
    const { device, token } = registerDevice(invite, claim.name, claim.capabilities);
    store.mutate((state) => {
      state.devices.push(device);
      invite.claimedAt = now();
      invite.deviceId = device.id;
      claim.status = 'approved';
      claim.deviceId = device.id;
      claim.resolvedAt = now();
    });
    store.persist();
    pendingTokens.set(claim.id, { device: publicDevice(device), token });
    setTimeout(() => pendingTokens.delete(claim.id), 5 * 60 * 1000).unref?.();
    hub.emit('device.updated', { deviceId: device.id }, { adminOnly: true });
    res.json({ ok: true, device: publicDevice(device) });
  });

  app.post('/api/pair/claims/:claimId/reject', adminOnly, (req, res) => {
    const claim = store.state.pendingClaims.find((item) => item.id === req.params.claimId && item.status === 'pending');
    if (!claim) return errorResponse(res, 404, 'CLAIM_NOT_FOUND', '确认请求不存在或已处理。');
    store.mutate(() => { claim.status = 'rejected'; claim.resolvedAt = now(); });
    store.persist();
    res.json({ ok: true });
  });

  app.post('/api/settings', adminOnly, (req, res) => {
    const ttl = req.body.deviceTokenTtlDays;
    store.mutate((state) => {
      if (ttl !== undefined) {
        if (ttl === null || ttl === '') delete state.settings.deviceTokenTtlDays;
        else state.settings.deviceTokenTtlDays = Math.max(0, Number(ttl) || 0);
      }
      if (typeof req.body.notificationsEnabled === 'boolean') state.settings.notificationsEnabled = req.body.notificationsEnabled;
      if (req.body.deliveryRetentionDays !== undefined) {
        const retention = req.body.deliveryRetentionDays;
        if (retention === null || retention === '') delete state.settings.deliveryRetentionDays;
        else state.settings.deliveryRetentionDays = Math.max(0, Number(retention) || 0);
      }
      if (typeof req.body.discoveryEnabled === 'boolean') state.settings.discoveryEnabled = req.body.discoveryEnabled;
    });
    store.persist();
    sweepDeliveries();
    res.json({ settings: store.state.settings });
  });

  // R16：交付完成 N 天后自动清理归档包；记录与校验值永久保留，失败/未完成不清理
  function sweepDeliveries() {
    const retentionDays = store.state.settings.deliveryRetentionDays ?? 30;
    if (!retentionDays || retentionDays <= 0) return;
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    let cleaned = 0;
    for (const delivery of store.state.deliveries) {
      if (delivery.status !== 'completed' || !delivery.archivePath || delivery.archiveCleanedAt) continue;
      if (new Date(delivery.completedAt || delivery.createdAt).getTime() > cutoff) continue;
      try { fs.rmSync(delivery.archivePath, { force: true }); } catch (_) { continue; }
      store.mutate(() => { delivery.archiveCleanedAt = now(); });
      cleaned += 1;
    }
    if (cleaned) {
      store.persist();
      hub.emit('delivery.updated', { cleaned }, { adminOnly: true });
    }
  }
  const deliverySweeper = setInterval(sweepDeliveries, Number(options.deliverySweepMs ?? 6 * 60 * 60 * 1000));
  if (typeof deliverySweeper.unref === 'function') deliverySweeper.unref();
  const initialSweep = setTimeout(sweepDeliveries, 2500);
  if (typeof initialSweep.unref === 'function') initialSweep.unref();

  app.post('/api/devices/revoke-all', adminOnly, (req, res) => {
    let count = 0;
    store.mutate((state) => {
      for (const device of state.devices) {
        if (!device.revokedAt) { device.revokedAt = now(); count += 1; }
      }
    });
    store.persist();
    clearDeviceTickets();
    recordSecurityEvent('devices_revoked', `已一键撤销全部 ${count} 台设备的授权。`);
    hub.emit('device.revoked', { all: true }, {});
    res.json({ revoked: count });
  });

  app.post('/api/devices/heartbeat', deviceAuth, (req, res) => res.json({ device: publicDevice(req.device), serverTime: now() }));
  app.delete('/api/devices/:id', adminOnly, (req, res) => {
    const device = store.state.devices.find((item) => item.id === req.params.id);
    if (!device) return errorResponse(res, 404, 'DEVICE_NOT_FOUND', '找不到该设备。');
    store.mutate(() => { device.revokedAt = now(); });
    store.persist();
    clearDeviceTickets(device.id);
    hub.emit('device.revoked', { deviceId: device.id }, { deviceIds: [device.id] });
    res.status(204).end();
  });

  // R2：版本创建异步化——校验同步完成后立即返回 202 + jobId，快照复制与哈希在后台流水线执行。
  const versionJobs = new Map();
  function activeJobForProject(projectId) {
    for (const job of versionJobs.values()) {
      if (job.projectId === projectId && job.status === 'running') return job;
    }
    return null;
  }
  function publicJobs() {
    return [...versionJobs.values()].map(({ cancel, ...job }) => job);
  }

  app.post('/api/versions', adminOnly, requireWorkspace, asyncRoute(async (req, res) => {
    const project = store.state.projects.find((item) => item.id === req.body.projectId);
    if (!project) return errorResponse(res, 404, 'PROJECT_NOT_FOUND', '请先选择项目。');
    if (activeJobForProject(project.id)) return errorResponse(res, 409, 'SNAPSHOT_IN_PROGRESS', '该项目已有版本正在生成，请等待完成或先取消。');
    const staged = store.state.stagedFiles.filter((item) => item.projectId === project.id);
    if (!staged.length) return errorResponse(res, 400, 'FILES_REQUIRED', '请先选择至少一个待审文件。');
    const assignedDeviceIds = [...new Set(req.body.deviceIds || [])].filter((id) => store.state.devices.some((device) => device.id === id && !device.revokedAt && device.capabilities.review));
    if (!assignedDeviceIds.length) return errorResponse(res, 400, 'REVIEWER_REQUIRED', '请选择至少一台已授权的审核设备。');
    for (const file of staged) {
      if (!fs.existsSync(file.sourcePath)) return errorResponse(res, 409, 'SOURCE_CHANGED', `文件“${file.displayName}”已不存在，请重新选择。`);
      const current = fs.statSync(file.sourcePath);
      if (current.size !== file.size || current.mtime.toISOString() !== file.modifiedAt) {
        return errorResponse(res, 409, 'SOURCE_CHANGED', `文件“${file.displayName}”在选择后发生了变化，请重新选择以确认本次版本。`);
      }
    }
    const projectVersions = store.state.versions.filter((item) => item.projectId === project.id);
    const number = projectVersions.reduce((max, item) => Math.max(max, item.number), 0) + 1;
    const label = `V${String(number).padStart(2, '0')}`;
    const versionId = store.id('version');
    // R17：内容寻址对象库——重复内容跨版本只存一份
    const objectsDir = path.join(store.dataDir, 'objects');
    fs.mkdirSync(objectsDir, { recursive: true });
    if (typeof fs.statfsSync === 'function') {
      const disk = fs.statfsSync(objectsDir);
      const available = Number(disk.bavail) * Number(disk.bsize);
      const required = staged.reduce((total, file) => total + Number(file.size || 0), 0) + 10 * 1024 * 1024;
      if (available < required) return errorResponse(res, 507, 'WORKSPACE_SPACE_LOW', `工作区空间不足，至少还需要 ${Math.ceil(required / 1024 / 1024)} MB。`);
    }
    const used = new Set();
    const planned = staged.map((stagedFile) => ({ ...stagedFile, relativePath: uniqueRelativePath(stagedFile.relativePath, used) }));
    const stagedIds = new Set(staged.map((item) => item.id));
    const notes = String(req.body.notes || '');
    const totalBytes = staged.reduce((total, file) => total + Number(file.size || 0), 0);
    const jobId = store.id('job');
    const job = { id: jobId, projectId: project.id, label, status: 'running', startedAt: now(), progress: { totalBytes, doneBytes: 0, fileCount: planned.length, fileIndex: 0, currentFile: planned[0]?.displayName || '' } };
    versionJobs.set(jobId, job);
    const snapshot = createSnapshotJob({
      files: planned.map((item) => ({ sourcePath: item.sourcePath, size: item.size, displayName: item.displayName })),
      objectsDir,
      onProgress: (progress) => {
        job.progress = { totalBytes: progress.totalBytes, doneBytes: progress.doneBytes, fileCount: progress.fileCount, fileIndex: progress.fileIndex, currentFile: progress.currentFile };
        hub.emit('snapshot.progress', { jobId, projectId: project.id, label, ...job.progress }, { adminOnly: true });
      }
    });
    job.cancel = snapshot.cancel;
    const scheduleCleanup = () => { const timer = setTimeout(() => versionJobs.delete(jobId), 60000); if (typeof timer.unref === 'function') timer.unref(); };
    snapshot.promise.then((copied) => {
      const files = copied.map((item, index) => ({
        id: store.id('file'), relativePath: planned[index].relativePath, displayName: item.displayName,
        size: fs.statSync(item.objectPath).size, mime: planned[index].mime, category: planned[index].category,
        sha256: item.sha256, snapshotPath: item.objectPath, sourceModifiedAt: planned[index].modifiedAt
      }));
      const version = { id: versionId, projectId: project.id, number, label, notes, status: 'in_review', assignedDeviceIds, createdAt: now(), files };
      store.mutate((state) => {
        state.versions.push(version);
        state.stagedFiles = state.stagedFiles.filter((item) => !stagedIds.has(item.id));
      });
      store.persist();
      job.status = 'completed';
      job.versionId = version.id;
      hub.emit('snapshot.completed', { jobId, projectId: project.id, versionId: version.id, label }, { adminOnly: true });
      hub.emit('version.created', { versionId: version.id, projectId: project.id, label }, { deviceIds: assignedDeviceIds });
      enqueueDerivedForVersion(version);
      scheduleCleanup();
    }).catch((error) => {
      const cancelled = Boolean(error?.cancelled) || snapshot.signal.aborted;
      job.status = cancelled ? 'cancelled' : 'failed';
      if (!cancelled) job.error = error.message;
      // 只清理本次新建且未被任何版本引用的对象（复用对象保持不动）
      const referenced = new Set();
      for (const existing of store.state.versions) for (const file of existing.files) referenced.add(file.sha256);
      for (const objectPath of snapshot.createdObjects) {
        if (referenced.has(path.basename(objectPath))) continue;
        try { fs.chmodSync(objectPath, 0o644); } catch (_) {}
        try { fs.rmSync(objectPath, { force: true }); } catch (_) {}
      }
      hub.emit(cancelled ? 'snapshot.cancelled' : 'snapshot.failed', { jobId, projectId: project.id, label, message: job.error }, { adminOnly: true });
      scheduleCleanup();
    });
    res.status(202).json({ jobId, label, fileCount: planned.length, totalBytes });
  }));

  app.post('/api/versions/jobs/:jobId/cancel', adminOnly, (req, res) => {
    const job = versionJobs.get(req.params.jobId);
    if (!job || job.status !== 'running') return errorResponse(res, 404, 'JOB_NOT_FOUND', '没有正在进行的版本生成任务。');
    job.cancel();
    res.status(202).json({ ok: true });
  });

  function accessibleVersion(req, versionId) {
    const version = store.state.versions.find((item) => item.id === versionId);
    if (!version) return null;
    if (isLoopback(req)) return version;
    return version.assignedDeviceIds.includes(req.device?.id) ? version : null;
  }

  app.get('/api/review/tasks', deviceAuth, (req, res) => {
    if (!req.device.capabilities.review) return errorResponse(res, 403, 'REVIEW_NOT_ALLOWED', '这台设备未获得审核权限。');
    const versions = store.state.versions.filter((item) => item.assignedDeviceIds.includes(req.device.id)).map((version) => ({
      ...version,
      project: store.state.projects.find((project) => project.id === version.projectId),
      comments: store.state.comments.filter((comment) => comment.versionId === version.id),
      reviews: store.state.reviews.filter((review) => review.versionId === version.id)
    }));
    res.json({ device: publicDevice(req.device), versions });
  });

  app.post('/api/tickets', deviceAuth, (req, res) => {
    const ticket = randomToken();
    if (req.body.scope === 'events') {
      tickets.set(ticket, { scope: 'events', deviceId: req.device.id, issuedAt: Date.now(), activatedAt: null, lastUsedAt: null });
      return res.status(201).json({ ticket, expiresIn: Math.floor(ticketUnusedTtlMs / 1000) });
    }
    const version = accessibleVersion(req, String(req.body.versionId || ''));
    const file = version?.files.find((item) => item.id === req.body.fileId);
    if (!file) return errorResponse(res, 404, 'FILE_NOT_FOUND', '找不到文件，或当前设备没有查看权限。');
    tickets.set(ticket, { scope: 'file', deviceId: req.device.id, versionId: version.id, fileId: file.id, issuedAt: Date.now(), activatedAt: null, lastUsedAt: null });
    res.status(201).json({ ticket, expiresIn: Math.floor(ticketUnusedTtlMs / 1000) });
  });

  const hub = new EventHub();
  // R7/R14：媒体派生服务（转码代理与缩略图），组件缺失时全程降级
  const media = new MediaService({ configDir, dataDir: () => store.dataDir, onEvent: (type, payload) => hub.emit(type, payload, { adminOnly: true }), ...(options.mediaOptions || {}) });
  function enqueueDerivedForVersion(version) {
    if (!media.resolveBinary()) return;
    for (const file of version.files) {
      if (MediaService.wantsThumb(file) && !file.thumbPath) {
        media.enqueue('thumb', version, file, async () => {
          const target = path.join(media.derivedDir(version.id), `${file.id}.thumb.jpg`);
          if (file.category === 'video') await media.makeVideoThumb(file.snapshotPath, target);
          else await media.makeImageThumb(file.snapshotPath, target);
          store.mutate(() => { file.thumbPath = target; });
          hub.emit('media.updated', { versionId: version.id, fileId: file.id, derived: 'thumb' }, { deviceIds: version.assignedDeviceIds });
        });
      }
      const proxyKind = MediaService.proxyKindFor(file);
      if (proxyKind && file.proxyStatus !== 'ready') {
        store.mutate(() => { file.proxyStatus = 'pending'; });
        media.enqueue('proxy', version, file, async (job) => {
          const target = path.join(media.derivedDir(version.id), `${file.id}.proxy.${proxyKind === 'video' ? 'mp4' : 'jpg'}`);
          try {
            if (proxyKind === 'video') {
              await media.makeVideoProxy(file.snapshotPath, target, (percent) => {
                job.progress = percent;
                hub.emit('media.progress', { jobId: job.id, kind: 'proxy', versionId: version.id, fileId: file.id, label: job.label, status: 'running', progress: percent }, { adminOnly: true });
              });
            } else {
              await media.makeImageProxy(file.snapshotPath, target);
            }
            store.mutate(() => { file.proxy = { path: target, kind: proxyKind, mime: proxyKind === 'video' ? 'video/mp4' : 'image/jpeg' }; file.proxyStatus = 'ready'; });
            hub.emit('media.updated', { versionId: version.id, fileId: file.id, derived: 'proxy' }, { deviceIds: version.assignedDeviceIds });
          } catch (error) {
            store.mutate(() => { file.proxyStatus = 'failed'; });
            hub.emit('media.updated', { versionId: version.id, fileId: file.id, derived: 'proxy', failed: true }, { deviceIds: version.assignedDeviceIds });
            throw error;
          }
        });
      }
    }
  }

  app.get('/api/media/status', adminOnly, (req, res) => res.json(media.status()));

  // R20：本机发现到的其他审阅坞实例（接收端“自动发现”列表）
  app.get('/api/discovery/peers', adminOnly, (req, res) => {
    res.json({ enabled: store.state.settings.discoveryEnabled !== false, available: discovery.available, peers: discovery.peersList() });
  });

  app.post('/api/media/install', adminOnly, asyncRoute(async (req, res) => {
    try {
      const result = await media.install();
      for (const version of store.state.versions) enqueueDerivedForVersion(version);
      res.json({ ok: true, binaryPath: result.binaryPath });
    } catch (error) {
      errorResponse(res, 500, 'MEDIA_INSTALL_FAILED', error.message);
    }
  }));

  app.get('/api/events', (req, res) => {
    if (isLoopback(req) && !trustedLocalFailure(req) && !req.query.ticket) {
      hub.subscribe(res, { admin: true });
      return;
    }
    const device = consumeEventsTicket(req.query.ticket);
    if (!device) return errorResponse(res, 403, 'TICKET_INVALID', '事件通道授权已过期，请刷新页面。');
    store.touchDevice(device, now());
    hub.subscribe(res, { deviceId: device.id });
  });

  const contentAccess = (req, res, next) => {
    if (req.query.ticket) {
      const device = consumeTicket(req.query.ticket, req.params.versionId, req.params.fileId);
      if (!device) return errorResponse(res, 403, 'TICKET_INVALID', '预览链接已过期，请刷新页面重新打开。');
      store.touchDevice(device, now());
      req.device = device;
      return next();
    }
    return adminOrAssignedDevice(req, res, next);
  };

  function streamWithRange(req, res, filePath, { mime, downloadName, disposition = 'inline', cacheControl = 'private, no-store', missingMessage = '文件缺失。' }) {
    if (!fs.existsSync(filePath)) return errorResponse(res, 410, 'SNAPSHOT_MISSING', missingMessage);
    const stat = fs.statSync(filePath);
    const range = req.headers.range;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(downloadName)}`);
    res.setHeader('Cache-Control', cacheControl);
    if (!range) {
      res.setHeader('Content-Length', stat.size);
      return fs.createReadStream(filePath).pipe(res);
    }
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    if (!match) return res.status(416).end();
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
    if (start > end || start >= stat.size) return res.status(416).setHeader('Content-Range', `bytes */${stat.size}`).end();
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    res.setHeader('Content-Length', end - start + 1);
    fs.createReadStream(filePath, { start, end }).pipe(res);
  }

  app.get('/api/versions/:versionId/files/:fileId/content', contentAccess, (req, res) => {
    const version = accessibleVersion(req, req.params.versionId);
    const file = version?.files.find((item) => item.id === req.params.fileId);
    if (!file) return errorResponse(res, 404, 'FILE_NOT_FOUND', '找不到文件，或当前设备没有查看权限。');
    streamWithRange(req, res, file.snapshotPath, {
      mime: file.mime,
      downloadName: file.displayName,
      disposition: req.query.download ? 'attachment' : 'inline',
      missingMessage: '版本文件缺失，请联系创作者检查工作区。'
    });
  });

  // R14：缩略图（图片缩图 / 视频首帧）
  app.get('/api/versions/:versionId/files/:fileId/thumb', contentAccess, (req, res) => {
    const version = accessibleVersion(req, req.params.versionId);
    const file = version?.files.find((item) => item.id === req.params.fileId);
    if (!file) return errorResponse(res, 404, 'FILE_NOT_FOUND', '找不到文件，或当前设备没有查看权限。');
    if (!file.thumbPath) return errorResponse(res, 404, 'THUMB_NOT_AVAILABLE', '缩略图尚未生成。');
    streamWithRange(req, res, file.thumbPath, { mime: 'image/jpeg', downloadName: `${file.displayName}.thumb.jpg`, cacheControl: 'private, max-age=3600', missingMessage: '缩略图文件缺失。' });
  });

  // R7：预览代理（浏览器不可播格式的 H.264 / JPEG 版本；正式交付始终使用原件）
  app.get('/api/versions/:versionId/files/:fileId/proxy', contentAccess, (req, res) => {
    const version = accessibleVersion(req, req.params.versionId);
    const file = version?.files.find((item) => item.id === req.params.fileId);
    if (!file) return errorResponse(res, 404, 'FILE_NOT_FOUND', '找不到文件，或当前设备没有查看权限。');
    if (!file.proxy?.path) return errorResponse(res, 404, 'PROXY_NOT_AVAILABLE', '预览代理尚未生成。');
    streamWithRange(req, res, file.proxy.path, { mime: file.proxy.mime, downloadName: `${file.displayName}.preview`, cacheControl: 'private, max-age=3600', missingMessage: '预览代理文件缺失。' });
  });

  // R14：批量签发同版本多个文件的预览票据（供缩略图列表一次取齐）
  app.post('/api/tickets/batch', deviceAuth, (req, res) => {
    const version = accessibleVersion(req, String(req.body.versionId || ''));
    if (!version) return errorResponse(res, 404, 'VERSION_NOT_FOUND', '找不到版本，或当前设备没有权限。');
    const fileIds = Array.isArray(req.body.fileIds) ? req.body.fileIds.slice(0, 200) : [];
    const issued = {};
    for (const fileId of fileIds) {
      const file = version.files.find((item) => item.id === fileId);
      if (!file) continue;
      const ticket = randomToken();
      tickets.set(ticket, { scope: 'file', deviceId: req.device.id, versionId: version.id, fileId: file.id, issuedAt: Date.now(), activatedAt: null, lastUsedAt: null });
      issued[file.id] = ticket;
    }
    res.status(201).json({ tickets: issued, expiresIn: Math.floor(ticketUnusedTtlMs / 1000) });
  });

  app.post('/api/versions/:versionId/comments', adminOrDeviceWrite, (req, res) => {
    const version = accessibleVersion(req, req.params.versionId);
    const file = version?.files.find((item) => item.id === req.body.fileId);
    if (!file) return errorResponse(res, 404, 'FILE_NOT_FOUND', '找不到文件，或当前设备没有评论权限。');
    const body = String(req.body.body || '').trim();
    if (!body) return errorResponse(res, 400, 'COMMENT_REQUIRED', '请输入评论内容。');
    const timecode = req.body.timecode === null || req.body.timecode === undefined ? null : Math.max(0, Number(req.body.timecode));
    if (timecode !== null && file.category !== 'video' && file.category !== 'audio') return errorResponse(res, 400, 'TIMECODE_NOT_SUPPORTED', '只有视频和音频评论可以包含时间码。');
    // R9：时间码评论可附带估算 fps，用于“时:分:秒:帧”展示（无效值静默丢弃，退化为秒显示）
    const fpsRaw = Number(req.body.fps);
    const fps = timecode !== null && Number.isFinite(fpsRaw) && fpsRaw >= 1 && fpsRaw <= 240 ? Math.round(fpsRaw * 1000) / 1000 : undefined;
    // R13：单层回复
    let parentId = null;
    if (req.body.parentId) {
      const parent = store.state.comments.find((item) => item.id === req.body.parentId);
      if (!parent || parent.versionId !== version.id || parent.fileId !== file.id) return errorResponse(res, 404, 'PARENT_COMMENT_NOT_FOUND', '要回复的评论不存在。');
      if (parent.parentId) return errorResponse(res, 400, 'REPLY_DEPTH_EXCEEDED', '只支持一层回复。');
      parentId = parent.id;
    }
    // R8：图片区域标注（仅图片文件、仅顶层评论）
    const annotation = sanitizeAnnotation(req.body.annotation);
    if (!annotation.ok) return errorResponse(res, 400, 'ANNOTATION_INVALID', '标注数据无效。');
    if (annotation.value && file.category !== 'image') return errorResponse(res, 400, 'ANNOTATION_NOT_SUPPORTED', '只有图片评论可以包含区域标注。');
    if (annotation.value && parentId) return errorResponse(res, 400, 'ANNOTATION_NOT_SUPPORTED', '回复不支持附加标注。');
    const author = req.creatorAuthor ? { deviceId: 'creator', deviceName: '创作者' } : { deviceId: req.device.id, deviceName: req.device.name };
    const comment = { id: store.id('comment'), versionId: version.id, fileId: file.id, ...author, body, timecode, createdAt: now() };
    if (parentId) comment.parentId = parentId;
    if (annotation.value) comment.annotation = annotation.value;
    if (fps !== undefined) comment.fps = fps;
    store.mutate((state) => state.comments.push(comment));
    hub.emit('comment.created', { versionId: version.id, fileId: file.id, commentId: comment.id, deviceName: comment.deviceName }, { deviceIds: version.assignedDeviceIds });
    res.status(201).json(comment);
  });

  // R13：已解决标记——创作者与评论者本人可标
  app.post('/api/comments/:id/resolution', adminOrDeviceWrite, (req, res) => {
    const comment = store.state.comments.find((item) => item.id === req.params.id);
    if (!comment) return errorResponse(res, 404, 'COMMENT_NOT_FOUND', '找不到该评论。');
    const version = store.state.versions.find((item) => item.id === comment.versionId);
    if (!req.creatorAuthor) {
      if (!version?.assignedDeviceIds.includes(req.device.id)) return errorResponse(res, 403, 'COMMENT_FORBIDDEN', '当前设备没有该版本的权限。');
      if (comment.deviceId !== req.device.id) return errorResponse(res, 403, 'RESOLVE_FORBIDDEN', '只有创作者或评论者本人可以更改解决状态。');
    }
    if (comment.parentId) return errorResponse(res, 400, 'RESOLVE_NOT_SUPPORTED', '回复不支持单独标记，请标记原评论。');
    const resolved = Boolean(req.body.resolved);
    store.mutate(() => {
      if (resolved) {
        comment.resolvedAt = now();
        comment.resolvedBy = req.creatorAuthor ? '创作者' : req.device.name;
      } else {
        delete comment.resolvedAt;
        delete comment.resolvedBy;
      }
    });
    hub.emit('comment.updated', { versionId: comment.versionId, fileId: comment.fileId, commentId: comment.id, resolved }, { deviceIds: version?.assignedDeviceIds || [] });
    res.json(comment);
  });

  app.post('/api/versions/:versionId/reviews', deviceAuth, (req, res) => {
    const version = accessibleVersion(req, req.params.versionId);
    const file = version?.files.find((item) => item.id === req.body.fileId);
    if (!file) return errorResponse(res, 404, 'FILE_NOT_FOUND', '找不到文件，或当前设备没有审核权限。');
    const status = req.body.status === 'approved' ? 'approved' : req.body.status === 'needs_changes' ? 'needs_changes' : null;
    if (!status) return errorResponse(res, 400, 'REVIEW_STATUS_INVALID', '请选择“审核通过”或“需要修改”。');
    const review = { id: store.id('review'), versionId: version.id, fileId: file.id, deviceId: req.device.id, deviceName: req.device.name, status, note: String(req.body.note || ''), createdAt: now() };
    store.mutate((state) => {
      state.reviews = state.reviews.filter((item) => !(item.versionId === version.id && item.fileId === file.id && item.deviceId === req.device.id));
      state.reviews.push(review);
      const relevant = state.reviews.filter((item) => item.versionId === version.id);
      const latestByFile = version.files.map((versionFile) => relevant.filter((item) => item.fileId === versionFile.id));
      if (latestByFile.some((items) => items.some((item) => item.status === 'needs_changes'))) version.status = 'changes_requested';
      else if (version.files.every((versionFile) => version.assignedDeviceIds.every((deviceId) => relevant.some((item) => item.fileId === versionFile.id && item.deviceId === deviceId && item.status === 'approved')))) { version.status = 'approved'; version.approvedAt = now(); }
      else version.status = 'in_review';
    });
    hub.emit('review.submitted', { versionId: version.id, fileId: file.id, versionStatus: version.status, deviceName: review.deviceName }, { deviceIds: version.assignedDeviceIds });
    res.status(201).json({ review, versionStatus: version.status, approvedAt: version.approvedAt });
  });

  app.post('/api/deliveries', adminOnly, requireWorkspace, asyncRoute(async (req, res) => {
    const version = store.state.versions.find((item) => item.id === req.body.versionId);
    const receiver = store.state.devices.find((item) => item.id === req.body.deviceId && !item.revokedAt && item.capabilities.receiveFiles);
    if (!version) return errorResponse(res, 404, 'VERSION_NOT_FOUND', '找不到要交付的版本。');
    if (version.status !== 'approved') return errorResponse(res, 409, 'VERSION_NOT_APPROVED', '只有审核通过的具体版本才能正式交付。');
    if (!receiver) return errorResponse(res, 400, 'RECEIVER_REQUIRED', '请选择已授权且具备接收能力的电脑。');
    if (!publicDevice(receiver).online) return errorResponse(res, 409, 'RECEIVER_OFFLINE', '接收电脑当前离线，请重新连接后再试。');
    const integrity = await verifyVersion(version);
    if (!integrity.ok) return errorResponse(res, 409, 'VERSION_INTEGRITY_FAILED', `批准版本校验失败：${integrity.file.relativePath}（${integrity.reason}）。`);
    const project = store.state.projects.find((item) => item.id === version.projectId);
    const delivery = { id: store.id('delivery'), projectId: project.id, versionId: version.id, versionLabel: version.label, deviceId: receiver.id, receiverName: receiver.name, status: 'preparing', createdAt: now() };
    store.mutate((state) => state.deliveries.push(delivery));
    try {
      Object.assign(delivery, await createArchive(version, project, store, delivery.id), { status: 'ready', readyAt: now() });
      store.persist();
      hub.emit('delivery.updated', { deliveryId: delivery.id, status: delivery.status }, { deviceIds: [receiver.id] });
      res.status(201).json(delivery);
    } catch (error) {
      Object.assign(delivery, { status: 'failed', error: error.message, failedAt: now() }); store.persist();
      hub.emit('delivery.updated', { deliveryId: delivery.id, status: delivery.status }, { adminOnly: true });
      errorResponse(res, 500, 'DELIVERY_PREPARE_FAILED', '交付文件准备失败，可以稍后重试。', error.message);
    }
  }));

  app.get('/api/receiver/deliveries', deviceAuth, (req, res) => {
    if (!req.device.capabilities.receiveFiles) return errorResponse(res, 403, 'RECEIVE_NOT_ALLOWED', '这台设备未获得文件接收权限。');
    const deliveries = store.state.deliveries.filter((item) => item.deviceId === req.device.id).map((delivery) => ({
      ...delivery, archivePath: undefined,
      project: store.state.projects.find((item) => item.id === delivery.projectId)
    }));
    res.json({ device: publicDevice(req.device), deliveries });
  });

  app.get('/api/receiver/deliveries/:id/archive', deviceAuth, asyncRoute(async (req, res) => {
    const delivery = store.state.deliveries.find((item) => item.id === req.params.id && item.deviceId === req.device.id);
    if (!delivery || delivery.status !== 'ready') return errorResponse(res, 404, 'DELIVERY_NOT_READY', '交付文件尚未准备好或不属于这台设备。');
    // R15：交付包支持 Range，弱网中断后接收端可从断点续传
    streamWithRange(req, res, delivery.archivePath, {
      mime: 'application/zip',
      downloadName: `${sanitizeSegment(delivery.versionLabel)}-正式交付.zip`,
      disposition: 'attachment',
      missingMessage: '交付包已丢失，请让创作者重新发起交付。'
    });
  }));

  app.post('/api/receiver/deliveries/:id/complete', deviceAuth, (req, res) => {
    const delivery = store.state.deliveries.find((item) => item.id === req.params.id && item.deviceId === req.device.id);
    if (!delivery) return errorResponse(res, 404, 'DELIVERY_NOT_FOUND', '找不到这条交付任务。');
    if (req.body.sha256 !== delivery.archiveSha256) {
      delivery.status = 'ready'; delivery.lastError = '接收文件校验值不一致，请重新接收'; delivery.lastAttemptAt = now(); store.persist();
      return errorResponse(res, 409, 'DELIVERY_CHECKSUM_MISMATCH', '文件接收不完整，校验失败，请重新接收。');
    }
    Object.assign(delivery, { status: 'completed', completedAt: now(), savedPath: String(req.body.savedPath || '') });
    store.persist();
    hub.emit('delivery.completed', { deliveryId: delivery.id }, { adminOnly: true });
    res.json(delivery);
  });

  // R19：审核报告导出——可脱离软件独立存档、打开与打印
  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }
  function reportTimecode(seconds, fps) {
    if (seconds === null || seconds === undefined) return '';
    const safe = Math.max(0, Number(seconds) || 0);
    let whole = Math.floor(safe);
    if (!fps) {
      const m = Math.floor(whole / 60); const s = whole % 60;
      return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    let frame = Math.round((safe - whole) * fps);
    if (frame >= Math.round(fps)) { frame = 0; whole += 1; }
    const h = Math.floor(whole / 3600); const m = Math.floor((whole % 3600) / 60); const s = whole % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}:${String(frame).padStart(2, '0')}`;
  }
  function annotationSvg(annotation) {
    if (!annotation) return '';
    let shape = '';
    if (annotation.type === 'rect') {
      shape = `<rect x="${(annotation.x * 100).toFixed(1)}" y="${(annotation.y * 62).toFixed(1)}" width="${(annotation.w * 100).toFixed(1)}" height="${(annotation.h * 62).toFixed(1)}" fill="rgba(239,91,50,.18)" stroke="#ef5b32" stroke-width="1.6"/>`;
    } else if (annotation.type === 'path' && annotation.points?.length > 1) {
      const points = annotation.points.map((point) => `${(point[0] * 100).toFixed(1)},${(point[1] * 62).toFixed(1)}`).join(' ');
      shape = `<polyline points="${points}" fill="none" stroke="#ef5b32" stroke-width="1.6"/>`;
    }
    return `<svg class="annotation" viewBox="0 0 100 62" width="110" height="68"><rect x="0" y="0" width="100" height="62" fill="#eceae2" stroke="#c9c5b8" stroke-width="1"/>${shape}</svg>`;
  }

  app.get('/api/versions/:versionId/report', adminOnly, (req, res) => {
    const version = store.state.versions.find((item) => item.id === req.params.versionId);
    if (!version) return errorResponse(res, 404, 'VERSION_NOT_FOUND', '找不到该版本。');
    const project = store.state.projects.find((item) => item.id === version.projectId);
    const comments = store.state.comments.filter((item) => item.versionId === version.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const reviews = store.state.reviews.filter((item) => item.versionId === version.id);
    const deliveries = store.state.deliveries.filter((item) => item.versionId === version.id);
    const baseName = `${sanitizeSegment(project?.name || '项目')}_${version.label}_审核报告`;
    if (req.query.format === 'csv') {
      const rows = [['类型', '文件', '设备/作者', '结论或内容', '时间码', '时间', 'SHA-256']];
      for (const file of version.files) {
        const fileReviews = reviews.filter((item) => item.fileId === file.id);
        if (!fileReviews.length) rows.push(['审批', file.relativePath, '', '待审核', '', '', file.sha256]);
        for (const review of fileReviews) rows.push(['审批', file.relativePath, review.deviceName, review.status === 'approved' ? '通过' : '需要修改', '', review.createdAt, file.sha256]);
      }
      for (const comment of comments) {
        const file = version.files.find((item) => item.id === comment.fileId);
        rows.push(['评论' + (comment.parentId ? '回复' : ''), file?.relativePath || '', comment.deviceName, comment.body + (comment.resolvedAt ? '（已解决）' : ''), reportTimecode(comment.timecode, comment.fps), comment.createdAt, '']);
      }
      for (const delivery of deliveries) rows.push(['交付', '', delivery.receiverName, delivery.status === 'completed' ? '已完成' : delivery.status, '', delivery.completedAt || delivery.createdAt, delivery.archiveSha256 || '']);
      const csv = '\ufeff' + rows.map((row) => row.map((cell) => `"${String(cell ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${baseName}.csv`)}`);
      return res.send(csv);
    }
    const fileRows = version.files.map((file) => {
      const fileReviews = reviews.filter((item) => item.fileId === file.id);
      const verdicts = fileReviews.length
        ? fileReviews.map((review) => `${escapeHtml(review.deviceName)} · ${review.status === 'approved' ? '<span class="ok">通过</span>' : '<span class="bad">需要修改</span>'} · ${escapeHtml(review.createdAt)}${review.note ? `<br><small>${escapeHtml(review.note)}</small>` : ''}`).join('<br>')
        : '<span class="muted">待审核</span>';
      return `<tr><td>${escapeHtml(file.relativePath)}</td><td class="num">${(file.size / 1024 / 1024).toFixed(2)} MB</td><td>${verdicts}</td><td class="mono">${escapeHtml(file.sha256)}</td></tr>`;
    }).join('');
    const commentBlocks = comments.filter((item) => !item.parentId).map((comment) => {
      const file = version.files.find((item) => item.id === comment.fileId);
      const replies = comments.filter((item) => item.parentId === comment.id);
      return `<div class="comment"><div class="meta">${escapeHtml(comment.deviceName)} · ${escapeHtml(file?.displayName || '')} · ${escapeHtml(comment.createdAt)}${comment.timecode != null ? ` · <span class="mono">${reportTimecode(comment.timecode, comment.fps)}</span>` : ''}${comment.resolvedAt ? ' · <span class="ok">已解决</span>' : ''}</div>${annotationSvg(comment.annotation)}<p>${escapeHtml(comment.body)}</p>${replies.map((reply) => `<div class="reply"><div class="meta">${escapeHtml(reply.deviceName)} · ${escapeHtml(reply.createdAt)}</div><p>${escapeHtml(reply.body)}</p></div>`).join('')}</div>`;
    }).join('') || '<p class="muted">本版没有评论。</p>';
    const deliveryRows = deliveries.map((delivery) => `<tr><td>${escapeHtml(delivery.receiverName)}</td><td>${escapeHtml(delivery.status === 'completed' ? '已完成' : delivery.status)}</td><td>${escapeHtml(delivery.completedAt || delivery.createdAt)}</td><td>${escapeHtml(delivery.savedPath || '')}</td><td class="mono">${escapeHtml(delivery.archiveSha256 || '')}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">本版尚未正式交付。</td></tr>';
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(project?.name || '')} ${version.label} 审核报告</title><style>
      body { font: 14px/1.7 "Segoe UI", "Microsoft YaHei", sans-serif; color: #1d1e1a; margin: 40px auto; max-width: 960px; padding: 0 20px; }
      h1 { font-size: 26px; margin-bottom: 4px; } h2 { font-size: 18px; margin: 28px 0 10px; border-bottom: 1px solid #ddd; padding-bottom: 6px; }
      table { border-collapse: collapse; width: 100%; font-size: 13px; } th, td { border: 1px solid #d8d5cb; padding: 7px 9px; text-align: left; vertical-align: top; }
      th { background: #f2efe8; } .mono { font-family: Consolas, monospace; font-size: 11px; word-break: break-all; } .num { text-align: right; white-space: nowrap; }
      .muted { color: #8a8578; } .ok { color: #2e7d4f; font-weight: 600; } .bad { color: #c0392b; font-weight: 600; }
      .comment { border: 1px solid #e2dfd5; padding: 10px 14px; margin: 10px 0; } .comment .meta { font-size: 12px; color: #8a8578; margin-bottom: 4px; }
      .reply { margin: 8px 0 0 22px; border-left: 3px solid #e2dfd5; padding-left: 10px; } .annotation { float: right; margin-left: 12px; }
      .headline { color: #8a8578; font-size: 13px; } @media print { body { margin: 10mm; } .comment { break-inside: avoid; } }
    </style></head><body>
    <h1>审核报告 · ${escapeHtml(project?.name || '')} ${version.label}</h1>
    <p class="headline">品牌 ${escapeHtml(project?.brand || '—')} · 项目日期 ${escapeHtml(project?.date || '—')} · 版本创建于 ${escapeHtml(version.createdAt)} · 状态：${escapeHtml(version.status === 'approved' ? `已全部通过（${version.approvedAt || ''}）` : version.status === 'changes_requested' ? '需要修改' : '审核中')}${version.notes ? ` · 版本说明：${escapeHtml(version.notes)}` : ''}</p>
    <p class="headline">报告生成时间 ${escapeHtml(now())} · 由审阅坞导出，可独立存档与打印；文件校验值与交付清单一致。</p>
    <h2>文件与逐项审批（${version.files.length} 个文件）</h2>
    <table><thead><tr><th>文件</th><th>大小</th><th>审批人 · 结论 · 时间</th><th>SHA-256</th></tr></thead><tbody>${fileRows}</tbody></table>
    <h2>评论记录（${comments.length} 条）</h2>${commentBlocks}
    <h2>交付记录</h2>
    <table><thead><tr><th>接收方</th><th>状态</th><th>时间</th><th>保存位置</th><th>交付包 SHA-256</th></tr></thead><tbody>${deliveryRows}</tbody></table>
    </body></html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${baseName}.html`)}`);
    res.send(html);
  });

  app.use(express.static(path.join(__dirname, '..', '..', 'public'), { extensions: ['html'] }));
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    res.sendFile(path.join(__dirname, '..', '..', 'public', 'index.html'));
  });
  app.use((error, req, res, next) => {
    console.error(error);
    if (res.headersSent) return next(error);
    errorResponse(res, 500, 'INTERNAL_ERROR', '操作没有完成，请稍后重试。', process.env.NODE_ENV === 'development' ? error.stack : error.message);
  });

  const server = http.createServer(app);
  const candidatePorts = [requestedPort];
  if (requestedPort === 41733) {
    for (let candidate = 41734; candidate <= 41743; candidate += 1) candidatePorts.push(candidate);
  }
  if (!candidatePorts.includes(0)) candidatePorts.push(0);
  let lastListenError = null;
  let listening = false;
  for (const candidate of candidatePorts) {
    try {
      await new Promise((resolve, reject) => {
        const onListening = () => { server.removeListener('error', onError); resolve(); };
        const onError = (error) => { server.removeListener('listening', onListening); reject(error); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(candidate, '0.0.0.0');
      });
      listening = true;
      break;
    } catch (error) {
      if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error;
      lastListenError = error;
    }
  }
  if (!listening) throw lastListenError || new Error('没有可用的服务端口');
  const actualPort = server.address().port;
  const urls = lanAddresses(actualPort);
  app.locals.urls = urls;
  // R14：启动后为历史版本补齐缺失的派生文件（组件可用时）
  const backfillTimer = setTimeout(() => {
    try { for (const version of store.state.versions) enqueueDerivedForVersion(version); } catch (_) {}
  }, 1500);
  if (typeof backfillTimer.unref === 'function') backfillTimer.unref();
  // R20：启动局域网发现信标（设置可关；网络受限时静默降级）
  const discovery = new DiscoveryService({
    getInfo: () => ({ name: os.hostname(), port: actualPort, urls }),
    isEnabled: () => store.state.settings.discoveryEnabled !== false,
    ...(options.discoveryOptions || {})
  });
  if (options.discovery !== false) discovery.start();
  return { app, server, store, hub, discovery, port: actualPort, urls, close: () => new Promise((resolve) => { clearInterval(ticketSweeper); clearInterval(deliverySweeper); discovery.stop(); hub.close(); store.dispose(); server.close(resolve); }) };
}

module.exports = { createReviewDockServer, verifyVersion };
