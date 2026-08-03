// 配对与鉴权加固的内存态防护工具：滑动窗口限频与失败计数，零第三方依赖。

function createRateLimiter({ windowMs = 60000, max = 10 } = {}) {
  const hits = new Map();
  let lastSweep = Date.now();
  function sweep(nowTs) {
    if (nowTs - lastSweep < windowMs) return;
    lastSweep = nowTs;
    for (const [key, list] of hits) {
      const alive = list.filter((at) => nowTs - at < windowMs);
      if (alive.length) hits.set(key, alive); else hits.delete(key);
    }
  }
  return {
    check(key) {
      const nowTs = Date.now();
      sweep(nowTs);
      const list = (hits.get(key) || []).filter((at) => nowTs - at < windowMs);
      if (list.length >= max) { hits.set(key, list); return false; }
      list.push(nowTs);
      hits.set(key, list);
      return true;
    }
  };
}

function createFailureTracker({ windowMs = 15 * 60000, max = 5 } = {}) {
  const failures = new Map();
  function alive(key, nowTs) {
    return (failures.get(key) || []).filter((at) => nowTs - at < windowMs);
  }
  return {
    fail(key) {
      const nowTs = Date.now();
      const list = alive(key, nowTs);
      list.push(nowTs);
      failures.set(key, list);
      return list.length;
    },
    isBlocked(key) {
      return alive(key, Date.now()).length >= max;
    },
    reset(key) {
      failures.delete(key);
    }
  };
}

module.exports = { createRateLimiter, createFailureTracker };
