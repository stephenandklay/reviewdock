// R2/R17：版本快照流水线——内容寻址对象库。
// 先流式哈希源文件；对象已存在则零拷贝复用，否则单遍拷贝+复核哈希后落入 objects/<前2位>/<sha256>。
// 全程可取消，进度按字节回调（哈希与拷贝各计一半权重）。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');

function objectPathFor(objectsDir, sha256) {
  return path.join(objectsDir, sha256.slice(0, 2), sha256);
}

function hashFileStream(source, { signal, onBytes } = {}) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(source, { signal });
    stream.on('data', (chunk) => { hash.update(chunk); if (onBytes) onBytes(chunk.length); });
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function copyFileWithHash(source, target, { signal, onBytes } = {}) {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const hash = crypto.createHash('sha256');
  const read = fs.createReadStream(source);
  read.on('data', (chunk) => { hash.update(chunk); if (onBytes) onBytes(chunk.length); });
  await pipeline(read, fs.createWriteStream(target), { signal });
  return hash.digest('hex');
}

// files: [{ sourcePath, size, displayName }] → 结果补充 { sha256, objectPath, reused }
function createSnapshotJob({ files, objectsDir, onProgress }) {
  const controller = new AbortController();
  const totalWork = files.reduce((sum, file) => sum + Number(file.size || 0), 0) * 2;
  let doneWork = 0;
  let lastEmit = 0;
  const createdObjects = [];
  const state = { totalBytes: Math.max(1, Math.round(totalWork / 2)), doneBytes: 0, fileIndex: 0, fileCount: files.length, currentFile: files[0]?.displayName || '' };
  const emit = (force) => {
    const nowTs = Date.now();
    if (!force && nowTs - lastEmit < 400) return;
    lastEmit = nowTs;
    state.doneBytes = Math.min(state.totalBytes, Math.round(doneWork / 2));
    if (onProgress) onProgress({ ...state });
  };
  const promise = (async () => {
    const results = [];
    for (let index = 0; index < files.length; index += 1) {
      if (controller.signal.aborted) {
        const error = new Error('已取消');
        error.cancelled = true;
        throw error;
      }
      const file = files[index];
      state.fileIndex = index;
      state.currentFile = file.displayName;
      emit(true);
      const sha256 = await hashFileStream(file.sourcePath, { signal: controller.signal, onBytes: (length) => { doneWork += length; emit(false); } });
      const objectPath = objectPathFor(objectsDir, sha256);
      let reused = true;
      if (!fs.existsSync(objectPath)) {
        reused = false;
        const tempPath = path.join(objectsDir, `tmp-${crypto.randomUUID()}`);
        const copiedSha = await copyFileWithHash(file.sourcePath, tempPath, { signal: controller.signal, onBytes: (length) => { doneWork += length; emit(false); } });
        if (copiedSha !== sha256) {
          fs.rmSync(tempPath, { force: true });
          throw new Error(`文件“${file.displayName}”在提交过程中发生了变化，请重新选择后再试。`);
        }
        await fs.promises.mkdir(path.dirname(objectPath), { recursive: true });
        fs.renameSync(tempPath, objectPath);
        try { fs.chmodSync(objectPath, 0o444); } catch (_) {}
        createdObjects.push(objectPath);
      } else {
        doneWork += Number(file.size || 0); // 命中对象库：跳过拷贝，进度直接推进
      }
      results.push({ ...file, sha256, objectPath, reused });
    }
    state.fileIndex = files.length;
    state.currentFile = '';
    emit(true);
    return results;
  })();
  return { promise, cancel: () => controller.abort(), signal: controller.signal, createdObjects };
}

module.exports = { createSnapshotJob, copyFileWithHash, hashFileStream, objectPathFor };
