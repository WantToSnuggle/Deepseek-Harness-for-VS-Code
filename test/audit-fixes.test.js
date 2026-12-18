'use strict';
/**
 * 全量审查修复回归测试：
 *  - 合成请求识别不再误吞正常用户提问；
 *  - 无代理时认证引导不提供会死循环的「粘贴认证链接」；
 *  - 关闭内置插件开关时移除 profile 声明与落盘副本；
 *  - 空 meta 陈旧锁能在等待超时内被接管；
 *  - Copilot 冷启动自动拉起 dsh 后，RPC 走带 Cookie 的认证代理基址。
 * 运行：node test/audit-fixes.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const net = require('net');
const http = require('http');
const https = require('https');
const Module = require('module');
const assert = require('assert');

let passed = 0;
function ok(cond, name) {
  if (!cond) {
    console.error('  ✗ ' + name);
    throw new Error('断言失败: ' + name);
  }
  passed += 1;
  console.log('  ✓ ' + name);
}

const settings = {};
const warningCalls = [];
const vscodeStub = {
  workspace: {
    getConfiguration: () => ({
      get: (key, def) => Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : def,
      inspect: () => ({})
    }),
    workspaceFolders: [],
    onDidChangeConfiguration: () => ({ dispose() {} }),
    onDidChangeWorkspaceFolders: () => ({ dispose() {} })
  },
  env: { remoteName: undefined, openExternal: async () => true, asExternalUri: async (u) => u },
  window: {
    activeTextEditor: null,
    showInformationMessage: async () => undefined,
    showErrorMessage: async () => undefined,
    showWarningMessage: (message, ...actions) => {
      warningCalls.push({ message, actions });
      return Promise.resolve(undefined);
    },
    setStatusBarMessage: () => ({ dispose() {} }),
    registerWebviewViewProvider: () => ({ dispose() {} }),
    createWebviewPanel: () => ({ dispose() {} }),
    onDidChangeActiveTextEditor: () => ({ dispose() {} })
  },
  commands: {
    registerCommand: () => ({ dispose() {} }),
    executeCommand: async () => {}
  },
  Uri: {
    parse: (u) => ({ toString: () => u }),
    file: (p) => ({ scheme: 'file', fsPath: p, path: p, toString: () => 'file://' + p })
  },
  ViewColumn: { One: 1 }
};

const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-audit-fixes-'));
process.env.DSH_HOME = path.join(root, 'dsh-home');
const ext = require(path.join(__dirname, '..', 'extension.js'));
const I = ext.__internals;
const shared = require(path.join(__dirname, '..', 'shared-service.js'));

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

const MOCK_DSH_SOURCE = `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const http = require('http');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('audit-mock 0.2.0'); process.exit(0); }
if (argv[0] === 'web' && argv.includes('--help')) {
  console.log('Usage: dsh web [--host <host>] [--port <port>] [--no-open]');
  process.exit(0);
}
function argOf(name, fallback) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === name && i + 1 < argv.length) return argv[i + 1];
    if (argv[i].startsWith(name + '=')) return argv[i].slice(name.length + 1);
  }
  return fallback;
}
const host = argOf('--host', '127.0.0.1');
const port = Number(argOf('--port', '3080'));
const token = 'MOCK_AUDIT_' + process.pid + '_abcdef0123456789';
const logFile = process.env.MOCK_AUDIT_LOG;
const holdTwo = process.env.MOCK_HOLD_TWO === '1';
let sessionSeq = 0;
const pendingCreates = [];
function log(obj) {
  if (!logFile) return;
  try { fs.appendFileSync(logFile, JSON.stringify(Object.assign({ pid: process.pid }, obj)) + '\\n'); } catch (_) { /* noop */ }
}
const server = http.createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const reqHost = String(req.headers.host || '');
  const cookie = String(req.headers.cookie || '');
  if (u.pathname === '/' && u.searchParams.get('token') === token) {
    res.writeHead(303, {
      location: '/',
      'set-cookie': 'dsh_audit=' + token + '; Path=/; HttpOnly',
      'content-type': 'text/plain'
    });
    res.end('redirect');
    return;
  }
  const authed = cookie.split(/;\\s*/).includes('dsh_audit=' + token);
  log({ method: req.method, path: u.pathname, host: reqHost, authed, hasCookie: !!cookie });
  if (!authed) {
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('auth required');
    return;
  }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let rpcId = '';
    try { rpcId = JSON.parse(body).rpcId || ''; } catch (_) { /* noop */ }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (u.pathname === '/api/session/create') {
      if (!holdTwo) {
        res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: { sessionId: 'audit-session' } } }));
        return;
      }
      // 并发用例：等两个聊天的 session/create 都到达再一起放行，确保两边都已读旧映射。
      pendingCreates.push({ res, rpcId });
      if (pendingCreates.length >= 2) {
        while (pendingCreates.length) {
          const item = pendingCreates.shift();
          sessionSeq += 1;
          item.res.end(JSON.stringify({
            type: 'server-response',
            rpcId: item.rpcId,
            result: { ok: true, value: { sessionId: 'audit-session-' + sessionSeq } }
          }));
        }
      }
      return;
    }
    res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: false, error: { message: 'audit stop' } } }));
  });
});
server.listen(port, host, () => {
  console.log('dsh web: http://' + host + ':' + server.address().port + '/?token=' + token);
});
function shutdown() {
  try { server.close(() => process.exit(0)); } catch (_) { process.exit(0); }
  setTimeout(() => process.exit(0), 300).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`;

async function main() {
  let childPids = [];
  try {
    console.log('[1] 合成请求识别不误吞真实提问');
    ok(I.detectSyntheticRequest([{ role: 'user', content: 'Please generate a unit test for this module' }]) === null,
      '裸提问 Please generate… 不再被本地吞掉');
    ok(I.detectSyntheticRequest([{ role: 'user', content: 'Return only a JSON array of file paths' }]) === null,
      '裸提问 Return only a JSON array… 不再被本地吞掉');
    ok(I.detectSyntheticRequest([{ role: 'user', content: '<userRequest>Please generate release notes</userRequest>' }]) === null,
      '被 <userRequest> 包装的提问不做合成判定');
    const prog = I.detectSyntheticRequest([{ role: 'user', content: 'Generate exactly 3 unique progress messages for the "edit code" scenario' }]);
    ok(prog && prog.kind === 'progress' && prog.count === 3 && prog.scenario === 'edit code',
      '特征明确的进度文案模板仍本地识别');
    const title = I.detectSyntheticRequest([{ role: 'user', content: 'Write a brief title for the following request: 修复登录问题' }]);
    ok(title && title.kind === 'title' && title.titleSeed === '修复登录问题',
      '特征明确的标题模板仍本地识别');

    console.log('[2] 无代理认证引导不提供粘贴认证链接');
    I.maybeGuideAuth(false);
    await new Promise((r) => setTimeout(r, 10));
    const guide = warningCalls[0];
    ok(guide && guide.actions.length === 1 && guide.actions[0] === '在浏览器中打开（携带令牌）',
      '无代理时只提供浏览器打开选项，不提供会循环弹窗的粘贴选项');
    ok(guide.message.includes('remoteAuthProxy'), '提示可启用 dshPanel.remoteAuthProxy');

    console.log('[3] 关闭内置插件开关时移除声明与落盘副本');
    const profileDir = path.join(root, 'profile');
    const plugin = 'dsh-demo-plugin';
    const pkgFile = path.join(profileDir, 'package.json');
    const vendorDir = path.join(profileDir, 'vendor', plugin);
    const installedDir = path.join(profileDir, 'node_modules', plugin);
    fs.mkdirSync(vendorDir, { recursive: true });
    fs.mkdirSync(installedDir, { recursive: true });
    fs.writeFileSync(path.join(vendorDir, 'index.js'), 'module.exports = 1;');
    fs.writeFileSync(path.join(installedDir, 'index.js'), 'module.exports = 1;');
    fs.writeFileSync(pkgFile, JSON.stringify({
      name: 'dsh-profile-web',
      private: true,
      dependencies: { [plugin]: 'file:./vendor/' + plugin, 'other-plugin': '^1.0.0' },
      dsh: { profile: { bundles: [plugin, 'other-plugin'] } }
    }, null, 2));
    ok(await I.removeBundledPlugin(profileDir, plugin) === true, '关闭开关后移除操作返回有变化');
    const pkgAfter = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    ok(!Object.prototype.hasOwnProperty.call(pkgAfter.dependencies, plugin) && pkgAfter.dependencies['other-plugin'] === '^1.0.0',
      '只删除该插件的依赖声明，保留其他插件声明');
    ok(!pkgAfter.dsh.profile.bundles.includes(plugin) && pkgAfter.dsh.profile.bundles.includes('other-plugin'),
      '只从 bundles 移除该插件，保留其他 bundle');
    ok(!fs.existsSync(vendorDir) && !fs.existsSync(installedDir), 'vendor 与 node_modules 副本均已移除');
    ok(await I.removeBundledPlugin(profileDir, plugin) === false, '重复清理幂等（不再提示重启）');

    console.log('[4] 空 meta 陈旧锁在等待超时内被接管');
    const lockTarget = 'http://127.0.0.1:3998';
    const lockFile = shared.pathsForTarget(lockTarget).statePath + '.write.lock';
    shared.ensureDir(path.dirname(lockFile));
    fs.writeFileSync(lockFile, '');
    const past = new Date(Date.now() - 1500);
    fs.utimesSync(lockFile, past, past);
    const lockStart = Date.now();
    let stateWritten = false;
    try {
      shared.writeState(lockTarget, { pid: process.pid });
      stateWritten = true;
    } catch (_) { /* 旧逻辑会等锁超时抛错 */ }
    const lockElapsed = Date.now() - lockStart;
    ok(stateWritten, '仅 open 未写 meta 的陈旧锁能在默认等待超时内被接管（不抛锁超时）');
    ok(lockElapsed < 1500, '接管耗时明显短于默认 2000ms 等待上限（' + lockElapsed + 'ms）');
    shared.removeState(lockTarget);

    console.log('[5] 冷启动后模型 RPC 使用已认证代理基址');
    vscodeStub.workspace.workspaceFolders = [];
    const port = await freePort();
    const targetHost = '127.0.0.1:' + port;
    const mockScript = path.join(root, 'mock-audit-dsh.js');
    fs.writeFileSync(mockScript, MOCK_DSH_SOURCE, 'utf8');
    const wrapper = path.join(root, process.platform === 'win32' ? 'mock-audit-dsh.cmd' : 'mock-audit-dsh.sh');
    if (process.platform === 'win32') {
      fs.writeFileSync(wrapper, `@echo off\r\nnode "${mockScript}" %*\r\n`);
    } else {
      fs.writeFileSync(wrapper, `#!/bin/sh\nexec node "${mockScript}" "$@"\n`, { mode: 0o755 });
    }
    const reqLog = path.join(root, 'requests.jsonl');
    process.env.MOCK_AUDIT_LOG = reqLog;
    Object.assign(settings, {
      'dshPanel.url': 'http://' + targetHost,
      'dshPanel.port': port,
      'dshPanel.host': '127.0.0.1',
      'dshPanel.dshCommand': wrapper,
      'dshPanel.shareAcrossWindows': false,
      'dshPanel.autoStart': true,
      'dshPanel.openSystemBrowser': false
    });
    const store = new Map();
    I.setContextForTest({
      globalState: {
        get: (k) => store.get(k),
        update: async (k, v) => { store.set(k, v); }
      },
      subscriptions: []
    });
    const parts = [];
    const progress = { report: (p) => { if (p && p.value) parts.push(p.value); } };
    const token = { isCancellationRequested: false };
    await Promise.race([
      I.handleDshModelRequest(
        { id: 'dsh' },
        [{ role: 'user', content: '<userRequest>只回复：测试</userRequest>' }],
        {},
        progress,
        token
      ),
      new Promise((r) => setTimeout(r, 6000))
    ]);
    let entries = [];
    try {
      entries = fs.readFileSync(reqLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    } catch (_) { /* noop */ }
    childPids = [...new Set(entries.map((e) => e.pid).filter(Boolean))];
    const creates = entries.filter((e) => e.path === '/api/session/create');
    ok(creates.length >= 1, '冷启动后确实发起了 session/create RPC');
    ok(creates.every((e) => e.authed === true), '所有 session/create 都带认证 Cookie（无直连裸地址 401）');
    ok(creates.every((e) => e.host && e.host !== targetHost), 'RPC Host 指向认证代理而非 dsh 裸端口');
    ok(!parts.join('').includes('session.create'), '界面未出现 session.create RPC 失败提示');

    console.log('[6] https 回环目标按 TLS 访问上游');
    const keyPath = path.join(root, 'test-key.pem');
    const certPath = path.join(root, 'test-cert.pem');
    let key = null;
    let cert = null;
    try {
      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=127.0.0.1'
      ], { stdio: 'ignore' });
      key = fs.readFileSync(keyPath);
      cert = fs.readFileSync(certPath);
    } catch (_) { /* 无 openssl 环境跳过 */ }
    if (!key || !cert) {
      console.log('  - 未找到可用 openssl，跳过 https 上游用例');
    } else {
    const httpsToken = 'HTTPS_TOK_abcdef0123456789';
    const httpsServer = https.createServer({ key, cert }, (req, res) => {
      const u = new URL(req.url || '/', 'https://x');
      if (u.pathname === '/' && u.searchParams.get('token') === httpsToken) {
        res.writeHead(303, {
          location: '/',
          'set-cookie': 'dsh_https=' + httpsToken + '; Path=/; HttpOnly'
        });
        res.end();
        return;
      }
      const cookie = String(req.headers.cookie || '');
      if (cookie.includes('dsh_https=' + httpsToken)) {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('https-ok');
        return;
      }
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end('auth required');
    });
    await new Promise((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
    const httpsPort = httpsServer.address().port;
    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    const httpsProxy = await I.createAuthProxy('https://127.0.0.1:' + httpsPort);
    try {
      httpsProxy.onToken(httpsToken, null);
      await httpsProxy.waitAuthed(3000);
      ok(httpsProxy.hasCookieForBase(), 'https 回环上游可通过 TLS 换取认证 Cookie');
      const viaHttpsProxy = await new Promise((resolve, reject) => {
        const req = http.get(httpsProxy.baseUrl() + '/', (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
      });
      ok(viaHttpsProxy.status === 200 && viaHttpsProxy.body === 'https-ok', 'https 回环经代理转发成功（不再用明文 http 打 TLS）');
    } finally {
      await httpsProxy.close();
      await new Promise((resolve) => httpsServer.close(resolve));
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
    }
    console.log('[7] 两个聊天并发写入会话映射不互相覆盖');
    const port2 = await freePort();
    const targetHost2 = '127.0.0.1:' + port2;
    Object.assign(settings, { 'dshPanel.url': 'http://' + targetHost2, 'dshPanel.port': port2 });
    process.env.MOCK_HOLD_TWO = '1';
    store.clear();
    const progressOf = () => { const parts = []; return { parts, report: (p) => { if (p && p.value) parts.push(p.value); } }; };
    const pA = progressOf();
    const pB = progressOf();
    await Promise.all([
      I.handleDshModelRequest({ id: 'dsh' }, [{ role: 'user', content: '<userRequest>并发聊天甲</userRequest>' }], {}, pA, { isCancellationRequested: false }),
      I.handleDshModelRequest({ id: 'dsh' }, [{ role: 'user', content: '<userRequest>并发聊天乙</userRequest>' }], {}, pB, { isCancellationRequested: false })
    ]);
    delete process.env.MOCK_HOLD_TWO;
    let entries2 = [];
    try {
      entries2 = fs.readFileSync(reqLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    } catch (_) { /* noop */ }
    childPids = [...new Set(entries.concat(entries2).map((e) => e.pid).filter(Boolean))];
    const mapSaved = store.get('dsh.modelSessions') || {};
    const savedEntries = Object.values(mapSaved);
    ok(Object.keys(mapSaved).length === 2 && savedEntries.length === 2, '并发写入后两个聊天的映射都保留（无后写覆盖先写）');
    ok(savedEntries.every((e) => e && !e.pending && e.dshSessionId), '两个条目最终都落盘且 pending 已复位');
  } finally {
    delete process.env.MOCK_AUDIT_LOG;
    for (const pid of childPids) {
      try { await I.killPidTree(pid); } catch (_) { /* noop */ }
    }
    Module._load = origLoad;
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) { /* noop */ }
  }
  console.log('\n全部通过：' + passed + ' 项断言 ✓');
  process.exit(0);
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});