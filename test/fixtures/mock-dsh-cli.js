#!/usr/bin/env node
'use strict';
/**
 * 测试用 mock dsh CLI：
 * - `--version` 输出模拟版本；
 * - `web --help` 输出包含 --no-open 的帮助；
 * - `web --host H --port P [--no-open]` 启动模拟 dsh web，按真实格式打印认证链接。
 */
const fs = require('fs');
const http = require('http');

const argv = process.argv.slice(2);

if (argv.includes('--version')) {
  console.log('dsh-mock 0.0.0-test');
  process.exit(0);
}
if (argv[0] === 'web' && argv.includes('--help')) {
  console.log('Usage: dsh web [--host <host>] [--port <port>] [--no-open]');
  process.exit(0);
}
if (argv[0] !== 'web') {
  console.error('mock dsh: only web subcommand is supported');
  process.exit(1);
}

function valueOf(flag, fallback) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
}

const host = valueOf('--host', '127.0.0.1');
const port = Number(valueOf('--port', '3080'));
const token = `MOCK_${process.pid}_${Date.now().toString(36)}_abc123`;

if (process.env.MOCK_SPAWN_LOG) {
  try {
    fs.appendFileSync(process.env.MOCK_SPAWN_LOG, JSON.stringify({ pid: process.pid, port, at: Date.now() }) + '\n');
  } catch { /* noop */ }
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  if (u.searchParams.get('token') === token) {
    res.writeHead(303, {
      location: '/',
      'set-cookie': `dsh_mock=${token}; Path=/; HttpOnly`,
      'content-type': 'text/plain'
    });
    res.end('redirecting');
    return;
  }
  const cookie = String(req.headers.cookie || '');
  if (cookie.includes(`dsh_mock=${token}`)) {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }
  res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('auth required');
});

server.on('error', (e) => {
  console.error('mock dsh listen error: ' + e.message);
  process.exit(2);
});

server.listen(port, host, () => {
  const actualPort = server.address().port;
  const delayMs = Math.max(0, Number(process.env.MOCK_TOKEN_DELAY_MS) || 0);
  const announce = () => console.log(`dsh web: http://${host}:${actualPort}/?token=${token}`);
  if (delayMs > 0) setTimeout(announce, delayMs);
  else announce();
});

function shutdown() {
  try { server.close(() => process.exit(0)); } catch { process.exit(0); }
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);