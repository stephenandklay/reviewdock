// R15：交付包下载（分块 + Range 断点续传）。
// 与 Electron 解耦的纯 Node 模块，便于在无窗口环境下做集成测试。
// 语义保证：无论续传多少次，最终都对整包做一次 SHA-256 校验；校验失败删除临时文件、完整重下。
const crypto = require('node:crypto');
const fs = require('node:fs');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

function hashExisting(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash));
  });
}

async function downloadArchive({ url, token, partPath, expectedSha256, expectedSize, onProgress, fetchImpl = fetch }) {
  let offset = 0;
  let hash = crypto.createHash('sha256');
  if (fs.existsSync(partPath)) {
    const existing = fs.statSync(partPath).size;
    if (expectedSize && existing >= expectedSize) {
      // 临时文件不小于目标大小却未完成校验：视为脏数据，重新开始
      fs.rmSync(partPath, { force: true });
    } else {
      offset = existing;
      hash = await hashExisting(partPath); // 已接收字节重新进哈希，保证整包校验语义
    }
  }
  const headers = { Authorization: `Bearer ${token}` };
  if (offset > 0) headers.Range = `bytes=${offset}-`;
  const response = await fetchImpl(url, { headers });
  if (offset > 0 && response.status === 200) {
    // 服务端未按 Range 续传：从零重来
    offset = 0;
    hash = crypto.createHash('sha256');
    fs.rmSync(partPath, { force: true });
  } else if (offset > 0 && response.status !== 206) {
    throw new Error(`续传请求失败（${response.status}）`);
  }
  if (!(response.status === 200 || response.status === 206) || !response.body) throw new Error(`下载失败（${response.status}）`);
  const total = Number(expectedSize || 0) || offset + Number(response.headers.get('content-length') || 0);
  let received = offset;
  const source = Readable.fromWeb(response.body);
  source.on('data', (chunk) => {
    hash.update(chunk);
    received += chunk.length;
    if (onProgress) onProgress({ received, total, resumedFrom: offset });
  });
  await pipeline(source, fs.createWriteStream(partPath, { flags: offset > 0 ? 'a' : 'w' }));
  const sha256 = hash.digest('hex');
  if (expectedSha256 && sha256 !== expectedSha256) {
    fs.rmSync(partPath, { force: true });
    const error = new Error('传输后的文件校验失败，已丢弃临时文件，请重新接收');
    error.checksumMismatch = true;
    throw error;
  }
  return { sha256, bytes: received, resumedFrom: offset };
}

module.exports = { downloadArchive, hashExisting };
