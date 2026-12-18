#!/usr/bin/env node
'use strict';
// 测试用最小 dsh web 替身：打印与真实 dsh 相同的认证链接格式，并校验 token/cookie。
const http = require('http');

const port = Number(process.argv[2] || 0);
const token = String(process.argv[3] || 'mock-token-1234567890');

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

server.listen(port, '127.0.0.1', () => {
  const actualPort = server.address().port;
  console.log(`dsh web: http://127.0.0.1:${actualPort}/?token=${token}`);
});

function shutdown() {
  try { server.close(() => process.exit(0)); } catch { process.exit(0); }
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);