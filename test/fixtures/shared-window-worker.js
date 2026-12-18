#!/usr/bin/env node
'use strict';
/**
 * 模拟一个真实加载扩展的 VS Code 窗口（独立 Node 进程）：
 * 用临时 DSH_HOME 和 mock dsh CLI 走 activate -> ensureSharedRunning -> ensureAuthProxy，
 * 用于验证多窗口只启动一个 dsh、退出窗口不中断服务、重启切换令牌与显式停止。
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');

const mode = process.argv[2];
const resultFile = process.argv[3];
const targetUrl = process.env.TEST_DSH_URL;
const port = Number(process.env.TEST_DSH_PORT);
const dshCommand = process.env.TEST_DSH_COMMAND;

function writeResult(obj) {
  fs.writeFileSync(resultFile, JSON.stringify(obj));
}

const config = {
  'dshPanel.url': targetUrl,
  'dshPanel.port': port,
  'dshPanel.host': '127.0.0.1',
  'dshPanel.dshCommand': dshCommand,
  'dshPanel.externalLogPath': process.env.TEST_EXTERNAL_LOG || '',
  'dshPanel.shareAcrossWindows': true,
  'dshPanel.autoStart': true,
  'dshPanel.autoRegisterWorkspace': false,
  'dshPanel.killOnDispose': false,
  'dshPanel.installClipboardPlugin': false,
  'dshPanel.installOpenExternalPlugin': false,
  'dshPanel.installPopoverFixPlugin': false,
  'dshPanel.workspaceFileLinkAction': 'off',
  'editor.fontSize': 14
};
if (process.env.TEST_OMIT_KILL_ON_DISPOSE === '1') {
  delete config['dshPanel.killOnDispose'];
}
// 模拟 VS Code schema 默认值：未显式设置时 get 返回 schema 默认，inspect 不报告显式值。
const schemaDefaults = {
  'dshPanel.killOnDispose': false
};

const globalStore = new Map();
const registeredCommands = new Map();
let capturedViewProvider = null;
const vscodeStub = {
  workspace: {
    workspaceFolders: [{ uri: { scheme: 'file', fsPath: path.join(process.cwd(), 'workspace') } }],
    getConfiguration: () => ({
      get: (key, def) => {
        if (Object.prototype.hasOwnProperty.call(config, key)) return config[key];
        if (Object.prototype.hasOwnProperty.call(schemaDefaults, key)) return schemaDefaults[key];
        return def;
      },
      inspect: (key) => {
        const out = {};
        if (Object.prototype.hasOwnProperty.call(config, key)) out.globalValue = config[key];
        return out;
      }
    }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
    onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
    onDidSaveTextDocument: () => ({ dispose() {} })
  },
  window: {
    activeTextEditor: undefined,
    registerWebviewViewProvider: (_id, provider) => {
      capturedViewProvider = provider;
      return { dispose() {} };
    },
    onDidChangeTextEditorSelection: () => ({ dispose() {} }),
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    showErrorMessage: async () => undefined,
    showWarningMessage: async () => undefined,
    showInformationMessage: async () => undefined,
    createOutputChannel: () => ({ appendLine() {}, append() {}, show() {}, dispose() {} })
  },
  env: {
    remoteName: undefined,
    openExternal: async () => true,
    asExternalUri: async (uri) => uri
  },
  commands: {
    registerCommand: (id, handler) => {
      registeredCommands.set(id, handler);
      return { dispose() {} };
    }
  },
  Uri: {
    parse: (u) => ({ toString: () => u, scheme: 'http', fsPath: '' })
  }
};

const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};

const ext = require(path.join(__dirname, '..', '..', 'extension.js'));
const context = {
  globalState: {
    get: (k) => globalStore.get(k),
    update: async (k, v) => { globalStore.set(k, v); }
  },
  subscriptions: []
};

async function ensureAndAuth() {
  const ok = await ext.__internals.ensureSharedRunning(targetUrl);
  if (!ok) return { ok: false, stage: 'ensureSharedRunning' };
  const proxy = await ext.__internals.ensureAuthProxy();
  if (!proxy) return { ok: false, stage: 'ensureAuthProxy' };
  await proxy.waitAuthed(5000);
  let self = 0;
  for (let i = 0; i < 15; i++) {
    self = await proxy.probeSelf(2000);
    if (self === 200) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  return {
    ok: self === 200,
    selfStatus: self,
    hasCookie: proxy.hasCookieForBase(),
    tokenLength: (proxy.token() || '').length
  };
}

async function main() {
  ext.activate(context);
  const shared = ext.__internals.sharedService;
  if (mode === 'kill-config') {
    const resolve = ext.__internals.resolveKillOnDispose;
    writeResult({
      ok: true,
      shared: resolve(true),
      nonShared: resolve(false),
      explicit: Object.prototype.hasOwnProperty.call(config, 'dshPanel.killOnDispose')
    });
    ext.deactivate();
    return;
  }
  if (mode === 'ensure') {
    const result = await ensureAndAuth();
    const state = shared.readState(targetUrl);
    result.pid = state && state.pid;
    result.token = state && state.token;
    writeResult(result);
    ext.deactivate();
    return;
  }
  if (mode === 'watch') {
    // 模拟常驻窗口：先接入共享服务，然后保持运行等待其他窗口重启后自动切换令牌。
    const initial = await ensureAndAuth();
    if (!initial.ok) {
      writeResult({ ok: false, phase: 'initial', initial });
      ext.deactivate();
      return;
    }
    ext.__internals.ensureSharedWindowRuntime();
    const proxy = await ext.__internals.ensureAuthProxy();
    const oldToken = proxy.token();
    const oldPid = (shared.readState(targetUrl) || {}).pid;
    // 模拟该窗口已用旧令牌完成面板渲染。
    ext.__internals.noteSharedPanelRendered(targetUrl);
    writeResult({ ok: true, phase: 'ready', oldToken, oldPid, selfStatus: initial.selfStatus });
    const deadline = Date.now() + Number(process.env.TEST_WATCH_TIMEOUT_MS || 15000);
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      const stateNow = shared.readState(targetUrl);
      const tokenNow = proxy.token();
      if (stateNow && stateNow.token && tokenNow === stateNow.token && tokenNow !== oldToken) {
        // 等共享重载逻辑把「已渲染令牌」同步到新令牌（无真实 webview 时由 internals 标记验证）。
        let displayed = '';
        for (let i = 0; i < 20; i++) {
          displayed = ext.__internals.getSharedDisplayedToken(targetUrl);
          if (displayed === tokenNow) break;
          await new Promise((r) => setTimeout(r, 150));
        }
        let self = 0;
        for (let i = 0; i < 20; i++) {
          self = await proxy.probeSelf(2000);
          if (self === 200) break;
          await new Promise((r) => setTimeout(r, 150));
        }
        writeResult({
          ok: self === 200 && displayed === tokenNow,
          phase: 'changed',
          oldToken,
          newToken: tokenNow,
          displayedToken: displayed,
          selfStatus: self,
          elapsedMs: Date.now() - (deadline - Number(process.env.TEST_WATCH_TIMEOUT_MS || 15000))
        });
        ext.deactivate();
        return;
      }
    }
    writeResult({ ok: false, phase: 'timeout', oldToken, tokenNow: proxy.token(), state: shared.readState(targetUrl) });
    ext.deactivate();
    return;
  }
  if (mode === 'restart') {
    // 先以第二窗口身份接入，再执行共享重启。
    const before = await ensureAndAuth();
    if (!before.ok) { writeResult({ ok: false, stage: 'before', before }); ext.deactivate(); return; }
    const stBefore = shared.readState(targetUrl);
    const restartOk = await ext.__internals.restartSharedDsh(targetUrl);
    const proxy = await ext.__internals.ensureAuthProxy();
    if (proxy) await proxy.waitAuthed(5000);
    let self = 0;
    for (let i = 0; i < 20 && proxy; i++) {
      self = await proxy.probeSelf(2000);
      if (self === 200) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const stAfter = shared.readState(targetUrl);
    writeResult({
      ok: restartOk && self === 200,
      restartOk,
      selfStatus: self,
      oldPid: stBefore && stBefore.pid,
      newPid: stAfter && stAfter.pid,
      oldToken: stBefore && stBefore.token,
      newToken: stAfter && stAfter.token
    });
    ext.deactivate();
    return;
  }
  if (mode === 'stop') {
    const stopped = await ext.__internals.stopSharedDsh(targetUrl);
    const stateAfter = shared.readState(targetUrl);
    writeResult({ ok: stopped && !stateAfter, stopped, stateAfter, stoppedMarker: shared.isStopped(targetUrl) });
    ext.deactivate();
    return;
  }
  if (mode === 'new-window-gate') {
    // 模拟新窗口首次打开侧边栏/标签页：即使共享 dsh 已在运行，也先显示启动按钮页，不自动接入。
    const sidebar = await ext.__internals.preparePanelHtml(false);
    const tab = await ext.__internals.preparePanelHtml(true);
    const running = sidebar && sidebar.ok === false && sidebar.kind === 'idle' && /已在运行/.test(sidebar.reason || '')
      && tab && tab.ok === false && tab.kind === 'idle' && /已在运行/.test(tab.reason || '');
    writeResult({
      ok: !!running,
      sidebar: { ok: sidebar && sidebar.ok, kind: sidebar && sidebar.kind, reason: sidebar && sidebar.reason },
      tab: { ok: tab && tab.ok, kind: tab && tab.kind, reason: tab && tab.reason },
      activeClientsCount: shared.listActiveClients(targetUrl).length,
      state: shared.readState(targetUrl)
    });
    ext.deactivate();
    return;
  }
  if (mode === 'watch-stop-ui') {
    // 模拟已显示 DSH 面板的窗口 B：另一窗口停止共享服务后，应自动切换到「已停止」启动页。
    const initial = await ensureAndAuth();
    if (!initial.ok) {
      writeResult({ ok: false, phase: 'initial', initial });
      ext.deactivate();
      return;
    }
    ext.__internals.noteSharedPanelRendered(targetUrl);
    ext.__internals.ensureSharedWindowRuntime();
    const fakeView = {
      description: 'dsh-connected',
      webview: {
        html: '<iframe id="dsh-frame"></iframe>',
        postMessage: async () => true
      }
    };
    ext.__internals.setActiveViewForTest(fakeView);
    writeResult({ ok: true, phase: 'ready' });
    const deadline = Date.now() + Number(process.env.TEST_WATCH_TIMEOUT_MS || 15000);
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 120));
      const html = String(fakeView.webview.html || '');
      if (html.includes('id="dsh-start-btn"') && fakeView.description === '已停止') {
        writeResult({
          ok: true,
          phase: 'stopped',
          description: fakeView.description,
          hasStartBtn: html.includes('id="dsh-start-btn"'),
          hasOldIframe: html.includes('dsh-frame'),
          reasonShown: html.includes('其他窗口已停止共享 dsh web'),
          marker: shared.isStopped(targetUrl),
          state: shared.readState(targetUrl)
        });
        ext.deactivate();
        return;
      }
    }
    writeResult({
      ok: false,
      phase: 'timeout',
      description: fakeView.description,
      htmlHead: String(fakeView.webview.html || '').slice(0, 300)
    });
    ext.deactivate();
    return;
  }
  if (mode === 'idle-force-start') {
    // 模拟打开面板时 ensureRunningOnce()：即使 dshPanel.autoStart=true 也不应自动启动。
    const auto = await ext.__internals.ensureRunningOnce();
    const stateAfterAuto = shared.readState(targetUrl);
    // 再模拟点击启动按钮：force 启动应成功，并清除已有的手动停止标记。
    shared.markStopped(targetUrl);
    const started = await ext.__internals.ensureRunningOnce({ force: true });
    const state = shared.readState(targetUrl);
    writeResult({
      ok: auto === false && !stateAfterAuto && started === true && !!state && !shared.isStopped(targetUrl),
      auto,
      stateAfterAuto,
      started,
      state,
      stoppedMarker: shared.isStopped(targetUrl)
    });
    ext.deactivate();
    return;
  }
  if (mode === 'stop-render-race') {
    // 模拟窗口 B 的 render 正在等待 preparePanelHtml 时，另一窗口停止共享服务。
    await ext.__internals.ensureSharedRunning(targetUrl);
    ext.__internals.ensureSharedWindowRuntime();
    const http = require('http');
    const origGet = http.get;
    let delayedFirst = false;
    http.get = function (...args) {
      if (delayedFirst) return origGet.apply(http, args);
      delayedFirst = true;
      const cb = args[1];
      const wrapped = typeof cb === 'function' ? (res) => setTimeout(() => cb(res), 500) : cb;
      return origGet.call(http, args[0], wrapped);
    };
    const view = {
      description: '',
      visible: true,
      webview: {
        html: '<iframe id="dsh-frame"></iframe>',
        postMessage: async () => true
      }
    };
    ext.__internals.setActiveViewForTest(view);
    ext.__internals.setWindowStartApprovedForTest(true);
    let handled = false;
    let renderError = null;
    try {
      const renderP = ext.__internals.renderForTest(view);
      await new Promise((r) => setTimeout(r, 100));
      shared.markStopped(targetUrl);
      handled = ext.__internals.handleRemoteSharedStop(targetUrl);
      await renderP;
    } catch (e) {
      renderError = e && e.stack ? e.stack : String(e);
    } finally {
      http.get = origGet;
    }
    const html = String(view.webview.html || '');
    const marker = shared.isStopped(targetUrl);
    const hasStopReason = html.includes('其他窗口已停止共享 dsh web');
    const hasStartBtn = html.includes('id="dsh-start-btn"');
    shared.clearStopped(targetUrl);
    writeResult({
      ok: !renderError && handled === true && view.description === '已停止'
        && hasStopReason && hasStartBtn && !html.includes('已在运行'),
      handled,
      description: view.description,
      hasStopReason,
      hasStartBtn,
      htmlHead: html.slice(0, 300),
      renderError,
      marker
    });
    ext.deactivate();
    return;
  }
  if (mode === 'start-during-stop-lock') {
    // 模拟显式启动等待共享锁期间，另一操作写入停止标记再释放锁：启动后不应残留停止标记。
    shared.clearStopped(targetUrl);
    shared.removeState(targetUrl);
    const lock = await shared.acquireLock(shared.pathsForTarget(targetUrl).lockPath, {
      timeoutMs: 5000,
      staleMs: 60000,
      pollMs: 50
    });
    if (!lock) {
      writeResult({ ok: false, stage: 'lock' });
      ext.deactivate();
      return;
    }
    const startedP = ext.__internals.ensureRunningOnce({ force: true });
    setTimeout(() => {
      try { shared.markStopped(targetUrl); } catch { /* noop */ }
      lock.release();
    }, 300);
    const started = await startedP;
    const st = shared.readState(targetUrl);
    const marker = shared.isStopped(targetUrl);
    writeResult({
      ok: started === true && !!st && marker === false,
      started,
      hasState: !!st,
      pid: st && st.pid,
      stoppedMarker: marker
    });
    ext.deactivate();
    return;
  }
  if (mode === 'view-close-lease') {
    // 模拟打开面板并连接后关闭最后一个视图：租约应移除，重新打开回到启动引导页。
    const started = await ext.__internals.ensureRunningOnce({ force: true });
    const leaseBefore = shared.listActiveClients(targetUrl).length;
    let disposeCb = null;
    const view = {
      title: '',
      description: '',
      visible: true,
      webview: {
        html: '',
        options: {},
        onDidReceiveMessage: () => ({ dispose() {} }),
        postMessage: async () => true
      },
      onDidDispose: (cb) => { disposeCb = cb; },
      onDidChangeVisibility: () => ({ dispose() {} })
    };
    if (!capturedViewProvider) {
      writeResult({ ok: false, stage: 'provider' });
      ext.deactivate();
      return;
    }
    capturedViewProvider.resolveWebviewView(view);
    for (let i = 0; i < 60 && String(view.webview.html || '').includes('正在启动 DeepSeek Harness'); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const htmlOpen = String(view.webview.html || '');
    const leaseOpen = shared.listActiveClients(targetUrl).length;
    if (disposeCb) disposeCb();
    await new Promise((r) => setTimeout(r, 300));
    const leaseAfter = shared.listActiveClients(targetUrl).length;
    const gate = await ext.__internals.preparePanelHtml(false);
    writeResult({
      ok: started === true && leaseBefore === 1 && leaseOpen === 1 && leaseAfter === 0
        && gate && gate.ok === false && gate.kind === 'idle',
      started,
      leaseBefore,
      leaseOpen,
      leaseAfter,
      gateOk: gate && gate.ok,
      gateKind: gate && gate.kind,
      hasIframe: htmlOpen.includes('dsh-frame')
    });
    ext.deactivate();
    return;
  }
  if (mode === 'start-close-race') {
    // 点击启动后、就绪前关闭视图：启动完成后不能残留 windowStartApproved 或窗口租约。
    shared.clearStopped(targetUrl);
    shared.removeState(targetUrl);
    const net = require('net');
    const canConnect = () => new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => resolve(false));
      s.setTimeout(300, () => { s.destroy(); resolve(false); });
    });
    const view = {
      title: '',
      description: '',
      visible: true,
      webview: {
        html: '',
        options: {},
        onDidReceiveMessage: () => ({ dispose() {} }),
        postMessage: async () => true
      },
      onDidDispose: () => ({ dispose() {} }),
      onDidChangeVisibility: () => ({ dispose() {} })
    };
    ext.__internals.setActiveViewForTest(view);
    ext.__internals.setWindowStartApprovedForTest(false);
    const startP = ext.__internals.startFromPanel();
    let portUp = false;
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 50));
      portUp = await canConnect();
      if (portUp) break;
    }
    // 模拟用户关闭最后一个面板（此时服务仍在等待启动广播，ensureRunningOnce 尚未返回）。
    ext.__internals.setActiveViewForTest(null);
    await startP;
    const lease = shared.listActiveClients(targetUrl).length;
    const st = shared.readState(targetUrl);
    const gate = await ext.__internals.preparePanelHtml(false);
    writeResult({
      ok: portUp && !!st && lease === 0 && gate && gate.ok === false && gate.kind === 'idle',
      portUp,
      hasState: !!st,
      lease,
      gateOk: gate && gate.ok,
      gateKind: gate && gate.kind
    });
    ext.deactivate();
    return;
  }
  if (mode === 'restart-close-race') {
    // 重启过程中关闭最后一个视图：重启完成后不能残留窗口租约。
    shared.clearStopped(targetUrl);
    const initialOk = await ext.__internals.ensureSharedRunning(targetUrl);
    const oldState = shared.readState(targetUrl);
    const oldPid = oldState && oldState.pid;
    const view = {
      title: '',
      description: '',
      visible: true,
      webview: {
        html: '',
        options: {},
        onDidReceiveMessage: () => ({ dispose() {} }),
        postMessage: async () => true
      },
      onDidDispose: () => ({ dispose() {} }),
      onDidChangeVisibility: () => ({ dispose() {} })
    };
    ext.__internals.setActiveViewForTest(view);
    ext.__internals.setWindowStartApprovedForTest(false);
    const restartHandler = registeredCommands.get('dshPanel.restart');
    if (!initialOk || !oldPid || !restartHandler) {
      writeResult({ ok: false, stage: 'setup', initialOk, oldPid, hasHandler: !!restartHandler });
      ext.deactivate();
      return;
    }
    const restartP = Promise.resolve(restartHandler());
    let newPid = null;
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const st = shared.readState(targetUrl);
      if (st && st.pid && st.pid !== oldPid) { newPid = st.pid; break; }
    }
    // 新进程已拉起但仍在等待启动广播时关闭最后一个视图。
    ext.__internals.setActiveViewForTest(null);
    await restartP;
    const lease = shared.listActiveClients(targetUrl).length;
    const stAfter = shared.readState(targetUrl);
    const gate = await ext.__internals.preparePanelHtml(false);
    writeResult({
      ok: !!newPid && !!stAfter && stAfter.pid === newPid && lease === 0
        && gate && gate.ok === false && gate.kind === 'idle',
      newPid,
      statePid: stAfter && stAfter.pid,
      lease,
      gateOk: gate && gate.ok,
      gateKind: gate && gate.kind
    });
    ext.deactivate();
    return;
  }
  if (mode === 'restart-render-race') {
    // 重启期间发起的新渲染（例如配置变化刷新）应拥有最终页面，不被较早的重启结果覆盖。
    shared.clearStopped(targetUrl);
    const initialOk = await ext.__internals.ensureSharedRunning(targetUrl);
    const oldState = shared.readState(targetUrl);
    const oldPid = oldState && oldState.pid;
    const view = {
      title: '',
      description: '',
      visible: true,
      webview: {
        html: '',
        options: {},
        onDidReceiveMessage: () => ({ dispose() {} }),
        postMessage: async () => true
      },
      onDidDispose: () => ({ dispose() {} }),
      onDidChangeVisibility: () => ({ dispose() {} })
    };
    ext.__internals.setActiveViewForTest(view);
    ext.__internals.setWindowStartApprovedForTest(false);
    const restartHandler = registeredCommands.get('dshPanel.restart');
    if (!initialOk || !oldPid || !restartHandler) {
      writeResult({ ok: false, stage: 'setup', initialOk, oldPid, hasHandler: !!restartHandler });
      ext.deactivate();
      return;
    }
    const restartP = Promise.resolve(restartHandler());
    let newPid = null;
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const st = shared.readState(targetUrl);
      if (st && st.pid && st.pid !== oldPid) { newPid = st.pid; break; }
    }
    // 新进程刚写占位状态、仍在等待启动广播时，发起一次更新的渲染。
    await ext.__internals.renderForTest(view);
    const htmlDuring = String(view.webview.html || '');
    await restartP;
    const htmlAfter = String(view.webview.html || '');
    const stAfter = shared.readState(targetUrl);
    const lease = shared.listActiveClients(targetUrl).length;
    writeResult({
      ok: !!newPid && !!stAfter && stAfter.pid === newPid && lease === 0
        && htmlDuring.includes('id="dsh-start-btn"')
        && htmlAfter.includes('id="dsh-start-btn"') && !htmlAfter.includes('dsh-frame'),
      newPid,
      statePid: stAfter && stAfter.pid,
      lease,
      duringHasStartBtn: htmlDuring.includes('id="dsh-start-btn"'),
      afterHasStartBtn: htmlAfter.includes('id="dsh-start-btn"'),
      afterHasIframe: htmlAfter.includes('dsh-frame')
    });
    ext.deactivate();
    return;
  }
  if (mode === 'restart-from-stopped') {
    // 已停止页点击重启：重启过程中令牌同步不得把面板覆盖为「未启动/已停止」页。
    shared.clearStopped(targetUrl);
    const initialOk = await ext.__internals.ensureSharedRunning(targetUrl);
    const proxy = await ext.__internals.ensureAuthProxy();
    if (proxy) await proxy.waitAuthed(5000);
    const oldState = shared.readState(targetUrl);
    const oldPid = oldState && oldState.pid;
    const view = {
      title: '',
      description: '',
      visible: true,
      webview: {
        html: '',
        options: {},
        onDidReceiveMessage: () => ({ dispose() {} }),
        postMessage: async () => true
      },
      onDidDispose: () => ({ dispose() {} }),
      onDidChangeVisibility: () => ({ dispose() {} })
    };
    ext.__internals.setActiveViewForTest(view);
    ext.__internals.setWindowStartApprovedForTest(true);
    ext.__internals.noteSharedPanelRendered(targetUrl);
    ext.__internals.ensureSharedWindowRuntime();
    shared.markStopped(targetUrl);
    ext.__internals.showStoppedInWindow(targetUrl, '已停止共享 dsh web。点击下方按钮可重新启动。');
    const restartHandler = registeredCommands.get('dshPanel.restart');
    if (!initialOk || !oldPid || !proxy || !restartHandler) {
      writeResult({ ok: false, stage: 'setup', initialOk, oldPid, hasProxy: !!proxy, hasHandler: !!restartHandler });
      ext.deactivate();
      return;
    }
    await Promise.resolve(restartHandler());
    // 等共享状态轮询/监听跑完，确认不会再把已加载的 iframe 覆盖成引导页。
    await new Promise((r) => setTimeout(r, 1900));
    const html = String(view.webview.html || '');
    const stAfter = shared.readState(targetUrl);
    writeResult({
      ok: !!stAfter && stAfter.pid !== oldPid && html.includes('id="dsh-frame"')
        && !html.includes('id="dsh-start-btn"') && !shared.isStopped(targetUrl),
      newPid: stAfter && stAfter.pid,
      description: view.description,
      hasIframe: html.includes('id="dsh-frame"'),
      hasStartBtn: html.includes('id="dsh-start-btn"'),
      stoppedMarker: shared.isStopped(targetUrl)
    });
    ext.deactivate();
    return;
  }
  if (mode === 'start-from-stopped') {
    // 已停止页点击启动：启动过程中令牌同步不得把面板覆盖为「未启动」引导页。
    shared.clearStopped(targetUrl);
    const initialOk = await ext.__internals.ensureSharedRunning(targetUrl);
    const proxy = await ext.__internals.ensureAuthProxy();
    if (proxy) await proxy.waitAuthed(5000);
    const oldState = shared.readState(targetUrl);
    const oldPid = oldState && oldState.pid;
    const view = {
      title: '',
      description: '',
      visible: true,
      webview: {
        html: '',
        options: {},
        onDidReceiveMessage: () => ({ dispose() {} }),
        postMessage: async () => true
      },
      onDidDispose: () => ({ dispose() {} }),
      onDidChangeVisibility: () => ({ dispose() {} })
    };
    ext.__internals.setActiveViewForTest(view);
    ext.__internals.setWindowStartApprovedForTest(true);
    ext.__internals.noteSharedPanelRendered(targetUrl);
    await ext.__internals.stopSharedDsh(targetUrl);
    ext.__internals.showStoppedInWindow(targetUrl, '已停止共享 dsh web。点击下方按钮可重新启动。');
    if (!initialOk || !oldPid || !proxy) {
      writeResult({ ok: false, stage: 'setup', initialOk, oldPid, hasProxy: !!proxy });
      ext.deactivate();
      return;
    }
    await ext.__internals.startFromPanel();
    await new Promise((r) => setTimeout(r, 1900));
    const html = String(view.webview.html || '');
    const stAfter = shared.readState(targetUrl);
    writeResult({
      ok: !!stAfter && stAfter.pid !== oldPid && html.includes('id="dsh-frame"')
        && !html.includes('id="dsh-start-btn"') && !shared.isStopped(targetUrl),
      newPid: stAfter && stAfter.pid,
      description: view.description,
      hasIframe: html.includes('id="dsh-frame"'),
      hasStartBtn: html.includes('id="dsh-start-btn"'),
      stoppedMarker: shared.isStopped(targetUrl)
    });
    ext.deactivate();
    return;
  }
  if (mode === 'verify-stopped') {
    // 模拟手动停止后仍有后台同步/定时轮询/自动启动检查：不得从旧日志恢复状态或重新拉起服务。
    ext.__internals.ensureSharedWindowRuntime();
    const syncChanged = ext.__internals.syncSharedTokenFromDisk();
    const running = await ext.__internals.ensureRunningOnce();
    await new Promise((r) => setTimeout(r, 2200));
    const stateAfter = shared.readState(targetUrl);
    writeResult({
      ok: !syncChanged && running === false && !stateAfter && shared.isStopped(targetUrl),
      syncChanged,
      running,
      stateAfter,
      stoppedMarker: shared.isStopped(targetUrl)
    });
    ext.deactivate();
    return;
  }
  throw new Error('unknown mode: ' + mode);
}

main().catch((e) => {
  try { writeResult({ ok: false, error: e && e.stack ? e.stack : String(e) }); } catch { /* noop */ }
  process.exit(1);
});