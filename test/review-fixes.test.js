'use strict';
/**
 * 代码审查问题回归测试：
 *  - 工作区文件链接拒绝指向工作区外的符号链接/目录联接；
 *  - 共享状态可信校验同时要求 dsh 与守护进程存活、心跳元数据匹配。
 * 运行：node test/review-fixes.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

let passed = 0;
function ok(cond, name) {
  if (!cond) {
    console.error('  ✗ ' + name);
    throw new Error('断言失败: ' + name);
  }
  passed += 1;
  console.log('  ✓ ' + name);
}

function fileUri(p) {
  const fsPath = path.resolve(p);
  return {
    scheme: 'file',
    fsPath,
    path: fsPath.replace(/\\/g, '/'),
    toString: () => 'file://' + fsPath.replace(/\\/g, '/')
  };
}

const settings = {};
const vscodeStub = {
  FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
  Uri: {
    file: fileUri,
    joinPath: (base, ...segments) => fileUri(path.resolve(base.fsPath, ...segments)),
    parse: (u) => ({ toString: () => u })
  },
  workspace: {
    workspaceFolders: [],
    getConfiguration: () => ({
      get: (key, def) => Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : def,
      inspect: () => ({})
    }),
    fs: {
      stat: async (uri) => {
        const st = await fs.promises.stat(uri.fsPath);
        return { type: st.isDirectory() ? 2 : 1 };
      }
    },
    onDidChangeConfiguration: () => ({ dispose() {} }),
    onDidChangeWorkspaceFolders: () => ({ dispose() {} })
  },
  env: { remoteName: undefined, openExternal: () => {} },
  window: {
    activeTextEditor: null,
    showInformationMessage: () => {},
    showErrorMessage: () => {},
    showWarningMessage: () => {},
    setStatusBarMessage: () => ({ dispose() {} }),
    registerWebviewViewProvider: () => ({ dispose() {} }),
    createWebviewPanel: () => ({ dispose() {} })
  },
  commands: {
    registerCommand: () => ({ dispose() {} }),
    executeCommand: async () => {}
  },
  ViewColumn: { One: 1 }
};

const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-review-fixes-'));
process.env.DSH_HOME = path.join(root, 'dsh-home');
const ext = require(path.join(__dirname, '..', 'extension.js'));
const I = ext.__internals;
const shared = require(path.join(__dirname, '..', 'shared-service.js'));

async function main() {
  try {
    console.log('[1] 工作区文件链接边界校验');
    const wsDir = path.join(root, 'workspace');
    const outsideDir = path.join(root, 'outside');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const normalFile = path.join(wsDir, 'normal.txt');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(normalFile, 'inside');
    fs.writeFileSync(outsideFile, 'outside');
    vscodeStub.workspace.workspaceFolders = [{ uri: fileUri(wsDir) }];

    const normal = await I.resolveWorkspaceTarget('normal.txt');
    ok(!!normal && normal.kind === 'file', '工作区内普通文件正常解析');

    let linkCreated = false;
    let linkName = 'link-out';
    try {
      if (process.platform === 'win32') {
        fs.symlinkSync(outsideDir, path.join(wsDir, linkName), 'junction');
      } else {
        fs.symlinkSync(outsideDir, path.join(wsDir, linkName), 'dir');
      }
      linkCreated = true;
    } catch (_) {
      try {
        linkName = 'link-out.txt';
        fs.symlinkSync(outsideFile, path.join(wsDir, linkName), 'file');
        linkCreated = true;
      } catch (_) { /* 无权限则跳过 */ }
    }
    if (linkCreated) {
      const escaped = await I.resolveWorkspaceTarget(linkName);
      ok(escaped === null, '工作区内指向工作区外的符号链接/联接被拒绝');
    } else {
      console.log('  - 当前系统无创建符号链接权限，跳过越界链接用例');
    }

    console.log('[2] 共享状态 PID/心跳身份校验');
    const url = 'http://127.0.0.1:3999';
    shared.writeState(url, {
      pid: process.pid,
      supervisorPid: process.pid,
      startedAt: 777,
      token: 'tok'
    });
    shared.touchHeartbeat(url, undefined, {
      pid: process.pid,
      supervisorPid: process.pid,
      startedAt: 777
    });
    ok(I.isSharedStateTrusted(url) === true, '存活 PID + 存活守护进程 + 匹配心跳元数据时可信');

    shared.touchHeartbeat(url, undefined, {
      pid: process.pid + 1,
      supervisorPid: process.pid,
      startedAt: 777
    });
    ok(I.isSharedStateTrusted(url) === false, '心跳 dsh PID 与状态不一致时不可信');

    const deadPid = 2147483646;
    shared.writeState(url, {
      pid: process.pid,
      supervisorPid: deadPid,
      startedAt: 778,
      token: 'tok'
    });
    shared.touchHeartbeat(url, undefined, {
      pid: process.pid,
      supervisorPid: deadPid,
      startedAt: 778
    });
    ok(I.isSharedStateTrusted(url) === false, '守护进程已死时即使心跳新鲜也不可信');

    shared.removeState(url);
  console.log('[3] 未启动引导页与启动按钮');
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    ok(pkg.contributes.configuration.properties['dshPanel.autoStart'].default === false,
      'dshPanel.autoStart 默认值改为 false');
    const startHtml = I.buildStartHtml('测试原因', false);
    ok(startHtml.includes('id="dsh-start-btn"') && startHtml.includes('启动 DeepSeek Harness'),
      '未启动页包含启动按钮');
    ok(startHtml.includes("postMessage({ type: 'dsh-start' })") && startHtml.includes("script-src 'nonce-"),
      '启动按钮通过带 nonce 的脚本向宿主发送 dsh-start');
    ok(!startHtml.includes('无法连接 DeepSeek Harness'), '未启动页不显示连接错误文案');
    const stoppedHtml = I.buildStartHtml('已手动停止', true);
    ok(stoppedHtml.includes('DeepSeek Harness 已停止') && stoppedHtml.includes('dsh-start-btn'),
      '已停止页同样提供启动按钮');

    console.log('[4] 兜底端口解析：URL 端口与 dshPanel.port 不一致时不使用配置端口');
    settings['dshPanel.url'] = 'http://127.0.0.1:3999';
    settings['dshPanel.port'] = 3080;
    ok(I.getTargetPort() === 3999, '从目标 URL 解析出实际端口');
    ok(I.getFallbackFreePort() === null, 'URL 与配置端口不一致时拒绝按配置端口兜底杀进程');
    settings['dshPanel.port'] = 3999;
    ok(I.getFallbackFreePort() === 3999, 'URL 与配置端口一致时返回目标端口');
    settings['dshPanel.url'] = 'https://localhost';
    settings['dshPanel.port'] = 443;
    ok(I.getTargetPort() === 443 && I.getFallbackFreePort() === 443, '缺省 https 端口按 443 解析');

    console.log('[5] 非共享模式 force 与非 force 并发启动只拉起一个 dsh');
    const net = require('net');
    const freePort = () => new Promise((resolve, reject) => {
      const s = net.createServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    });
    const port = await freePort();
    const target = `http://127.0.0.1:${port}`;
    const spawnLog = path.join(root, 'spawns.jsonl');
    const cli = path.join(__dirname, 'fixtures', 'mock-dsh-cli.js');
    const wrapper = path.join(root, process.platform === 'win32' ? 'mock-dsh.cmd' : 'mock-dsh.sh');
    if (process.platform === 'win32') {
      fs.writeFileSync(wrapper, `@echo off\r\nnode "${cli}" %*\r\n`);
    } else {
      fs.writeFileSync(wrapper, `#!/bin/sh\nexec node "${cli}" "$@"\n`, { mode: 0o755 });
    }
    process.env.MOCK_SPAWN_LOG = spawnLog;
    Object.assign(settings, {
      'dshPanel.url': target,
      'dshPanel.port': port,
      'dshPanel.host': '127.0.0.1',
      'dshPanel.dshCommand': wrapper,
      'dshPanel.shareAcrossWindows': false,
      'dshPanel.autoStart': true,
      'dshPanel.openSystemBrowser': false
    });
    let spawns = [];
    try {
      const p1 = I.ensureRunningOnce({ allowAutoStart: true });
      await new Promise((r) => setTimeout(r, 120));
      const p2 = I.ensureRunningOnce({ force: true });
      const [r1, r2] = await Promise.all([p1, p2]);
      await new Promise((r) => setTimeout(r, 300));
      try {
        spawns = fs.readFileSync(spawnLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
      } catch { /* noop */ }
      ok(r1 === true && r2 === true, '在途非 force 与后续 force 启动均返回成功');
      ok(spawns.length === 1, '并发启动只拉起一个 dsh 进程');
    } finally {
      for (const s of spawns) await I.killPidTree(s.pid);
      delete process.env.MOCK_SPAWN_LOG;
      await new Promise((r) => setTimeout(r, 300));
    }
  } finally {
    Module._load = origLoad;
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* noop */ }
  }

  console.log('\n全部通过：' + passed + ' 项断言 ✓');
  process.exit(0);
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});