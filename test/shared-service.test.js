'use strict';
/**
 * 多窗口共享 dsh web 基础能力测试（shared-service.js）：
 * 共享状态路径/读写、日志令牌解析、跨进程文件锁、窗口租约，
 * 以及「窗口退出后 detached 服务仍存活、另一窗口可用共享令牌访问」。
 * 运行：node test/shared-service.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawnSync } = require('child_process');
const shared = require(path.join(__dirname, '..', 'shared-service.js'));

let passed = 0;
function ok(cond, name) {
  if (!cond) {
    console.error('  ✗ ' + name);
    throw new Error('断言失败: ' + name);
  }
  passed += 1;
  console.log('  ✓ ' + name);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function httpGet(port, reqPath, cookie) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    const req = http.get({ host: '127.0.0.1', port, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('timeout')));
  });
}

function killPid(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
  } else {
    try { process.kill(-pid, 'SIGTERM'); } catch {
      try { process.kill(pid, 'SIGTERM'); } catch { /* noop */ }
    }
  }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shared-test-'));
  const opts = { dir: root };
  const target = 'http://127.0.0.1:3080/?token=old-should-be-ignored';
  const canonical = 'http://127.0.0.1:3080';
  let spawnedPid = null;

  try {
    console.log('[1] 目标规范化与路径');
    ok(shared.canonicalTarget(target) === canonical, 'canonicalTarget 去掉查询参数');
    ok(shared.targetHash(target) === shared.targetHash(canonical + '/'), '同一目标的 hash 稳定');
    ok(shared.targetHash('http://127.0.0.1:3081') !== shared.targetHash(canonical), '不同端口 hash 不同');
    const p1 = shared.pathsForTarget(canonical, opts);
    const p2 = shared.pathsForTarget('http://127.0.0.1:3081', opts);
    ok(p1.statePath !== p2.statePath && p1.logPath !== p2.logPath && p1.lockPath !== p2.lockPath, '状态/日志/锁路径按目标隔离');
    ok(p1.pluginLockPath === p2.pluginLockPath, '插件安装锁跨端口共用（同一 profile）');

    console.log('[2] 共享状态原子读写');
    shared.writeState(canonical, { host: '127.0.0.1', port: 3080, pid: 43210, logPath: p1.logPath, token: null }, opts);
    let st = shared.readState(canonical, opts);
    ok(st && st.pid === 43210 && st.token === null && st.version === shared.VERSION, '写入后可读回字段');
    const created = st.createdAt;
    shared.writeState(canonical, { token: 'tok-abc_123', tokenUpdatedAt: Date.now() }, opts);
    st = shared.readState(canonical, opts);
    ok(st.token === 'tok-abc_123' && st.pid === 43210, '合并写入保留已有字段');
    ok(st.createdAt === created, '合并写入保留 createdAt');
    shared.writeState(canonical, (prev) => ({ token: prev.token + '-fn' }), opts);
    st = shared.readState(canonical, opts);
    ok(st.token === 'tok-abc_123-fn' && st.pid === 43210, '函数式补丁在写锁内基于最新状态合并');
    ok(!fs.existsSync(p1.statePath + '.write.lock'), '状态合并写锁在写入完成后释放');
    // 写锁持有者已死可安全接管；持有者 PID 仍存活时即使 mtime 陈旧也不能删锁抢占。
    const syncLockPath = p1.statePath + '.write.lock';
    fs.writeFileSync(syncLockPath, JSON.stringify({ pid: 999999, token: 'dead-holder', createdAt: Date.now() - 10000 }));
    shared.writeState(canonical, (prev) => ({ token: prev.token + '-after-dead-lock' }), opts);
    ok(shared.readState(canonical, opts).token === 'tok-abc_123-fn-after-dead-lock' && !fs.existsSync(syncLockPath),
      '写锁持有者 PID 已死时可接管并完成合并写入');
    fs.writeFileSync(syncLockPath, JSON.stringify({ pid: process.pid, token: 'alive-holder', createdAt: Date.now() - 60000 }));
    const staleDate = new Date(Date.now() - 10000);
    fs.utimesSync(syncLockPath, staleDate, staleDate);
    let liveLockErr = null;
    try {
      shared.writeState(canonical, { token: 'should-not-write' }, opts);
    } catch (e) {
      liveLockErr = e;
    }
    ok(!!liveLockErr && /超时/.test(liveLockErr.message), '写锁持有者 PID 存活时即使 mtime 陈旧也不抢锁');
    ok(JSON.parse(fs.readFileSync(syncLockPath, 'utf8')).token === 'alive-holder', '活跃写锁未被误删或替换');
    ok(shared.readState(canonical, opts).token === 'tok-abc_123-fn-after-dead-lock', '持锁超时不会写入部分状态');
    fs.unlinkSync(syncLockPath);
    // Windows 上 rename 持续失败时必须重试并保留旧文件，不能先删旧文件再 rename，也不能遗留 tmp。
    const atomicFile = path.join(root, 'atomic-keep.json');
    fs.writeFileSync(atomicFile, '{"old":true}');
    const origRenameForAtomic = fs.renameSync;
    let renameAttempts = 0;
    try {
      fs.renameSync = function () {
        renameAttempts += 1;
        const err = new Error('simulated sharing violation');
        err.code = 'EPERM';
        throw err;
      };
      let threw = false;
      try { shared.writeJsonAtomic(atomicFile, { old: false }); } catch { threw = true; }
      ok(threw && renameAttempts >= 2, '原子写 rename 失败会重试并最终抛错');
      ok(fs.readFileSync(atomicFile, 'utf8') === '{"old":true}', '原子写失败时保留旧文件，不制造缺失窗口');
      ok(fs.readdirSync(root).filter((n) => n.startsWith('atomic-keep.json.tmp-')).length === 0, '原子写失败时清理临时文件');
    } finally {
      fs.renameSync = origRenameForAtomic;
    }
    ok(shared.removeStateIfPid(canonical, 99999, opts) === false, 'PID 不匹配时不删除状态');
    ok(!!shared.readState(canonical, opts), '状态仍在');
    ok(shared.removeStateIfPid(canonical, 43210, opts) === true, 'PID 匹配时删除状态');
    ok(shared.readState(canonical, opts) === null, '删除后读不到状态');
    shared.markStopped(canonical, opts);
    ok(shared.isStopped(canonical, opts) && fs.existsSync(p1.stoppedPath), '手动停止标记按目标落盘');
    shared.clearStopped(canonical, opts);
    ok(!shared.isStopped(canonical, opts), '清除手动停止标记生效');

    console.log('[3] 日志令牌解析');
    const logPath = path.join(root, 'sample.log');
    fs.writeFileSync(logPath, [
      'booting...',
      'dsh web: http://127.0.0.1:3080/?token=FIRST_token-1',
      'some noise',
      'dsh web: http://127.0.0.1:3080/?token=LAST_token-2',
      'trailing line without newline'
    ].join('\n'));
    ok(shared.parseLastDshWebUrl('dsh web: http://x/?token=abc').token === 'abc', '解析单行认证链接');
    ok(shared.parseLastDshWebUrl('nothing') === null, '无链接返回 null');
    ok(shared.extractToken('http://127.0.0.1/?token=xyz_1') === 'xyz_1', 'extractToken 提取 token');
    const hit = shared.readTokenFromLog(logPath);
    ok(hit && hit.token === 'LAST_token-2', '取最后一条带令牌的链接');
    fs.writeFileSync(logPath, 'x'.repeat(200000) + '\ndsh web: http://127.0.0.1:3080/?token=TAIL_token-3\n');
    const tailHit = shared.readTokenFromLog(logPath, { maxBytes: 4096 });
    ok(tailHit && tailHit.token === 'TAIL_token-3', '大文件只读尾部也能取到令牌');
    ok(shared.readTokenFromLog(path.join(root, 'missing.log')) === null, '日志不存在返回 null');

    console.log('[4] 文件锁互斥与陈旧锁恢复');
    const lockPath = path.join(root, 'test.lock');
    const lock1 = await shared.acquireLock(lockPath, { timeoutMs: 1000, staleMs: 60000, pollMs: 20 });
    ok(!!lock1, '第一次获取锁成功');
    ok(shared.isLockActive(lockPath), '持锁期间 isLockActive 判定为活跃');
    const lock2 = await shared.acquireLock(lockPath, { timeoutMs: 250, staleMs: 60000, pollMs: 20 });
    ok(lock2 === null, '持锁期间第二次获取超时返回 null');
    lock1.release();
    ok(!shared.isLockActive(lockPath), '释放后 isLockActive 判定为不活跃');
    const lock3 = await shared.acquireLock(lockPath, { timeoutMs: 1000, staleMs: 60000, pollMs: 20 });
    ok(!!lock3, '释放后可再次获取');
    lock3.release();
    // 死进程留下的锁：即使 mtime 很新也应立即清理。
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: Date.now(), token: 'dead' }));
    const lock4 = await shared.acquireLock(lockPath, { timeoutMs: 1000, staleMs: 60000, pollMs: 20 });
    ok(!!lock4, '死进程旧锁可被清理并重新获取');
    lock4.release();
    ok(!fs.existsSync(lockPath), 'release 后锁文件已删除');
    // 判定陈旧后、真正 rename 前，锁若已被新持有者替换：必须恢复新锁，不能删除。
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: Date.now(), token: 'old-dead' }));
    const origRenameSync = fs.renameSync;
    let injectedFreshLock = false;
    try {
      fs.renameSync = function (from, to) {
        if (!injectedFreshLock && from === lockPath && String(to).includes('.stale-')) {
          injectedFreshLock = true;
          fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: 'fresh-token' }));
        }
        return origRenameSync.call(fs, from, to);
      };
      const lock5 = await shared.acquireLock(lockPath, { timeoutMs: 250, staleMs: 1000, pollMs: 20 });
      ok(lock5 === null, '不会抢走判定后被替换的新锁');
      const kept = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      ok(kept && kept.token === 'fresh-token', '被误改名的未陈旧新锁已恢复');
    } finally {
      fs.renameSync = origRenameSync;
      try { fs.unlinkSync(lockPath); } catch { /* noop */ }
    }
    // 判定陈旧读取旧锁之后、清理前，另一进程已创建新锁：二次读取跟踪不能误删新锁。
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: Date.now(), token: 'old-dead-2' }));
    const origReadFileSync = fs.readFileSync;
    let lockReadCount = 0;
    try {
      fs.readFileSync = function (file, ...args) {
        const data = origReadFileSync.call(fs, file, ...args);
        if (file === lockPath) {
          lockReadCount += 1;
          if (lockReadCount === 1) {
            fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: 'fresh-after-read' }));
          }
        }
        return data;
      };
      const lock6 = await shared.acquireLock(lockPath, { timeoutMs: 250, staleMs: 1000, pollMs: 20 });
      ok(lock6 === null, '判定陈旧后出现的新锁不会在二次读取窗口被误删');
      const keptAfterRead = JSON.parse(origReadFileSync.call(fs, lockPath, 'utf8'));
      ok(keptAfterRead && keptAfterRead.token === 'fresh-after-read', '二次读取窗口的新锁内容保持不被替换');
    } finally {
      fs.readFileSync = origReadFileSync;
      try { fs.unlinkSync(lockPath); } catch { /* noop */ }
    }

    console.log('[5] 窗口客户端租约');
    shared.writeClientLease(canonical, 'win-a', { workspace: '/w/a' }, opts);
    shared.writeClientLease(canonical, 'win-b', { workspace: '/w/b' }, opts);
    let clients = shared.listActiveClients(canonical, Object.assign({ ttlMs: 5000 }, opts));
    ok(clients.length === 2 && clients.some((c) => c.instanceId === 'win-a'), '列出两个活跃窗口');
    fs.writeFileSync(path.join(p1.clientsDir, 'stale.json'), JSON.stringify({ instanceId: 'stale', pid: process.pid, updatedAt: Date.now() - 60000 }));
    fs.writeFileSync(path.join(p1.clientsDir, 'dead.json'), JSON.stringify({ instanceId: 'dead', pid: 999999, updatedAt: Date.now() }));
    clients = shared.listActiveClients(canonical, Object.assign({ ttlMs: 5000 }, opts));
    ok(clients.length === 2, '过滤过期/死进程租约');
    shared.removeClientLease(canonical, 'win-a', opts);
    clients = shared.listActiveClients(canonical, Object.assign({ ttlMs: 5000 }, opts));
    ok(clients.length === 1 && clients[0].instanceId === 'win-b', '移除租约生效');
    shared.touchHeartbeat(canonical, opts, { pid: 111, supervisorPid: 222, startedAt: 333 });
    ok(shared.isHeartbeatFresh(canonical, 5000, opts), '守护进程心跳在有效期内');
    const hb = shared.readHeartbeat(canonical, opts);
    ok(hb && hb.pid === 111 && hb.supervisorPid === 222 && hb.startedAt === 333, '心跳写入 PID/守护进程/启动时间元数据');
    ok(shared.isHeartbeatMatchingState(canonical, { pid: 111, supervisorPid: 222, startedAt: 333 }, 5000, opts), '心跳元数据与共享状态一致');
    ok(!shared.isHeartbeatMatchingState(canonical, { pid: 999, supervisorPid: 222, startedAt: 333 }, 5000, opts), 'dsh PID 不一致时心跳不匹配');
    ok(!shared.isHeartbeatMatchingState(canonical, { pid: 111, supervisorPid: 999, startedAt: 333 }, 5000, opts), '守护进程 PID 不一致时心跳不匹配');
    shared.removeState(canonical, opts);
    ok(!shared.isHeartbeatFresh(canonical, 5000, opts), '移除状态时一并清理心跳');

    console.log('[6] detached 服务在启动窗口退出后继续存活并可被另一窗口复用');
    const port = await freePort();
    const portTarget = `http://127.0.0.1:${port}`;
    const token = 'MOCK_token_987654321';
    const launcher = spawnSync(process.execPath, [
      path.join(__dirname, 'fixtures', 'window-launcher.js'), portTarget, root, String(port), token
    ], { encoding: 'utf8', timeout: 15000 });
    ok(launcher.status === 0, '模拟窗口 A 启动 detached 服务并退出');
    let launched;
    try { launched = JSON.parse(String(launcher.stdout || '').trim().split(/\r?\n/).pop()); } catch { launched = null; }
    ok(!!launched && !!launched.pid && launched.token === token, '启动进程返回 PID 与令牌');
    spawnedPid = launched.pid;
    await sleep(200);
    ok(shared.isProcessAlive(spawnedPid), '父窗口进程退出后 detached 服务仍存活');
    st = shared.readState(portTarget, opts);
    ok(st && st.pid === spawnedPid && st.token === token, '另一窗口可从共享状态读到 PID 与令牌');
    const logHit = shared.readTokenFromLog(st.logPath);
    ok(logHit && logHit.token === token, '另一窗口也可从私有日志读取令牌');
    let res = await httpGet(port, '/');
    ok(res.status === 401, '无 Cookie 直接访问返回 401');
    res = await httpGet(port, '/?token=' + encodeURIComponent(token));
    ok(res.status === 303 && String(res.headers['set-cookie'] || '').includes(token), '凭共享令牌可换发 Cookie');
    res = await httpGet(port, '/', `dsh_mock=${token}`);
    ok(res.status === 200 && res.body === 'ok', '带 Cookie 访问返回 200');

    shared.removeState(portTarget, opts);
    ok(shared.readState(portTarget, opts) === null, '清理共享状态');
  } finally {
    if (spawnedPid) killPid(spawnedPid);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* noop */ }
  }

  console.log('\n全部通过：' + passed + ' 项断言 ✓');
  process.exit(0);
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});