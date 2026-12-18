#!/usr/bin/env node
'use strict';
/**
 * 共享 dsh web 的脱离窗口守护进程（detached supervisor）：
 * - 由扩展以 detached Node 进程启动，负责拉起 dsh 子进程；
 * - 把 dsh 的 stdout/stderr 写入仅当前用户可读的私有日志（不依赖 shell 的文件描述符继承）；
 * - 子进程一启动就把 PID/日志路径写入共享状态，捕获认证链接后立即写入令牌；
 * - dsh 退出时清理匹配自己 PID 的共享状态并退出。
 *
 * 设计原因：Windows 上 `spawn(cmd, ..., { shell:true, detached:true, stdio:fd })`
 * 经过 cmd.exe 时文件描述符不会传给真正的 node 子进程，日志会为空；由 detached
 * Node 守护进程持有普通 pipe 再写日志，跨平台行为一致。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const shared = require('./shared-service');

function fail(message) {
  try { process.stderr.write('[dsh-shared-launcher] ' + message + '\n'); } catch { /* noop */ }
  process.exit(1);
}

let spec;
try {
  const raw = process.env.DSH_SHARED_LAUNCH_SPEC || '';
  if (!raw) fail('missing DSH_SHARED_LAUNCH_SPEC');
  spec = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
} catch (e) {
  fail('invalid spec: ' + (e && e.message ? e.message : e));
}
if (!spec || !spec.target || !spec.logPath || !spec.cmdText || !Array.isArray(spec.args)) {
  fail('incomplete spec');
}

const opts = { dir: spec.shareDir };
const startedAt = Date.now();
let logFd;
let child = null;
let cleaned = false;
let heartbeatTimer = null;

function beat() {
  try {
    shared.touchHeartbeat(spec.target, opts, {
      pid: child && child.pid ? child.pid : null,
      supervisorPid: process.pid,
      startedAt
    });
  } catch { /* 心跳失败时由状态超时兜底 */ }
}

function logWrite(data) {
  if (logFd === undefined) return;
  try { fs.writeSync(logFd, data); } catch { /* 日志写失败不中断服务 */ }
}

function cleanup() {
  if (cleaned) return;
  cleaned = true;
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  try {
    if (child && child.pid) shared.removeStateIfPid(spec.target, child.pid, opts);
  } catch { /* noop */ }
  try {
    if (logFd !== undefined) fs.closeSync(logFd);
  } catch { /* noop */ }
  logFd = undefined;
}

try {
  if (spec.shareDir) shared.ensureDir(spec.shareDir);
  else shared.ensureDir(path.dirname(spec.logPath));
  logFd = fs.openSync(spec.logPath, 'w', 0o600);
} catch (e) {
  fail('open log failed: ' + (e && e.message ? e.message : e));
}

try {
  child = spawn(spec.cmdText, spec.args, {
    cwd: spec.cwd || process.cwd(),
    shell: !!spec.shell,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    // POSIX 下让 dsh 成为独立进程组组长，便于按 PID 结束整棵进程树。
    detached: process.platform !== 'win32'
  });
} catch (e) {
  logWrite('\n[supervisor] spawn dsh failed: ' + (e && e.message ? e.message : String(e)) + '\n');
  cleanup();
  fail('spawn dsh failed');
}

try {
  // 先把占位状态写好（清掉上一次的旧令牌），再开始读子进程输出。
  shared.writeState(spec.target, {
    host: spec.host,
    port: spec.port,
    pid: child.pid || null,
    supervisorPid: process.pid,
    ownerPid: spec.ownerPid || null,
    logPath: spec.logPath,
    token: null,
    startedAt
  }, opts);
  // 立即写一次心跳，之后定期刷新，供其他窗口校验状态里的 PID 仍是当前存活实例。
  beat();
  heartbeatTimer = setInterval(beat, 10000);
  if (heartbeatTimer.unref) heartbeatTimer.unref();
} catch (e) {
  logWrite('\n[supervisor] write state failed: ' + (e && e.message ? e.message : String(e)) + '\n');
}

function handleLine(line) {
  const m = line.match(/dsh web:\s*(\S+)/);
  if (!m) return;
  const tm = m[1].match(/[?&]token=([A-Za-z0-9_.-]+)/);
  if (!tm) return;
  try {
    shared.writeState(spec.target, {
      pid: child.pid || null,
      supervisorPid: process.pid,
      logPath: spec.logPath,
      token: tm[1],
      tokenUpdatedAt: Date.now()
    }, opts);
  } catch { /* 扩展侧日志读取仍会兜底写入令牌 */ }
}

function attach(stream) {
  if (!stream) return;
  let buf = '';
  stream.on('data', (chunk) => {
    logWrite(chunk);
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      handleLine(line);
    }
    if (buf.length > 64 * 1024) buf = '';
  });
  stream.on('error', () => { /* 子进程退出时 pipe 可能报错，忽略 */ });
}

attach(child.stdout);
attach(child.stderr);

child.on('error', (err) => {
  logWrite('\n[supervisor] dsh error: ' + (err && err.message ? err.message : String(err)) + '\n');
  cleanup();
  process.exit(1);
});

child.on('exit', (code) => {
  logWrite('\n[supervisor] dsh exited code=' + (code == null ? 'null' : code) + '\n');
  cleanup();
  process.exit(0);
});

function shutdown() {
  if (child && child.pid) {
    try { child.kill(); } catch { /* noop */ }
  }
  setTimeout(() => {
    cleanup();
    process.exit(0);
  }, 500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);