'use strict';
/**
 * 多 VS Code 窗口共享 dsh web 的跨进程基础能力（纯 Node，无 vscode 依赖）：
 * - 按目标地址生成用户私有的共享状态文件与日志路径；
 * - 原子读写共享状态（端口、PID、令牌、日志路径）；
 * - 解析 dsh web 私有日志，取最后一次打印的启动令牌；
 * - 原子文件锁（跨窗口串行启动 / 重启 / 更新插件）；
 * - 窗口客户端租约（判断是否有其他窗口正在使用共享服务）。
 *
 * 共享目录默认位于 $DSH_HOME/vscode-share 或 ~/.dsh/vscode-share。
 * 令牌只写入仅当前用户可读的文件，不写日志。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const VERSION = 1;
const DEFAULT_CLIENT_TTL_MS = 45000;
const DEFAULT_LOG_TAIL_BYTES = 512 * 1024;

function getShareRoot(opts) {
  if (opts && opts.dir) return opts.dir;
  const home = (opts && opts.home) || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'vscode-share');
}

function canonicalTarget(raw) {
  try {
    const u = new URL(String(raw));
    if (!['http:', 'https:'].includes(u.protocol)) return String(raw).replace(/\/+$/, '');
    u.search = '';
    u.hash = '';
    u.username = '';
    u.password = '';
    const pathname = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
    return u.origin + pathname;
  } catch {
    return String(raw || '').replace(/\/+$/, '');
  }
}

function targetHash(target) {
  return crypto.createHash('sha256').update(canonicalTarget(target)).digest('hex').slice(0, 16);
}

function pathsForTarget(target, opts) {
  const dir = getShareRoot(opts);
  const hash = targetHash(target);
  return {
    dir,
    hash,
    statePath: path.join(dir, `state-${hash}.json`),
    heartbeatPath: path.join(dir, `state-${hash}.heartbeat`),
    logPath: path.join(dir, `web-${hash}.log`),
    lockPath: path.join(dir, `state-${hash}.lock`),
    stoppedPath: path.join(dir, `stopped-${hash}.json`),
    pluginLockPath: path.join(dir, 'plugins.lock'),
    clientsDir: path.join(dir, 'clients')
  };
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  } catch { /* 权限尽力而为 */ }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* 无 Atomics 时的兜底 */ }
  }
}

/**
 * 同步写 JSON 到文件：失败时只重试替换并保留旧文件，绝不先删除旧文件制造缺失窗口。
 * Windows 上杀毒/索引器短暂占用目标文件时，带退避的 rename 通常可成功。
 */
function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
  let renamed = false;
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.renameSync(tmp, file);
      renamed = true;
      break;
    } catch (e) {
      lastErr = e;
      const code = e && e.code;
      if (!code || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) break;
      if (attempt < 5) sleepSync(10 * (attempt + 1));
    }
  }
  if (!renamed) {
    try { fs.unlinkSync(tmp); } catch { /* noop */ }
    throw lastErr || new Error('写入文件失败: ' + file);
  }
  try {
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
  } catch { /* noop */ }
}

/** 标记用户已手动停止共享 dsh（跨窗口生效，避免日志监听/轮询把服务重新拉起）。 */
function markStopped(target, opts) {
  const p = pathsForTarget(target, opts);
  ensureDir(p.dir);
  writeJsonAtomic(p.stoppedPath, { stoppedAt: Date.now() });
}

/** 清除「用户已手动停止」标记（仅在用户显式刷新/重启/重新打开面板时调用）。 */
function clearStopped(target, opts) {
  const p = pathsForTarget(target, opts);
  try { fs.unlinkSync(p.stoppedPath); } catch { /* noop */ }
}

function isStopped(target, opts) {
  const p = pathsForTarget(target, opts);
  try { return fs.existsSync(p.stoppedPath); } catch { return false; }
}

/** 读取同步写锁元数据（损坏/写到一半返回 null）。 */
function readSyncLockMeta(file) {
  try {
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    return meta && typeof meta === 'object' ? meta : null;
  } catch {
    return null;
  }
}

/** 按令牌安全释放同步写锁：先改名再核对，绝不按路径删除可能已被接管的新锁。 */
function releaseSyncLock(lockFile, token) {
  const tomb = `${lockFile}.release-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    fs.renameSync(lockFile, tomb);
  } catch {
    return;
  }
  const moved = readSyncLockMeta(tomb);
  if (moved && moved.token === token) {
    try { fs.unlinkSync(tomb); } catch { /* noop */ }
  } else {
    restoreMovedLock(tomb, lockFile);
  }
}

/** 极短跨进程同步文件锁（仅用于共享状态的读-合并-写，避免并发写丢字段）。 */
function withSyncLock(lockFile, fn, timeoutMs = 2000) {
  ensureDir(path.dirname(lockFile));
  const lockTimeoutMs = Math.max(100, Number(timeoutMs) || 2000);
  const deadline = Date.now() + lockTimeoutMs;
  // 空 meta 锁的陈旧阈值必须小于等待超时，否则进程在 open→写 meta 之间崩溃时，
  // 后续调用会先因等锁超时失败，而不是接管这个明显已损坏的锁。
  const metaStaleMs = Math.min(5000, Math.max(10, Math.floor(lockTimeoutMs / 2)));
  while (true) {
    const token = crypto.randomBytes(8).toString('hex');
    const meta = { pid: process.pid, createdAt: Date.now(), token };
    let fd = null;
    try {
      fd = fs.openSync(lockFile, 'wx', 0o600);
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
    }
    if (fd !== null) {
      try {
        fs.writeSync(fd, JSON.stringify(meta));
      } finally {
        fs.closeSync(fd);
      }
      try {
        return fn();
      } finally {
        releaseSyncLock(lockFile, token);
      }
    }

    // 锁已存在：只有持有者进程已死，或锁文件元数据不可读且确实陈旧时才尝试接管；
    // 持有者 PID 仍存活时即使 mtime 超过 5 秒也不抢占（暂停/休眠恢复时不会删掉活跃锁）。
    let stale = false;
    let staleToken = null;
    try {
      const st = fs.statSync(lockFile);
      const current = readSyncLockMeta(lockFile);
      staleToken = current && current.token ? current.token : null;
      const ageMs = Date.now() - st.mtimeMs;
      const ownerDead = !!(current && current.pid && !isProcessAlive(current.pid));
      const metaMissing = !current || !current.pid;
      stale = ownerDead || (metaMissing && ageMs > metaStaleMs);
    } catch (statErr) {
      if (statErr && statErr.code === 'ENOENT') continue;
    }
    if (stale) {
      // 与 acquireLock 相同：先改名再核对最初判定为陈旧的令牌；期间出现新锁则恢复。
      const tomb = `${lockFile}.stale-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      try {
        fs.renameSync(lockFile, tomb);
        const moved = readSyncLockMeta(tomb);
        let movedIsStale;
        if (staleToken) {
          movedIsStale = !!(moved && moved.token === staleToken);
        } else if (moved && moved.token) {
          movedIsStale = false;
        } else {
          try {
            const movedSt = fs.statSync(tomb);
            movedIsStale = (Date.now() - movedSt.mtimeMs) > metaStaleMs;
          } catch {
            movedIsStale = false;
          }
        }
        if (movedIsStale) {
          try { fs.unlinkSync(tomb); } catch { /* noop */ }
        } else {
          restoreMovedLock(tomb, lockFile);
        }
      } catch { /* 其他进程已处理或窗口极短，重试 */ }
      continue;
    }
    if (Date.now() >= deadline) throw new Error('获取共享状态写锁超时: ' + lockFile);
    sleepSync(10);
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readState(target, opts) {
  const p = pathsForTarget(target, opts);
  const state = readJson(p.statePath);
  if (!state || typeof state !== 'object' || state.version !== VERSION) return null;
  if (state.target && canonicalTarget(state.target) !== canonicalTarget(target)) return null;
  return state;
}

/**
 * 合并写入共享状态（保留 createdAt；自动更新 updatedAt）。
 * patch 可传对象或函数 (prev) => patch，后者在写锁内基于最新状态计算，避免并发覆盖。
 */
function writeState(target, patch, opts) {
  const p = pathsForTarget(target, opts);
  return withSyncLock(p.statePath + '.write.lock', () => {
    const prev = readState(target, opts) || {};
    const extra = typeof patch === 'function' ? patch(prev) : patch;
    const state = Object.assign({}, prev, extra || {}, {
      version: VERSION,
      target: canonicalTarget(target),
      createdAt: prev.createdAt || (extra && extra.createdAt) || Date.now(),
      updatedAt: Date.now()
    });
    writeJsonAtomic(p.statePath, state);
    return state;
  });
}

function removeState(target, opts) {
  const p = pathsForTarget(target, opts);
  const removeFiles = () => {
    try { fs.unlinkSync(p.statePath); } catch { /* noop */ }
    try { fs.unlinkSync(p.heartbeatPath); } catch { /* noop */ }
  };
  try {
    withSyncLock(p.statePath + '.write.lock', removeFiles, 1000);
  } catch {
    removeFiles();
  }
}

/**
 * 刷新守护进程心跳文件（用于确认状态里的 PID 仍是当前存活的共享实例）。
 * 新版写入 JSON 元数据（dsh pid / supervisorPid / startedAt），供扩展核对身份。
 */
function touchHeartbeat(target, opts, meta) {
  const p = pathsForTarget(target, opts);
  ensureDir(path.dirname(p.heartbeatPath));
  const now = Date.now();
  const payload = {
    ts: now,
    pid: meta && meta.pid != null ? Number(meta.pid) : null,
    supervisorPid: meta && meta.supervisorPid != null ? Number(meta.supervisorPid) : null,
    startedAt: meta && meta.startedAt != null ? Number(meta.startedAt) : null
  };
  writeJsonAtomic(p.heartbeatPath, payload);
  try {
    const d = new Date(now);
    fs.utimesSync(p.heartbeatPath, d, d);
  } catch { /* noop */ }
}

/** 读取新版心跳元数据；旧版纯时间戳或损坏内容返回 null。 */
function readHeartbeat(target, opts) {
  const p = pathsForTarget(target, opts);
  const hb = readJson(p.heartbeatPath);
  if (!hb || typeof hb !== 'object' || Array.isArray(hb)) return null;
  return hb;
}

/** 心跳文件是否在 maxAgeMs 内更新过。 */
function isHeartbeatFresh(target, maxAgeMs = 60000, opts) {
  const p = pathsForTarget(target, opts);
  try {
    const st = fs.statSync(p.heartbeatPath);
    return (Date.now() - st.mtimeMs) <= Math.max(1000, Number(maxAgeMs) || 60000);
  } catch {
    return false;
  }
}

/** 心跳是否新鲜且元数据与共享状态中的 PID/守护进程/启动时间一致（旧版纯时间戳心跳兼容放行）。 */
function isHeartbeatMatchingState(target, state, maxAgeMs = 60000, opts) {
  if (!state || typeof state !== 'object') return false;
  if (!isHeartbeatFresh(target, maxAgeMs, opts)) return false;
  const hb = readHeartbeat(target, opts);
  if (!hb) return true;
  if (state.pid != null && Number(state.pid) !== Number(hb.pid)) return false;
  if (state.supervisorPid != null && Number(state.supervisorPid) !== Number(hb.supervisorPid)) return false;
  if (state.startedAt != null && hb.startedAt != null && Number(state.startedAt) !== Number(hb.startedAt)) return false;
  return true;
}

function removeStateIfPid(target, pid, opts) {
  const state = readState(target, opts);
  if (!state) return false;
  if (!pid || state.pid !== pid) return false;
  removeState(target, opts);
  return true;
}

function extractToken(value) {
  const s = String(value || '');
  const m = s.match(/[?&]token=([A-Za-z0-9_.-]+)/);
  return m ? m[1] : null;
}

/**
 * 从日志文本中取最后一条带 token 的「dsh web: <url>」行。
 * @returns {{url: string, token: string}|null}
 */
function parseLastDshWebUrl(text) {
  const lines = String(text || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/dsh web:\s*(\S+)/);
    if (!m) continue;
    const token = extractToken(m[1]);
    if (token) return { url: m[1], token };
  }
  return null;
}

/**
 * 从仅当前用户可读的日志文件中读取最后一次启动令牌。
 * 大文件只读尾部窗口；窗口开头若不是完整行则丢弃该残行。
 * @returns {{url: string, token: string, mtimeMs: number, size: number}|null}
 */
function readTokenFromLog(filePath, opts) {
  if (!filePath) return null;
  const maxBytes = Math.max(1024, Number(opts && opts.maxBytes) || DEFAULT_LOG_TAIL_BYTES);
  let fd;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) return null;
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    if (len <= 0) return null;
    const buf = Buffer.alloc(len);
    fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, buf, 0, len, start);
    let text = buf.toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      if (nl < 0) return null;
      text = text.slice(nl + 1);
    }
    const hit = parseLastDshWebUrl(text);
    if (!hit) return null;
    return { url: hit.url, token: hit.token, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* noop */ }
    }
  }
}

function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

function readLockMeta(lockPath) {
  const meta = readJson(lockPath);
  if (!meta || typeof meta !== 'object') return null;
  return meta;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 尽量不覆盖目标地恢复被临时改名的锁；目标已被新持锁者占用时丢弃 tomb。 */
function restoreMovedLock(tomb, lockPath) {
  try {
    fs.linkSync(tomb, lockPath);
    try { fs.unlinkSync(tomb); } catch { /* noop */ }
    return true;
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      try { fs.unlinkSync(tomb); } catch { /* noop */ }
      return false;
    }
  }
  try {
    fs.copyFileSync(tomb, lockPath, fs.constants.COPYFILE_EXCL);
    try { fs.unlinkSync(tomb); } catch { /* noop */ }
    return true;
  } catch {
    return false;
  }
}

/**
 * 获取跨进程互斥锁（独占创建锁文件；自动清理死进程 / 超时的旧锁）。
 * 获取后每 staleMs/3 刷新一次 mtime，避免长操作被误判为过期。
 * @returns {Promise<{release: Function, lockPath: string, meta: object}|null>} 超时返回 null
 */
async function acquireLock(lockPath, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 30000;
  const staleMs = Number.isFinite(opts.staleMs) ? opts.staleMs : 90000;
  const pollMs = Number.isFinite(opts.pollMs) ? opts.pollMs : 150;
  ensureDir(path.dirname(lockPath));
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const token = crypto.randomBytes(8).toString('hex');
    const meta = { pid: process.pid, createdAt: Date.now(), token };
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify(meta));
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      const refreshMs = Math.max(1000, Math.floor(staleMs / 3));
      const refresh = setInterval(() => {
        try {
          const current = readLockMeta(lockPath);
          if (!current || current.token !== token) return;
          const now = new Date();
          fs.utimesSync(lockPath, now, now);
        } catch { /* noop */ }
      }, refreshMs);
      if (refresh.unref) refresh.unref();
      const release = () => {
        if (released) return;
        released = true;
        clearInterval(refresh);
        // 先把锁文件原子改名再核对令牌，避免“读令牌→别人接管→unlink 误删新锁”的窗口。
        const tomb = `${lockPath}.release-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
        try {
          fs.renameSync(lockPath, tomb);
        } catch {
          return;
        }
        let moved = null;
        try { moved = readLockMeta(tomb); } catch { moved = null; }
        if (moved && moved.token === token) {
          try { fs.unlinkSync(tomb); } catch { /* noop */ }
        } else {
          restoreMovedLock(tomb, lockPath);
        }
      };
      return { release, lockPath, meta };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
    }

    // 锁已存在：判断是否持有者已死或锁过期；同时固定当时看到的锁令牌。
    let stale = false;
    let staleToken = null;
    try {
      const st = fs.statSync(lockPath);
      const current = readLockMeta(lockPath);
      staleToken = current && current.token ? current.token : null;
      const ownerDead = !!(current && current.pid && !isProcessAlive(current.pid));
      const tooOld = (Date.now() - st.mtimeMs) > staleMs;
      stale = ownerDead || tooOld;
    } catch (e) {
      if (e && e.code === 'ENOENT') continue;
    }
    if (stale) {
      // 把锁改名后只删除「令牌严格等于最初判定为陈旧的那把锁」；
      // 若期间已被新持有者替换，则尽量原样恢复，绝不能误删新锁。
      const tomb = `${lockPath}.stale-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      try {
        fs.renameSync(lockPath, tomb);
        let moved = null;
        try { moved = readLockMeta(tomb); } catch { moved = null; }
        const movedToken = moved && moved.token;
        let movedIsStale;
        if (staleToken) {
          movedIsStale = movedToken === staleToken;
        } else if (movedToken) {
          movedIsStale = false; // 出现新锁元数据，但之前读不到旧锁，按新锁保护
        } else {
          try {
            const movedSt = fs.statSync(tomb);
            movedIsStale = (Date.now() - movedSt.mtimeMs) > staleMs;
          } catch {
            movedIsStale = false;
          }
        }
        if (movedIsStale) {
          try { fs.unlinkSync(tomb); } catch { /* noop */ }
        } else {
          restoreMovedLock(tomb, lockPath);
        }
      } catch {
        /* 其他进程已处理或窗口极短，重试 */
      }
      continue;
    }
    if (Date.now() >= deadline) return null;
    await sleep(pollMs);
  }
}

async function withLock(lockPath, fn, opts) {
  const lock = await acquireLock(lockPath, opts);
  if (!lock) throw new Error('获取共享锁超时: ' + lockPath);
  try {
    return await fn(lock);
  } finally {
    lock.release();
  }
}

/**
 * 锁是否正被存活进程持有（用于区分「其他窗口重启/停止进行中」与「服务异常退出」）。
 * 死进程或超过 staleMs 未刷新的锁视为不活跃。
 */
function isLockActive(lockPath, opts = {}) {
  const staleMs = Number.isFinite(opts.staleMs) ? opts.staleMs : 60000;
  let st;
  try {
    st = fs.statSync(lockPath);
  } catch {
    return false;
  }
  const age = Date.now() - st.mtimeMs;
  if (age > staleMs) return false;
  const meta = readLockMeta(lockPath);
  if (!meta || !meta.pid) return age <= 2000;
  return isProcessAlive(meta.pid);
}

function safeClientId(instanceId) {
  return String(instanceId || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'client';
}

function clientLeasePath(target, instanceId, opts) {
  const p = pathsForTarget(target, opts);
  return path.join(p.clientsDir, `${safeClientId(instanceId)}.json`);
}

function writeClientLease(target, instanceId, patch, opts) {
  const p = pathsForTarget(target, opts);
  ensureDir(p.clientsDir);
  const file = clientLeasePath(target, instanceId, opts);
  const prev = readJson(file) || {};
  writeJsonAtomic(file, Object.assign({ version: VERSION, instanceId }, prev, patch || {}, {
    updatedAt: Date.now(),
    pid: process.pid
  }));
  return file;
}

function removeClientLease(target, instanceId, opts) {
  try { fs.unlinkSync(clientLeasePath(target, instanceId, opts)); } catch { /* noop */ }
}

function listActiveClients(target, opts = {}) {
  const p = pathsForTarget(target, opts);
  const ttlMs = Number.isFinite(opts.ttlMs) ? opts.ttlMs : DEFAULT_CLIENT_TTL_MS;
  let names = [];
  try {
    names = fs.readdirSync(p.clientsDir);
  } catch {
    return [];
  }
  const now = Date.now();
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const lease = readJson(path.join(p.clientsDir, name));
    if (!lease || typeof lease !== 'object') continue;
    if (typeof lease.updatedAt !== 'number' || now - lease.updatedAt > ttlMs) continue;
    if (lease.pid && !isProcessAlive(lease.pid)) continue;
    out.push(lease);
  }
  return out;
}

module.exports = {
  VERSION,
  DEFAULT_CLIENT_TTL_MS,
  getShareRoot,
  canonicalTarget,
  targetHash,
  pathsForTarget,
  ensureDir,
  writeJsonAtomic,
  readState,
  writeState,
  removeState,
  markStopped,
  clearStopped,
  isStopped,
  removeStateIfPid,
  touchHeartbeat,
  readHeartbeat,
  isHeartbeatFresh,
  isHeartbeatMatchingState,
  extractToken,
  parseLastDshWebUrl,
  readTokenFromLog,
  isProcessAlive,
  acquireLock,
  isLockActive,
  withLock,
  writeClientLease,
  removeClientLease,
  listActiveClients
};