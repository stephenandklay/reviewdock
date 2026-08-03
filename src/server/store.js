const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA_VERSION = 2;

const EMPTY_STATE = () => ({
  schemaVersion: SCHEMA_VERSION,
  settings: { activeProjectId: null },
  projects: [],
  devices: [],
  invites: [],
  stagedFiles: [],
  versions: [],
  comments: [],
  reviews: [],
  deliveries: [],
  pendingClaims: [],
  securityEvents: []
});

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`无法读取 ${file}:`, error);
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(temp, file);
}

// 进程退出时兜底刷盘：模块级只注册一次，避免测试中多实例堆积监听器。
const activeStores = new Set();
let exitHookInstalled = false;
function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const store of activeStores) {
      try { store.flushSync(); } catch (_) {}
    }
  });
}

class Store {
  constructor(configDir, options = {}) {
    this.configDir = configDir;
    this.flushDelayMs = Number(options.flushDelayMs ?? 200);
    this.heartbeatFlushMs = Number(options.heartbeatFlushMs ?? 30000);
    fs.mkdirSync(configDir, { recursive: true });
    this.bootstrapFile = path.join(configDir, 'bootstrap.json');
    this.bootstrap = readJson(this.bootstrapFile, { workspace: null });
    this.stats = { writes: { state: 0, comments: 0, reviews: 0 } };
    this._dirty = false;
    this._heartbeatDirty = false;
    this._flushTimer = null;
    this._heartbeatTimer = setInterval(() => {
      if (this._heartbeatDirty) {
        this._heartbeatDirty = false;
        this.writeMainState();
      }
    }, this.heartbeatFlushMs);
    if (typeof this._heartbeatTimer.unref === 'function') this._heartbeatTimer.unref();
    this.state = this.bootstrap.workspace ? this.loadWorkspaceState(this.bootstrap.workspace) : EMPTY_STATE();
    activeStores.add(this);
    installExitHook();
  }

  stateFiles(dataDir = this.dataDir) {
    return {
      main: path.join(dataDir, 'state.json'),
      comments: path.join(dataDir, 'comments.json'),
      reviews: path.join(dataDir, 'reviews.json'),
      backup: path.join(dataDir, 'state.v1.bak')
    };
  }

  loadWorkspaceState(workspace) {
    const files = this.stateFiles(path.join(workspace, '.reviewdock'));
    const main = readJson(files.main, null);
    if (!main) return EMPTY_STATE();
    if (!main.schemaVersion || main.schemaVersion < SCHEMA_VERSION) return this.migrateLegacyState(files, main);
    let comments = readJson(files.comments, null);
    let reviews = readJson(files.reviews, null);
    if (comments === null || reviews === null) {
      // 主文件已是 v2 但拆分文件缺失：从迁移备份自愈，避免评论与审批记录静默丢失。
      const backup = readJson(files.backup, null);
      if (comments === null) comments = Array.isArray(backup?.comments) ? backup.comments : [];
      if (reviews === null) reviews = Array.isArray(backup?.reviews) ? backup.reviews : [];
      console.error('检测到拆分状态文件缺失，已尝试从备份恢复评论与审批记录。');
    }
    return { ...EMPTY_STATE(), ...main, comments, reviews };
  }

  migrateLegacyState(files, legacy) {
    const state = { ...EMPTY_STATE(), ...legacy, schemaVersion: SCHEMA_VERSION };
    const created = [];
    try {
      fs.copyFileSync(files.main, files.backup);
      writeJsonAtomic(files.comments, state.comments);
      created.push(files.comments);
      writeJsonAtomic(files.reviews, state.reviews);
      created.push(files.reviews);
      const { comments: _comments, reviews: _reviews, ...main } = state;
      writeJsonAtomic(files.main, main);
      console.log(`状态文件已迁移到 v${SCHEMA_VERSION}（原文件备份为 state.v1.bak）。`);
    } catch (error) {
      for (const file of created) fs.rmSync(file, { force: true });
      console.error('状态迁移失败，本次继续以旧格式内存运行，下次写入时自动重试：', error.message);
    }
    return state;
  }

  get workspace() {
    return this.bootstrap.workspace;
  }

  get dataDir() {
    return this.workspace ? path.join(this.workspace, '.reviewdock') : this.configDir;
  }

  setWorkspace(workspace) {
    const resolved = path.resolve(workspace);
    fs.mkdirSync(resolved, { recursive: true });
    fs.accessSync(resolved, fs.constants.R_OK | fs.constants.W_OK);
    this.bootstrap.workspace = resolved;
    writeJsonAtomic(this.bootstrapFile, this.bootstrap);
    this.state = this.loadWorkspaceState(resolved);
    this.persist();
    return resolved;
  }

  writeMainState() {
    if (!this.workspace) return;
    const files = this.stateFiles();
    const { comments: _comments, reviews: _reviews, ...main } = this.state;
    writeJsonAtomic(files.main, main);
    this.stats.writes.state += 1;
  }

  writeSplitState() {
    if (!this.workspace) return;
    const files = this.stateFiles();
    writeJsonAtomic(files.comments, this.state.comments);
    this.stats.writes.comments += 1;
    writeJsonAtomic(files.reviews, this.state.reviews);
    this.stats.writes.reviews += 1;
  }

  // 立即把全部状态落盘（拆分文件在前、主文件在后，主文件的 schemaVersion 始终最后生效）。
  persist() {
    if (!this.workspace) return;
    if (this._flushTimer) { clearTimeout(this._flushTimer); this._flushTimer = null; }
    this._dirty = false;
    this._heartbeatDirty = false;
    this.writeSplitState();
    this.writeMainState();
  }

  flushSync() {
    if (this._dirty) this.persist();
    else if (this._heartbeatDirty) { this._heartbeatDirty = false; this.writeMainState(); }
  }

  scheduleFlush() {
    this._dirty = true;
    if (this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      if (this._dirty) this.persist();
    }, this.flushDelayMs);
    if (typeof this._flushTimer.unref === 'function') this._flushTimer.unref();
  }

  // 业务写入：合并短时间内的多次变更，一次落盘。
  mutate(fn) {
    const result = fn(this.state);
    this.scheduleFlush();
    return result;
  }

  // 高频心跳只更新内存，由低频定时器批量回写主文件。
  touchDevice(device, when) {
    device.lastSeenAt = when || new Date().toISOString();
    this._heartbeatDirty = true;
  }

  dispose() {
    this.flushSync();
    if (this._flushTimer) { clearTimeout(this._flushTimer); this._flushTimer = null; }
    clearInterval(this._heartbeatTimer);
    activeStores.delete(this);
  }

  id(prefix) {
    return `${prefix}_${crypto.randomUUID()}`;
  }
}

module.exports = { Store, EMPTY_STATE, writeJsonAtomic, SCHEMA_VERSION };
