#!/usr/bin/env node
'use strict';
/**
 * 模拟一个 VS Code 窗口：detached 启动 mock dsh web、把令牌写入共享状态后退出。
 * 用于验证「窗口关闭后共享服务继续存活」与「另一个窗口读取共享状态复用」。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const shared = require('../../shared-service');

async function main() {
  const target = process.argv[2];
  const dir = process.argv[3];
  const port = Number(process.argv[4]);
  const token = process.argv[5];
  const paths = shared.pathsForTarget(target, { dir });
  shared.ensureDir(paths.dir);
  const logFd = fs.openSync(paths.logPath, 'w', 0o600);
  let child;
  try {
    child = spawn(process.execPath, [path.join(__dirname, 'mock-dsh-web.js'), String(port), token], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd]
    });
  } finally {
    try { fs.closeSync(logFd); } catch { /* noop */ }
  }
  if (child.unref) child.unref();
  shared.writeState(target, {
    host: '127.0.0.1',
    port,
    pid: child.pid,
    ownerPid: process.pid,
    logPath: paths.logPath,
    token: null,
    startedAt: Date.now()
  }, { dir });

  const deadline = Date.now() + 5000;
  let hit = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    hit = shared.readTokenFromLog(paths.logPath);
    if (hit && hit.token) break;
  }
  if (!hit || !hit.token) {
    console.error('mock dsh web did not print token');
    process.exit(2);
  }
  shared.writeState(target, { token: hit.token, tokenUpdatedAt: Date.now() }, { dir });
  console.log(JSON.stringify({ pid: child.pid, token: hit.token }));
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});