const express = require('express');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const multer = require('multer');
const archiver = require('archiver');
const QRCode = require('qrcode');
const { Store } = require('./store');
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
function lanAddresses(port) {
  const urls = [`http://127.0.0.1:${port}`];
  for (const values of Object.values(os.networkInterfaces())) {
    for (const item of values || []) {
      if (item.family === 'IPv4' && !item.internal) urls.push(`http://${item.address}:${port}`);
    }
  }
  return [...new Set(urls)];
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
  for (const file of version.files) archive.file(file.snapshotPath, { name: file.relativePath });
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
  const store = new Store(configDir);
  const app = express();
  const upload = multer({ dest: path.join(configDir, 'incoming'), limits: { fileSize: 20 * 1024 * 1024 * 1024 } });

  app.disable('x-powered-by');
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));

  const adminOnly = (req, res, next) => isLoopback(req) ? next() : errorResponse(res, 403, 'CREATOR_LOCAL_ONLY', '创作者管理功能只能在主机桌面程序中使用。');
  const deviceAuth = (req, res, next) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.query.access_token;
    if (!token) return errorResponse(res, 401, 'AUTH_REQUIRED', '请先连接并获得授权。');
    const device = store.state.devices.find((item) => item.tokenHash === tokenHash(token) && !item.revokedAt);
    if (!device) return errorResponse(res, 403, 'AUTH_INVALID', '设备授权已失效，请重新连接。');
    device.lastSeenAt = now();
    store.persist();
    req.device = device;
    req.deviceToken = token;
    next();
  };
  const adminOrAssignedDevice = (req, res, next) => {
    if (isLoopback(req)) return next();
    return deviceAuth(req, res, next);
  };
  const requireWorkspace = (req, res, next) => store.workspace ? next() : errorResponse(res, 409, 'WORKSPACE_REQUIRED', '请先选择工作区。');

  app.get('/api/bootstrap', (req, res) => {
    res.json({
      product: '审阅坞', localCreator: isLoopback(req), workspaceReady: Boolean(store.workspace),
      workspace: isLoopback(req) ? store.workspace : undefined,
      serverTime: now()
    });
  });

  app.get('/api/creator/state', adminOnly, (req, res) => {
    res.json({
      workspace: store.workspace,
      settings: store.state.settings,
      projects: store.state.projects,
      devices: store.state.devices.map(publicDevice),
      invites: store.state.invites.filter((item) => !item.claimedAt && new Date(item.expiresAt) > new Date()),
      stagedFiles: store.state.stagedFiles,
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
      res.json({ workspace: store.setWorkspace(req.body.path) });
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
    const invite = { id: store.id('invite'), code, role, createdAt: now(), expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString() };
    store.mutate((state) => state.invites.push(invite));
    const baseUrl = (req.app.locals.urls || [])[1] || (req.app.locals.urls || [])[0];
    const connectUrl = `${baseUrl}/?pair=${code}`;
    res.status(201).json({ ...invite, connectUrl, qrDataUrl: await QRCode.toDataURL(connectUrl, { margin: 1, width: 320 }) });
  }));

  app.get('/api/pair/:code', (req, res) => {
    const invite = store.state.invites.find((item) => item.code === req.params.code && !item.claimedAt && !item.revokedAt && new Date(item.expiresAt) > new Date());
    if (!invite) return errorResponse(res, 404, 'INVITE_INVALID', '连接码无效或已过期，请让创作者重新生成。');
    res.json({ role: invite.role, expiresAt: invite.expiresAt });
  });

  app.post('/api/pair/:code/claim', (req, res) => {
    const invite = store.state.invites.find((item) => item.code === req.params.code && !item.claimedAt && new Date(item.expiresAt) > new Date());
    if (!invite) return errorResponse(res, 404, 'INVITE_INVALID', '连接码无效或已过期，请让创作者重新生成。');
    const name = String(req.body.name || '').trim();
    if (!name) return errorResponse(res, 400, 'DEVICE_NAME_REQUIRED', '请输入这台设备的名称。');
    const token = randomToken();
    const capabilities = {
      review: invite.role === 'reviewer' || Boolean(req.body.capabilities?.review),
      receiveFiles: invite.role === 'receiver' && Boolean(req.body.capabilities?.nativeFileReceiver)
    };
    const device = { id: store.id('device'), name: name.slice(0, 60), role: invite.role, capabilities, tokenHash: tokenHash(token), pairedAt: now(), lastSeenAt: now() };
    store.mutate((state) => { state.devices.push(device); invite.claimedAt = now(); invite.deviceId = device.id; });
    res.status(201).json({ device: publicDevice(device), token });
  });

  app.post('/api/devices/heartbeat', deviceAuth, (req, res) => res.json({ device: publicDevice(req.device), serverTime: now() }));
  app.delete('/api/devices/:id', adminOnly, (req, res) => {
    const device = store.state.devices.find((item) => item.id === req.params.id);
    if (!device) return errorResponse(res, 404, 'DEVICE_NOT_FOUND', '找不到该设备。');
    store.mutate(() => { device.revokedAt = now(); });
    res.status(204).end();
  });

  app.post('/api/versions', adminOnly, requireWorkspace, asyncRoute(async (req, res) => {
    const project = store.state.projects.find((item) => item.id === req.body.projectId);
    if (!project) return errorResponse(res, 404, 'PROJECT_NOT_FOUND', '请先选择项目。');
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
    const snapshotDir = path.join(store.dataDir, 'versions', project.id, label, 'files');
    fs.mkdirSync(snapshotDir, { recursive: true });
    if (typeof fs.statfsSync === 'function') {
      const disk = fs.statfsSync(snapshotDir);
      const available = Number(disk.bavail) * Number(disk.bsize);
      const required = staged.reduce((total, file) => total + Number(file.size || 0), 0) + 10 * 1024 * 1024;
      if (available < required) return errorResponse(res, 507, 'WORKSPACE_SPACE_LOW', `工作区空间不足，至少还需要 ${Math.ceil(required / 1024 / 1024)} MB。`);
    }
    const files = []; const used = new Set();
    for (const stagedFile of staged) {
      const relativePath = uniqueRelativePath(stagedFile.relativePath, used);
      const snapshotPath = path.join(snapshotDir, ...relativePath.split('/'));
      fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
      fs.copyFileSync(stagedFile.sourcePath, snapshotPath);
      const stat = fs.statSync(snapshotPath);
      files.push({
        id: store.id('file'), relativePath, displayName: stagedFile.displayName, size: stat.size,
        mime: stagedFile.mime, category: stagedFile.category, sha256: await sha256File(snapshotPath), snapshotPath,
        sourceModifiedAt: stagedFile.modifiedAt
      });
      try { fs.chmodSync(snapshotPath, 0o444); } catch (_) {}
    }
    const version = { id: versionId, projectId: project.id, number, label, notes: String(req.body.notes || ''), status: 'in_review', assignedDeviceIds, createdAt: now(), files };
    store.mutate((state) => {
      state.versions.push(version);
      state.stagedFiles = state.stagedFiles.filter((item) => item.projectId !== project.id);
    });
    res.status(201).json(version);
  }));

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

  app.get('/api/versions/:versionId/files/:fileId/content', adminOrAssignedDevice, (req, res) => {
    const version = accessibleVersion(req, req.params.versionId);
    const file = version?.files.find((item) => item.id === req.params.fileId);
    if (!file) return errorResponse(res, 404, 'FILE_NOT_FOUND', '找不到文件，或当前设备没有查看权限。');
    if (!fs.existsSync(file.snapshotPath)) return errorResponse(res, 410, 'SNAPSHOT_MISSING', '版本文件缺失，请联系创作者检查工作区。');
    const stat = fs.statSync(file.snapshotPath);
    const range = req.headers.range;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', file.mime);
    res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(file.displayName)}`);
    res.setHeader('Cache-Control', 'private, no-store');
    if (!range) {
      res.setHeader('Content-Length', stat.size);
      return fs.createReadStream(file.snapshotPath).pipe(res);
    }
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    if (!match) return res.status(416).end();
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
    if (start > end || start >= stat.size) return res.status(416).setHeader('Content-Range', `bytes */${stat.size}`).end();
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    res.setHeader('Content-Length', end - start + 1);
    fs.createReadStream(file.snapshotPath, { start, end }).pipe(res);
  });

  app.post('/api/versions/:versionId/comments', deviceAuth, (req, res) => {
    const version = accessibleVersion(req, req.params.versionId);
    const file = version?.files.find((item) => item.id === req.body.fileId);
    if (!file) return errorResponse(res, 404, 'FILE_NOT_FOUND', '找不到文件，或当前设备没有评论权限。');
    const body = String(req.body.body || '').trim();
    if (!body) return errorResponse(res, 400, 'COMMENT_REQUIRED', '请输入评论内容。');
    const timecode = req.body.timecode === null || req.body.timecode === undefined ? null : Math.max(0, Number(req.body.timecode));
    if (timecode !== null && file.category !== 'video' && file.category !== 'audio') return errorResponse(res, 400, 'TIMECODE_NOT_SUPPORTED', '只有视频和音频评论可以包含时间码。');
    const comment = { id: store.id('comment'), versionId: version.id, fileId: file.id, deviceId: req.device.id, deviceName: req.device.name, body, timecode, createdAt: now() };
    store.mutate((state) => state.comments.push(comment));
    res.status(201).json(comment);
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
      res.status(201).json(delivery);
    } catch (error) {
      Object.assign(delivery, { status: 'failed', error: error.message, failedAt: now() }); store.persist();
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
    if (!fs.existsSync(delivery.archivePath)) return errorResponse(res, 410, 'DELIVERY_ARCHIVE_MISSING', '交付包已丢失，请让创作者重新发起交付。');
    const stat = fs.statSync(delivery.archivePath);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${sanitizeSegment(delivery.versionLabel)}-正式交付.zip`)}`);
    res.setHeader('Cache-Control', 'private, no-store');
    const stream = fs.createReadStream(delivery.archivePath);
    stream.on('error', (error) => {
      if (!res.headersSent) errorResponse(res, 500, 'DELIVERY_READ_FAILED', '读取交付包失败，请重新尝试。', error.message);
      else res.destroy(error);
    });
    stream.pipe(res);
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
    res.json(delivery);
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
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, '0.0.0.0', resolve);
  });
  const actualPort = server.address().port;
  const urls = lanAddresses(actualPort);
  app.locals.urls = urls;
  return { app, server, store, port: actualPort, urls, close: () => new Promise((resolve) => server.close(resolve)) };
}

module.exports = { createReviewDockServer, verifyVersion };
