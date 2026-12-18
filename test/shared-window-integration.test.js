'use strict';
/**
 * 多窗口共享 dsh web 的扩展级集成测试（不依赖真实 dsh 安装）：
 * 由独立 Node 进程模拟多个 VS Code 窗口，临时 DSH_HOME + mock dsh CLI，
 * 覆盖：只启动一个实例、窗口退出不中断、第二窗口复用令牌、共享重启切换令牌与 PID、显式停止。
 * 运行：node test/shared-window-integration.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawnSync, spawn } = require('child_process');

let passed = 0;
function ok(cond, name) {
  if (!cond) {
    console.error('  ✗ ' + name);
    throw new Error('断言失败: ' + name);
  }
  passed += 1;
  console.log('  ✓ ' + name);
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

function portReachable(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
    s.setTimeout(800, () => { s.destroy(); resolve(false); });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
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

/** 启动一个独立进程的极简 HTTP 服务，用于验证端口兜底不会误杀无关监听进程。 */
function startDummyHttpServer(port) {
  return new Promise((resolve, reject) => {
    const code = `const http=require('http');const s=http.createServer((q,r)=>{r.writeHead(200,{'content-type':'text/plain'});r.end('ok')});s.listen(${port},'127.0.0.1',()=>console.log('READY'));`;
    const child = spawn(process.execPath, ['-e', code], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* noop */ }
      reject(new Error('dummy HTTP 服务启动超时：' + out.slice(-300)));
    }, 5000);
    child.stdout.on('data', (c) => {
      out += c.toString();
      if (out.includes('READY')) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

function startWorker(root, env, mode, resultPath, timeoutMs = 60000) {
  const worker = path.join(__dirname, 'fixtures', 'shared-window-worker.js');
  const child = spawn(process.execPath, [worker, mode, resultPath], {
    cwd: root,
    env: Object.assign({}, process.env, env),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  let out = '';
  child.stdout.on('data', (c) => { out += c.toString(); });
  child.stderr.on('data', (c) => { out += c.toString(); });
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* noop */ }
      reject(new Error(`${mode} worker 超时：` + out.slice(-1000)));
    }, timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      let result = null;
      try { result = JSON.parse(fs.readFileSync(resultPath, 'utf8')); } catch { /* 忽略 */ }
      if (code !== 0 || !result) {
        reject(new Error(`${mode} worker 失败 code=${code}: ` + out.slice(-1000)));
        return;
      }
      resolve(result);
    });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
  return { child, done, resultPath };
}

function runWorker(root, env, mode, resultPath) {
  return startWorker(root, env, mode, resultPath).done;
}

function readResultFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shared-int-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  process.env.DSH_HOME = home; // 测试进程自身也读取同一个临时共享目录
  const port = await freePort();
  const targetUrl = `http://127.0.0.1:${port}`;
  const spawnLog = path.join(root, 'spawns.jsonl');

  // 创建跨平台可执行的 dsh 命令 wrapper，指向 mock-dsh-cli.js。
  let wrapper;
  if (process.platform === 'win32') {
    wrapper = path.join(root, 'mock-dsh.cmd');
    const cli = path.join(__dirname, 'fixtures', 'mock-dsh-cli.js');
    fs.writeFileSync(wrapper, `@echo off\r\nnode "${cli}" %*\r\n`);
  } else {
    wrapper = path.join(root, 'mock-dsh.sh');
    const cli = path.join(__dirname, 'fixtures', 'mock-dsh-cli.js');
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec node "${cli}" "$@"\n`, { mode: 0o755 });
  }

  const baseEnv = {
    DSH_HOME: home,
    MOCK_SPAWN_LOG: spawnLog,
    TEST_DSH_URL: targetUrl,
    TEST_DSH_PORT: String(port),
    TEST_DSH_COMMAND: wrapper
  };

  let statePid = null;
  let externalChild = null;
  try {
    console.log('[1] 窗口 A 启动共享 dsh 并接入认证；窗口退出后服务仍存活');
    const resA = await runWorker(root, baseEnv, 'ensure', path.join(root, 'res-a.json'));
    ok(resA.ok && resA.selfStatus === 200 && resA.hasCookie, '窗口 A 通过共享服务完成代理认证（200）');
    ok(!!resA.pid, '共享状态记录了服务 PID');
    statePid = resA.pid;
    await sleep(250);
    let spawns = fs.readFileSync(spawnLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    ok(spawns.length === 1, '只启动了一个 dsh 进程');
    ok(await portReachable(port), '窗口 A 退出（deactivate）后端口仍可访问');
    const shared = require('../shared-service.js');
    const st1 = shared.readState(targetUrl);
    ok(st1 && st1.pid === statePid && st1.token === resA.token, '共享状态在窗口退出后仍保留 PID 与令牌');

    console.log('[2] 窗口 B 复用已有实例：不重复启动进程，认证无需人工粘贴令牌');
    const resB = await runWorker(root, baseEnv, 'ensure', path.join(root, 'res-b.json'));
    ok(resB.ok && resB.selfStatus === 200 && resB.hasCookie, '窗口 B 复用共享令牌完成认证（200）');
    ok(resB.pid === statePid, '窗口 B 复用同一个 dsh PID');
    ok(resB.token === resA.token, '窗口 B 使用同一个启动令牌');
    spawns = fs.readFileSync(spawnLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    ok(spawns.length === 1, '窗口 B 未启动新的 dsh 进程');

    console.log('[2.5] 新窗口打开面板默认不接入已运行的共享 dsh，需点击启动按钮');
    const resGate = await runWorker(root, baseEnv, 'new-window-gate', path.join(root, 'res-gate.json'));
    ok(resGate.ok, '共享 dsh 已运行时，新窗口侧边栏/标签页仍返回未启动引导页');
    ok(resGate.sidebar && resGate.sidebar.kind === 'idle' && /已在运行/.test(resGate.sidebar.reason || ''),
      '侧边栏提示检测到已有 dsh 运行，点击启动按钮后连接');
    ok(resGate.tab && resGate.tab.kind === 'idle' && /已在运行/.test(resGate.tab.reason || ''),
      '标签页同样不自动打开，需点击启动按钮');
    ok(resGate.activeClientsCount === 0, '仅打开启动引导页、未连接服务的窗口不计入共享使用租约');
    spawns = fs.readFileSync(spawnLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    ok(spawns.length === 1, '新窗口打开面板不会启动或重启 dsh 进程');

    console.log('[3] 共享重启：窗口 B 保持在线，窗口 A 重启后窗口 B 自动切换令牌并恢复 200');
    const watchWorker = startWorker(root, baseEnv, 'watch', path.join(root, 'res-watch.json'));
    let watchReady = null;
    for (let i = 0; i < 60; i++) {
      watchReady = readResultFile(watchWorker.resultPath);
      if (watchReady && watchReady.phase === 'ready') break;
      await sleep(150);
    }
    ok(watchReady && watchReady.phase === 'ready', '窗口 B 保持在线并完成初始认证');
    const resR = await runWorker(root, baseEnv, 'restart', path.join(root, 'res-r.json'));
    ok(resR.ok && resR.restartOk && resR.selfStatus === 200, '共享重启后当前窗口代理恢复 200');
    ok(resR.oldPid !== resR.newPid && resR.newPid > 0, '重启前后 PID 已变化');
    ok(resR.oldToken !== resR.newToken && !!resR.newToken, '重启前后令牌已变化');
    const resW = await watchWorker.done;
    ok(resW.ok && resW.phase === 'changed' && resW.selfStatus === 200, '窗口 B 在重启后自动切换令牌并恢复 200');
    ok(resW.newToken === resR.newToken, '窗口 B 自动获取到重启后的新令牌');
    statePid = resR.newPid;
    spawns = fs.readFileSync(spawnLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    ok(spawns.length === 2, '重启后共启动过 2 个 dsh 进程');

    console.log('[3.5] 陈旧 externalLog 令牌不覆盖可信共享状态令牌');
    const staleExtLog = path.join(root, 'stale-external.log');
    fs.writeFileSync(staleExtLog, `dsh web: http://127.0.0.1:${port}/?token=STALE_OLD_TOKEN_123456789\n`);
    const staleNow = new Date();
    fs.utimesSync(staleExtLog, staleNow, staleNow);
    const staleEnv = Object.assign({}, baseEnv, { TEST_EXTERNAL_LOG: staleExtLog });
    const resStaleToken = await runWorker(root, staleEnv, 'ensure', path.join(root, 'res-stale-token.json'));
    ok(resStaleToken.ok && resStaleToken.selfStatus === 200 && resStaleToken.token === resR.newToken, '旧外部日志不会覆盖共享状态新令牌');
    const stAfterStale = shared.readState(targetUrl);
    ok(stAfterStale && stAfterStale.token === resR.newToken, '共享状态令牌未被旧外部日志污染');

    console.log('[3.6] 在途 render 不会覆盖其他窗口停止后的已停止页');
    const resRace = await runWorker(root, baseEnv, 'stop-render-race', path.join(root, 'res-race.json'));
    ok(resRace.ok && resRace.handled && resRace.description === '已停止',
      '停止前发出的 render 结果不会覆盖已停止页');
    ok(resRace.hasStopReason && resRace.hasStartBtn, '面板保留已停止提示与启动按钮页');

    console.log('[3.9] 已显示面板的窗口 B：另一窗口停止后自动切换到已停止启动页');
    const watchStopPath = path.join(root, 'res-watch-stop.json');
    const stopWatcher = startWorker(root, baseEnv, 'watch-stop-ui', watchStopPath, 30000);
    let stopWatchReady = false;
    for (let i = 0; i < 150; i++) {
      const cur = readResultFile(watchStopPath);
      if (cur && cur.phase === 'ready') { stopWatchReady = true; break; }
      await sleep(100);
    }
    ok(stopWatchReady, '窗口 B 面板已进入已连接状态并开始监听共享状态');

    console.log('[4] 显式停止共享 dsh：清理状态并释放端口');
    const resS = await runWorker(root, baseEnv, 'stop', path.join(root, 'res-s.json'));
    ok(resS.ok && resS.stopped && !resS.stateAfter, 'stopSharedDsh 清理共享状态');
    ok(resS.stoppedMarker === true, '停止后写入跨窗口「手动停止」标记');
    ok(!fs.existsSync(shared.pathsForTarget(targetUrl).heartbeatPath), '停止后心跳文件也被清理');
    statePid = null;
    await sleep(300);
    ok(!(await portReachable(port)), '停止后端口不再监听');
    const resWatchStop = await stopWatcher.done;
    ok(resWatchStop.ok && resWatchStop.phase === 'stopped', '窗口 B 检测到其他窗口停止并切换到已停止页');
    ok(resWatchStop.hasStartBtn && !resWatchStop.hasOldIframe && resWatchStop.description === '已停止' && resWatchStop.reasonShown,
      '窗口 B 旧 iframe 被替换为带启动按钮的已停止页');

    console.log('[4.1] 手动停止后后台同步/自动检查不会重新拉起 dsh');
    const spawnsBeforeStoppedCheck = fs.readFileSync(spawnLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
    const resVerifyStopped = await runWorker(root, baseEnv, 'verify-stopped', path.join(root, 'res-verify-stopped.json'));
    ok(resVerifyStopped.ok && resVerifyStopped.syncChanged === false && resVerifyStopped.running === false,
      '停止后同步旧日志与自动启动检查都不会恢复运行');
    ok(!resVerifyStopped.stateAfter && resVerifyStopped.stoppedMarker === true, '停止后状态保持为空且停止标记仍在');
    await sleep(200);
    const spawnsAfterStoppedCheck = fs.readFileSync(spawnLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
    ok(spawnsAfterStoppedCheck === spawnsBeforeStoppedCheck, '停止后没有任何新 dsh 进程被启动');
    ok(!(await portReachable(port)), '停止后端口保持未监听');

    console.log('[4.2] 打开面板默认不启动；点击启动按钮（force）才启动');
    shared.clearStopped(targetUrl);
    const spawnsBeforeIdleStart = fs.readFileSync(spawnLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
    const resIdleStart = await runWorker(root, baseEnv, 'idle-force-start', path.join(root, 'res-idle-start.json'));
    ok(resIdleStart.ok && resIdleStart.auto === false && !resIdleStart.stateAfterAuto,
      '即使 dshPanel.autoStart=true，非显式启动检查也不会拉起 dsh');
    ok(resIdleStart.started === true && !!resIdleStart.state && resIdleStart.stoppedMarker === false,
      '显式 force 启动成功并清除手动停止标记');
    ok(await portReachable(port), '显式启动后端口开始监听');
    const spawnsAfterIdleStart = fs.readFileSync(spawnLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
    ok(spawnsAfterIdleStart === spawnsBeforeIdleStart + 1, '显式启动恰好新增 1 个 dsh 进程');
    const resStopAgain = await runWorker(root, baseEnv, 'stop', path.join(root, 'res-stop-again.json'));
    ok(resStopAgain.ok, '显式启动后可再次停止');
    shared.clearStopped(targetUrl);

    console.log('[4.25] 显式启动等待共享锁期间写入的停止标记会在锁内清除');
    const resLockStart = await runWorker(root, baseEnv, 'start-during-stop-lock', path.join(root, 'res-lock-start.json'));
    ok(resLockStart.ok && resLockStart.started && resLockStart.hasState && resLockStart.stoppedMarker === false,
      '获得共享锁后清除等待期间写入的停止标记并成功启动');
    statePid = resLockStart.pid || statePid;
    const resStopAfterLock = await runWorker(root, baseEnv, 'stop', path.join(root, 'res-stop-after-lock.json'));
    ok(resStopAfterLock.ok, '清理锁内启动场景的共享实例');
    statePid = null;
    shared.clearStopped(targetUrl);

    console.log('[4.3] 再次启动前清空旧日志：旧令牌不会污染新实例启动与认证');
    const oldLogPaths = shared.pathsForTarget(targetUrl);
    fs.writeFileSync(oldLogPaths.logPath, `dsh web: ${targetUrl}/?token=STALE_LOG_TOKEN_123456789\n`);
    const resOldLog = await runWorker(root, Object.assign({}, baseEnv, { MOCK_TOKEN_DELAY_MS: '1200' }), 'ensure', path.join(root, 'res-old-log.json'));
    ok(resOldLog.ok && resOldLog.selfStatus === 200 && resOldLog.token !== 'STALE_LOG_TOKEN_123456789',
      '存在旧日志时仍等待新实例令牌并认证成功');
    const stAfterOldLog = shared.readState(targetUrl);
    ok(stAfterOldLog && stAfterOldLog.token === resOldLog.token, '旧日志令牌未污染共享状态');
    statePid = resOldLog.pid || statePid;

    console.log('[4.35] 关闭最后一个 DSH 视图后释放租约并重置启动批准状态');
    const resViewClose = await runWorker(root, baseEnv, 'view-close-lease', path.join(root, 'res-view-close.json'));
    ok(resViewClose.ok && resViewClose.leaseBefore === 1 && resViewClose.leaseOpen === 1,
      '打开的 DSH 视图登记窗口租约');
    ok(resViewClose.leaseAfter === 0 && resViewClose.gateOk === false && resViewClose.gateKind === 'idle',
      '关闭视图后移除租约，重新打开仍显示启动引导页');

    const resStopOldLog = await runWorker(root, baseEnv, 'stop', path.join(root, 'res-stop-old-log.json'));
    ok(resStopOldLog.ok, '清理旧日志场景的共享实例');
    statePid = null;
    shared.clearStopped(targetUrl);

    console.log('[4.4] 启动过程中关闭最后一个视图：不残留批准状态与租约');
    const resStartClose = await runWorker(
      root,
      Object.assign({}, baseEnv, { MOCK_TOKEN_DELAY_MS: '1500' }),
      'start-close-race',
      path.join(root, 'res-start-close.json')
    );
    ok(resStartClose.ok && resStartClose.portUp && resStartClose.hasState && resStartClose.lease === 0,
      '服务已启动但启动期间关闭视图后不保留窗口租约');
    ok(resStartClose.gateOk === false && resStartClose.gateKind === 'idle',
      '重新打开面板仍显示未启动引导页，不自动加载 DSH');
    const resStopStartClose = await runWorker(root, baseEnv, 'stop', path.join(root, 'res-stop-start-close.json'));
    ok(resStopStartClose.ok, '清理启动关闭竞态场景的共享实例');
    statePid = null;
    shared.clearStopped(targetUrl);

    console.log('[4.45] 重启过程中关闭最后一个视图：不残留窗口租约');
    const resRestartClose = await runWorker(
      root,
      Object.assign({}, baseEnv, { MOCK_TOKEN_DELAY_MS: '1500' }),
      'restart-close-race',
      path.join(root, 'res-restart-close.json')
    );
    ok(resRestartClose.ok && resRestartClose.newPid && resRestartClose.statePid === resRestartClose.newPid,
      '重启期间关闭视图后服务已完成重启但不挂窗口租约');
    ok(resRestartClose.lease === 0 && resRestartClose.gateOk === false && resRestartClose.gateKind === 'idle',
      '重启期间关闭视图后重新打开仍显示启动引导页');
    const resStopRestartClose = await runWorker(root, baseEnv, 'stop', path.join(root, 'res-stop-restart-close.json'));
    ok(resStopRestartClose.ok, '清理重启关闭竞态场景的共享实例');
    statePid = null;
    shared.clearStopped(targetUrl);

    console.log('[4.46] 重启期间发起的新渲染不会被较早重启结果覆盖');
    const resRestartRender = await runWorker(
      root,
      Object.assign({}, baseEnv, { MOCK_TOKEN_DELAY_MS: '1500' }),
      'restart-render-race',
      path.join(root, 'res-restart-render.json')
    );
    ok(resRestartRender.ok && resRestartRender.newPid && resRestartRender.statePid === resRestartRender.newPid,
      '重启期间的新渲染保留自己的引导页，不被重启结果覆盖');
    ok(resRestartRender.duringHasStartBtn && resRestartRender.afterHasStartBtn && !resRestartRender.afterHasIframe
      && resRestartRender.lease === 0,
      '重启被新渲染取代后不残留租约或 iframe 覆盖');
    const resStopRestartRender = await runWorker(root, baseEnv, 'stop', path.join(root, 'res-stop-restart-render.json'));
    ok(resStopRestartRender.ok, '清理重启渲染竞态场景的共享实例');
    statePid = null;
    shared.clearStopped(targetUrl);

    console.log('[4.47] 已停止页点击重启/启动不被共享令牌同步覆盖为引导页');
    const slowTokenEnv = Object.assign({}, baseEnv, { MOCK_TOKEN_DELAY_MS: '800' });
    const resRestartStopped = await runWorker(root, slowTokenEnv, 'restart-from-stopped', path.join(root, 'res-restart-stopped.json'));
    ok(resRestartStopped.ok && resRestartStopped.newPid, '从已停止页重启成功并渲染 iframe 面板');
    ok(resRestartStopped.hasIframe && !resRestartStopped.hasStartBtn && !resRestartStopped.stoppedMarker,
      '重启完成后面板保持已连接，不落回已停止/未启动引导页');
    const resStopRestartStopped = await runWorker(root, baseEnv, 'stop', path.join(root, 'res-stop-restart-stopped.json'));
    ok(resStopRestartStopped.ok, '清理已停止页重启场景的共享实例');
    statePid = null;
    shared.clearStopped(targetUrl);

    const resStartStopped = await runWorker(root, slowTokenEnv, 'start-from-stopped', path.join(root, 'res-start-stopped.json'));
    ok(resStartStopped.ok && resStartStopped.newPid, '从已停止页启动成功并渲染 iframe 面板');
    ok(resStartStopped.hasIframe && !resStartStopped.hasStartBtn && !resStartStopped.stoppedMarker,
      '启动完成后面板保持已连接，不落回未启动引导页');
    const resStopStartStopped = await runWorker(root, baseEnv, 'stop', path.join(root, 'res-stop-start-stopped.json'));
    ok(resStopStartStopped.ok, '清理已停止页启动场景的共享实例');
    statePid = null;
    shared.clearStopped(targetUrl);

    console.log('[4.5] 陈旧共享状态 PID 不误杀无关进程');
    const dummyChild = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], {
      windowsHide: true,
      stdio: 'ignore'
    });
    try {
      const stalePaths = shared.pathsForTarget(targetUrl);
      try { fs.unlinkSync(stalePaths.heartbeatPath); } catch { /* noop */ }
      shared.writeState(targetUrl, {
        host: '127.0.0.1',
        port,
        pid: dummyChild.pid,
        supervisorPid: dummyChild.pid,
        ownerPid: dummyChild.pid,
        logPath: stalePaths.logPath,
        token: 'STALE_FAKE_TOKEN_123456789',
        tokenUpdatedAt: Date.now(),
        startedAt: Date.now()
      });
      ok(!fs.existsSync(stalePaths.heartbeatPath), '陈旧状态没有新鲜心跳');
      const resStaleStop = await runWorker(root, baseEnv, 'stop', path.join(root, 'res-stale-stop.json'));
      ok(resStaleStop.ok && resStaleStop.stopped && !resStaleStop.stateAfter, '端口未监听时只清理陈旧状态');
      await sleep(200);
      ok(shared.isProcessAlive(dummyChild.pid), '陈旧状态 PID 指向的无关进程未被误杀');
    } finally {
      try { dummyChild.kill(); } catch { /* noop */ }
    }

    console.log('[4.6] URL 端口与 dshPanel.port 不一致时不误杀配置端口上的进程');
    const mismatchUrlPort = await freePort();
    const mismatchCfgPort = await freePort();
    const mismatchUrl = `http://127.0.0.1:${mismatchUrlPort}`;
    const targetDummy = await startDummyHttpServer(mismatchUrlPort);
    const innocentDummy = await startDummyHttpServer(mismatchCfgPort);
    try {
      shared.removeState(mismatchUrl);
      shared.clearStopped(mismatchUrl);
      const mismatchEnv = Object.assign({}, baseEnv, {
        TEST_DSH_URL: mismatchUrl,
        TEST_DSH_PORT: String(mismatchCfgPort),
        TEST_EXTERNAL_LOG: ''
      });
      const resMismatch = await runWorker(root, mismatchEnv, 'stop', path.join(root, 'res-stop-mismatch.json'));
      ok(resMismatch.stopped === false, '端口不一致且无共享状态时停止返回失败');
      ok(await portReachable(mismatchCfgPort), '配置端口上的无关监听进程未被误杀');
      ok(await portReachable(mismatchUrlPort), 'URL 端口上的目标进程未被误杀');
    } finally {
      killPid(targetDummy.pid);
      killPid(innocentDummy.pid);
      shared.removeState(mismatchUrl);
      shared.clearStopped(mismatchUrl);
    }

    console.log('[4.7] 同端口无 DSH 令牌握手时拒绝兜底杀端口');
    const samePort = await freePort();
    const sameUrl = `http://127.0.0.1:${samePort}`;
    const sameDummy = await startDummyHttpServer(samePort);
    try {
      shared.removeState(sameUrl);
      shared.clearStopped(sameUrl);
      const sameEnv = Object.assign({}, baseEnv, {
        TEST_DSH_URL: sameUrl,
        TEST_DSH_PORT: String(samePort),
        TEST_EXTERNAL_LOG: ''
      });
      const resSamePort = await runWorker(root, sameEnv, 'stop', path.join(root, 'res-stop-same-port.json'));
      ok(resSamePort.stopped === false && !resSamePort.stateAfter,
        '无共享状态且同端口服务不响应 DSH 令牌握手时停止返回失败');
      ok(await portReachable(samePort), '同端口上的无关 HTTP 服务未被误杀');
    } finally {
      killPid(sameDummy.pid);
      shared.removeState(sameUrl);
      shared.clearStopped(sameUrl);
    }

    console.log('[5] 外部启动 dsh：通过 dshPanel.externalLogPath 日志读取令牌并复用');
    const extPort = await freePort();
    const extUrl = `http://127.0.0.1:${extPort}`;
    const extLog = path.join(root, 'external-dsh.log');
    const extFd = fs.openSync(extLog, 'w', 0o600);
    try {
      const cli = path.join(__dirname, 'fixtures', 'mock-dsh-cli.js');
      externalChild = spawn(process.execPath, [cli, 'web', '--host', '127.0.0.1', '--port', String(extPort), '--no-open'], {
        env: Object.assign({}, process.env, { MOCK_SPAWN_LOG: spawnLog }),
        windowsHide: true,
        detached: true,
        stdio: ['ignore', extFd, extFd]
      });
      externalChild.unref();
    } finally {
      try { fs.closeSync(extFd); } catch { /* noop */ }
    }
    for (let i = 0; i < 80 && !(await portReachable(extPort)); i++) await sleep(100);
    ok(await portReachable(extPort), '外部 dsh 已监听端口');
    let extLogText = fs.readFileSync(extLog, 'utf8');
    for (let i = 0; i < 40 && !/dsh web:/i.test(extLogText); i++) {
      await sleep(100);
      extLogText = fs.readFileSync(extLog, 'utf8');
    }
    ok(/dsh web:/i.test(extLogText), '外部 dsh 日志包含认证链接');
    const spawnsBeforeExt = fs.readFileSync(spawnLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
    const extEnv = Object.assign({}, baseEnv, {
      TEST_DSH_URL: extUrl,
      TEST_DSH_PORT: String(extPort),
      TEST_EXTERNAL_LOG: extLog
    });
    const resExt = await runWorker(root, extEnv, 'ensure', path.join(root, 'res-ext.json'));
    ok(resExt.ok && resExt.selfStatus === 200 && resExt.hasCookie, '外部日志令牌让窗口完成静默认证（200）');
    const sharedMod = require('../shared-service.js');
    const extState = sharedMod.readState(extUrl);
    ok(!!extState && !!extState.token && resExt.token === extState.token, '外部日志令牌已写回共享状态');
    const spawnsAfterExt = fs.readFileSync(spawnLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
    ok(spawnsAfterExt === spawnsBeforeExt, '外部实例已运行时未重复启动 dsh');
    const resExtStop = await runWorker(root, extEnv, 'stop', path.join(root, 'res-stop-ext.json'));
    ok(resExtStop.stopped && !resExtStop.stateAfter, 'DSH 令牌握手成功后无 PID 的外部实例仍可按端口停止');
    let extPortAlive = true;
    for (let i = 0; i < 20 && extPortAlive; i++) {
      extPortAlive = await portReachable(extPort);
      if (extPortAlive) await sleep(100);
    }
    ok(!extPortAlive, '外部实例端口已释放');
    externalChild = null;
    try { sharedMod.removeState(extUrl); sharedMod.clearStopped(extUrl); } catch { /* noop */ }

    console.log('[6] killOnDispose 未显式设置时的默认值');
    const resCfgDefault = await runWorker(root, Object.assign({}, baseEnv, { TEST_OMIT_KILL_ON_DISPOSE: '1' }), 'kill-config', path.join(root, 'res-cfg-default.json'));
    ok(resCfgDefault.ok && resCfgDefault.shared === false && resCfgDefault.nonShared === true, '未显式设置：共享默认不结束、非共享默认结束');
    const resCfgExplicit = await runWorker(root, baseEnv, 'kill-config', path.join(root, 'res-cfg-explicit.json'));
    ok(resCfgExplicit.ok && resCfgExplicit.shared === false && resCfgExplicit.nonShared === false, '显式 false 时两种模式都服从用户设置');
  } finally {
    try {
      const shared = require('../shared-service.js');
      const st = shared.readState(targetUrl);
      if (st && st.pid) killPid(st.pid);
      if (statePid && statePid !== (st && st.pid)) killPid(statePid);
      if (externalChild && externalChild.pid) killPid(externalChild.pid);
    } catch { /* noop */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* noop */ }
  }

  console.log('\n全部通过：' + passed + ' 项断言 ✓');
  process.exit(0);
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});