const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const mime = require('mime-types');

const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.csv', '.json', '.xml', '.html', '.css', '.js', '.ts', '.jsx', '.tsx', '.log', '.srt', '.vtt']);

function sanitizeSegment(value, fallback = '未命名') {
  const cleaned = String(value || '').trim().replace(/[<>:"/\\|?*\x00-\x1F]/g, '-').replace(/[. ]+$/g, '').slice(0, 80);
  return cleaned || fallback;
}

function categoryFor(file) {
  const ext = path.extname(file).toLowerCase();
  const type = mime.lookup(file) || 'application/octet-stream';
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  if (type === 'application/pdf') return 'pdf';
  if (type.startsWith('text/') || TEXT_EXTENSIONS.has(ext)) return 'text';
  if (['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.pages', '.numbers', '.key'].includes(ext)) return 'document';
  return 'other';
}

function describeFile(filePath, relativePath = path.basename(filePath)) {
  const stat = fs.statSync(filePath);
  return {
    sourcePath: path.resolve(filePath),
    displayName: path.basename(filePath),
    relativePath: relativePath.split(path.sep).map((part) => sanitizeSegment(part)).join('/'),
    size: stat.size,
    modifiedAt: stat.mtime.toISOString(),
    mime: mime.lookup(filePath) || 'application/octet-stream',
    category: categoryFor(filePath)
  };
}

function walkInput(inputPath) {
  const resolved = path.resolve(inputPath);
  const stat = fs.statSync(resolved);
  if (stat.isFile()) return [describeFile(resolved)];
  if (!stat.isDirectory()) return [];
  const rootName = sanitizeSegment(path.basename(resolved));
  const found = [];
  const walk = (dir, relative) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.reviewdock') continue;
      const absolute = path.join(dir, entry.name);
      const childRelative = path.join(relative, entry.name);
      if (entry.isDirectory()) walk(absolute, childRelative);
      else if (entry.isFile()) found.push(describeFile(absolute, path.join(rootName, childRelative)));
    }
  };
  walk(resolved, '');
  return found;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function uniqueRelativePath(relativePath, used) {
  let candidate = relativePath;
  const ext = path.posix.extname(relativePath);
  const base = relativePath.slice(0, relativePath.length - ext.length);
  let index = 2;
  while (used.has(candidate.toLowerCase())) candidate = `${base}-${index++}${ext}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

module.exports = { sanitizeSegment, categoryFor, describeFile, walkInput, sha256File, uniqueRelativePath };
