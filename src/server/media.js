// R7/R14：ffmpeg 可选组件与媒体派生（预览代理、缩略图）。
// 组件不随安装包分发：优先级为 显式配置 > 组件目录 > 系统 PATH；全部缺失时功能整体降级。
const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

const PROXY_VIDEO_EXTENSIONS = new Set(['.mov', '.mkv', '.avi', '.wmv', '.mts', '.m2ts', '.mxf', '.flv']);
const PROXY_IMAGE_EXTENSIONS = new Set(['.heic', '.heif', '.tif', '.tiff']);

function parseFfmpegTime(line, pattern) {
  const match = pattern.exec(line);
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

class MediaService {
  constructor({ configDir, dataDir, onEvent, ffmpegPath, systemLookup = true }) {
    this.configDir = configDir;
    this.dataDir = dataDir; // () => 当前工作区数据目录
    this.onEvent = onEvent || (() => {});
    this.explicitPath = ffmpegPath === undefined ? process.env.REVIEWDOCK_FFMPEG_PATH : ffmpegPath;
    this.systemLookup = systemLookup;
    this.queue = [];
    this.jobs = new Map();
    this.active = null;
    this._resolved = undefined;
  }

  componentDir() {
    return path.join(this.configDir, 'components', 'ffmpeg');
  }

  componentBinaryPath() {
    return path.join(this.componentDir(), process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  }

  manifest() {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.configDir, 'components.json'), 'utf8'));
      const entry = parsed?.ffmpeg;
      return entry?.url && entry?.sha256 ? { url: String(entry.url), sha256: String(entry.sha256).toLowerCase() } : null;
    } catch (_) {
      return null;
    }
  }

  resolveBinary(force = false) {
    if (!force && this._resolved !== undefined) return this._resolved;
    const candidates = [];
    if (this.explicitPath) candidates.push({ path: this.explicitPath, source: 'env' });
    candidates.push({ path: this.componentBinaryPath(), source: 'component' });
    if (this.systemLookup) {
      try {
        const found = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['ffmpeg'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
        if (found) candidates.push({ path: found, source: 'system' });
      } catch (_) {}
    }
    for (const candidate of candidates) {
      try {
        fs.accessSync(candidate.path, fs.constants.X_OK);
        this._resolved = candidate;
        return candidate;
      } catch (_) {}
    }
    this._resolved = null;
    return null;
  }

  status() {
    const resolved = this.resolveBinary();
    return {
      available: Boolean(resolved),
      source: resolved?.source || null,
      binaryPath: resolved?.path || null,
      componentDir: this.componentDir(),
      manifestConfigured: Boolean(this.manifest()),
      queue: [...this.jobs.values()].filter((job) => job.status === 'queued' || job.status === 'running').map(({ id, kind, label, status, progress }) => ({ id, kind, label, status, progress }))
    };
  }

  derivedDir(versionId) {
    return path.join(this.dataDir(), 'derived', versionId);
  }

  static proxyKindFor(file) {
    const ext = path.extname(file.relativePath || file.displayName || '').toLowerCase();
    if (file.category === 'video' && PROXY_VIDEO_EXTENSIONS.has(ext)) return 'video';
    if (file.category === 'image' && PROXY_IMAGE_EXTENSIONS.has(ext)) return 'image';
    return null;
  }

  static wantsThumb(file) {
    return file.category === 'image' || file.category === 'video';
  }

  enqueue(kind, version, file, runner) {
    const key = `${kind}:${file.id}`;
    if (this.jobs.has(key) && ['queued', 'running', 'done'].includes(this.jobs.get(key).status)) return this.jobs.get(key);
    const job = { id: key, kind, versionId: version.id, fileId: file.id, label: `${version.label} · ${file.displayName}`, status: 'queued', progress: 0, runner };
    this.jobs.set(key, job);
    this.queue.push(job);
    this.pump();
    return job;
  }

  async pump() {
    if (this.active || !this.queue.length) return;
    const job = this.queue.shift();
    this.active = job;
    job.status = 'running';
    this.onEvent('media.progress', { jobId: job.id, kind: job.kind, versionId: job.versionId, fileId: job.fileId, label: job.label, status: job.status, progress: 0 });
    try {
      await job.runner(job);
      job.status = 'done';
      job.progress = 100;
    } catch (error) {
      job.status = 'failed';
      job.error = error.message;
    }
    this.onEvent('media.progress', { jobId: job.id, kind: job.kind, versionId: job.versionId, fileId: job.fileId, label: job.label, status: job.status, progress: job.progress, error: job.error });
    this.active = null;
    setImmediate(() => this.pump());
  }

  runFfmpeg(args, { onProgress, timeoutMs = 30 * 60 * 1000 } = {}) {
    const binary = this.resolveBinary();
    if (!binary) return Promise.reject(new Error('ffmpeg 组件不可用'));
    return new Promise((resolve, reject) => {
      const child = spawn(binary.path, ['-hide_banner', '-y', ...args], { windowsHide: true });
      let stderrTail = '';
      let durationSeconds = null;
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('转码超时')); }, timeoutMs);
      child.stderr.on('data', (chunk) => {
        const textChunk = String(chunk);
        stderrTail = (stderrTail + textChunk).slice(-4000);
        if (durationSeconds === null) durationSeconds = parseFfmpegTime(textChunk, /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
        const current = parseFfmpegTime(textChunk, /time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (current !== null && durationSeconds) onProgress?.(Math.max(0, Math.min(99, Math.round((current / durationSeconds) * 100))));
      });
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg 退出码 ${code}：${stderrTail.split('\n').filter(Boolean).slice(-3).join(' / ')}`));
      });
    });
  }

  async makeImageThumb(source, target) {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await this.runFfmpeg(['-i', source, '-vf', "scale='min(480,iw)':-2", '-frames:v', '1', '-q:v', '5', target]);
  }

  async makeVideoThumb(source, target) {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await this.runFfmpeg(['-ss', '0.5', '-i', source, '-vf', "scale='min(480,iw)':-2", '-frames:v', '1', '-q:v', '5', target]);
  }

  async makeVideoProxy(source, target, onProgress) {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await this.runFfmpeg(['-i', source, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-vf', "scale='min(1280,iw)':-2", '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', target], { onProgress });
  }

  async makeImageProxy(source, target) {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await this.runFfmpeg(['-i', source, '-frames:v', '1', '-q:v', '3', target]);
  }

  // 下载组件：流式落盘 → SHA-256 校验 → 安装（zip 内定位 ffmpeg 或直接可执行文件）
  async install() {
    const manifest = this.manifest();
    if (!manifest) throw new Error('尚未配置组件下载地址（components.json）。也可以手动把 ffmpeg 可执行文件放入组件目录。');
    const emit = (phase, extra = {}) => this.onEvent('media.install', { phase, ...extra });
    emit('downloading', { percent: 0 });
    const response = await fetch(manifest.url);
    if (!response.ok || !response.body) throw new Error(`组件下载失败（HTTP ${response.status}）`);
    const total = Number(response.headers.get('content-length') || 0);
    await fs.promises.mkdir(this.componentDir(), { recursive: true });
    const downloadPath = path.join(this.componentDir(), 'download.tmp');
    const hash = crypto.createHash('sha256');
    let received = 0;
    const { Readable } = require('node:stream');
    const source = Readable.fromWeb(response.body);
    source.on('data', (chunk) => {
      hash.update(chunk);
      received += chunk.length;
      if (total) emit('downloading', { percent: Math.round((received / total) * 100) });
    });
    await pipeline(source, fs.createWriteStream(downloadPath));
    const digest = hash.digest('hex');
    if (digest !== manifest.sha256) {
      fs.rmSync(downloadPath, { force: true });
      throw new Error('组件校验失败（SHA-256 不匹配），已删除下载文件。');
    }
    emit('installing');
    const header = Buffer.alloc(4);
    const fd = fs.openSync(downloadPath, 'r');
    fs.readSync(fd, header, 0, 4, 0);
    fs.closeSync(fd);
    const targetBinary = this.componentBinaryPath();
    if (header.slice(0, 2).toString() === 'PK') {
      const extract = require('extract-zip');
      const unpackDir = path.join(this.componentDir(), 'unpack');
      fs.rmSync(unpackDir, { recursive: true, force: true });
      await extract(downloadPath, { dir: unpackDir });
      const wanted = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
      const found = (function walk(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const absolute = path.join(dir, entry.name);
          if (entry.isFile() && entry.name === wanted) return absolute;
          if (entry.isDirectory()) { const nested = walk(absolute); if (nested) return nested; }
        }
        return null;
      })(unpackDir);
      if (!found) { fs.rmSync(unpackDir, { recursive: true, force: true }); fs.rmSync(downloadPath, { force: true }); throw new Error('压缩包中未找到 ffmpeg 可执行文件。'); }
      fs.copyFileSync(found, targetBinary);
      fs.rmSync(unpackDir, { recursive: true, force: true });
    } else {
      fs.copyFileSync(downloadPath, targetBinary);
    }
    fs.rmSync(downloadPath, { force: true });
    try { fs.chmodSync(targetBinary, 0o755); } catch (_) {}
    this.resolveBinary(true);
    emit('completed', { binaryPath: targetBinary });
    return { binaryPath: targetBinary, sha256: digest };
  }
}

module.exports = { MediaService, PROXY_VIDEO_EXTENSIONS, PROXY_IMAGE_EXTENSIONS };
