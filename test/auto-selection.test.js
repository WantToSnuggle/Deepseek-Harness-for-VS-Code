'use strict';
/**
 * 选中代码自动插入引用（issue #41）回归测试。
 * 运行：node test/auto-selection.test.js
 *
 * 覆盖：
 *  - buildSelectionMessage：路径/行号（1 基）/文本/语言/auto 标记；
 *  - selectionAutoKey：非当前编辑器、受限模式、非 file scheme、工作区外、空选区均不触发，
 *    合法选区返回包含文档版本与起止行列的稳定键，选区变化键随之变化；
 *  - package.json 配置项 dshPanel.autoInsertSelection 默认 true；
 *  - 面板 HTML 中继转发 insert-selection 时回传 auto 标记。
 */
const path = require('path');
const fs = require('fs');
const Module = require('module');

let trusted = true;
let workspaceFolder = { uri: { fsPath: 'E:/proj' } };

function makeUri(fsPath, scheme) {
  return {
    scheme: scheme || 'file',
    fsPath: fsPath,
    toString: () => (scheme || 'file') + '://' + fsPath.replace(/\\/g, '/')
  };
}

const vscodeStub = {
  workspace: {
    isTrusted: true,
    getWorkspaceFolder: () => workspaceFolder,
    getConfiguration: () => ({ get: (k, d) => d }),
    workspaceFolders: []
  },
  env: {},
  window: {},
  commands: { registerCommand: () => ({ dispose() {} }) },
  Uri: { parse: (u) => ({ toString: () => u }) }
};
Object.defineProperty(vscodeStub.workspace, 'isTrusted', { get: () => trusted });

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};
const I = require(path.join(__dirname, '..', 'extension.js')).__internals;

let passed = 0;
function ok(cond, name) {
  if (!cond) { console.error('  ✗ ' + name); throw new Error('断言失败: ' + name); }
  passed += 1;
  console.log('  ✓ ' + name);
}

function makeEditor(opts) {
  const o = opts || {};
  const start = o.start || { line: 5, character: 4 };
  const end = o.end || { line: 5, character: 11 };
  const selection = { start, end, isEmpty: o.isEmpty === true };
  const document = {
    uri: makeUri(o.fsPath || 'E:/proj/a.py', o.scheme || 'file'),
    version: o.version || 3,
    languageId: o.languageId || 'python',
    getText: (sel) => o.text !== undefined ? o.text : 'hello'
  };
  return { document, selection };
}

console.log('[1] buildSelectionMessage');
{
  const editor = makeEditor({ start: { line: 5, character: 4 }, end: { line: 6, character: 0 }, text: 'print("hello")' });
  const manual = I.buildSelectionMessage(editor, false);
  ok(manual.type === 'insert-selection', '消息类型为 insert-selection');
  ok(manual.filePath === editor.document.uri.fsPath, '包含文件路径');
  ok(manual.startLine === 6 && manual.endLine === 7, '行号转换为 1 基且不改原有语义');
  ok(manual.content === 'print("hello")', '包含选中文本');
  ok(manual.language === 'python', '包含语言 ID');
  ok(manual.auto === false, '手动发送 auto=false');
  ok(I.buildSelectionMessage(editor, true).auto === true, '自动发送 auto=true');
}

console.log('[2] selectionAutoKey 触发条件');
{
  const editor = makeEditor({});
  ok(I.selectionAutoKey(editor, editor) !== undefined, '当前编辑器 + 工作区文件 + 非空选区 → 有效键');
  ok(I.selectionAutoKey(editor, null) === undefined, '非当前编辑器 → 忽略');
  const emptyEditor = makeEditor({ isEmpty: true });
  ok(I.selectionAutoKey(emptyEditor, emptyEditor) === undefined, '空选区 → 忽略');
  const untitled = makeEditor({ scheme: 'untitled' });
  ok(I.selectionAutoKey(untitled, untitled) === undefined, '非 file scheme → 忽略');
  workspaceFolder = undefined;
  ok(I.selectionAutoKey(editor, editor) === undefined, '工作区外文件 → 忽略');
  workspaceFolder = { uri: { fsPath: 'E:/proj' } };
  trusted = false;
  ok(I.selectionAutoKey(editor, editor) === undefined, '受限模式 → 忽略');
  trusted = true;
  const keyA = I.selectionAutoKey(editor, editor);
  const editorB = makeEditor({ version: 4 });
  ok(I.selectionAutoKey(editorB, editorB) !== keyA, '文档版本变化 → 键变化');
  const editorC = makeEditor({ start: { line: 7, character: 0 }, end: { line: 7, character: 3 } });
  ok(I.selectionAutoKey(editorC, editorC) !== keyA, '选区变化 → 键变化');
  ok(I.selectionAutoKey(editor, editor) === keyA, '同一选区重复计算 → 键稳定（用于去重）');
}

console.log('[3] package.json 配置项');
{
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const cfg = pkg.contributes.configuration.properties['dshPanel.autoInsertSelection'];
  ok(!!cfg && cfg.type === 'boolean' && cfg.default === true, 'dshPanel.autoInsertSelection 存在且默认开启');
}

console.log('[4] 面板 HTML 转发脚本带 auto 标记');
{
  const html = I.buildIframeHtml('http://127.0.0.1:3080', 1, 'revealAndOpen');
  ok(html.includes("insert-selection-ack") && html.includes('auto: !!data.auto'), 'insert-selection ack 回传 auto 标记');
  ok(html.includes('insert-selection-auto'), '自动选区转发为 insert-selection-auto，交由内置插件替换旧 chip');
  ok(html.includes("data.type === 'clear-auto-selection'"), '面板中继转发 clear-auto-selection 清除消息');
  ok(html.includes("dsh-webview-focus") && html.includes("addEventListener('focus'") && html.includes("addEventListener('blur'"),
    '面板窗口/iframe 焦点变化会通知宿主清除自动引用');
}

console.log('[5] dsh-vscode-path-insert 自动选区只保留最新一条');
{
  const vm = require('vm');
  const code = fs.readFileSync(path.join(__dirname, '..', 'dsh-plugins', 'dsh-vscode-path-insert', 'lib', 'client.js'), 'utf8');
  let factory = null;
  const messageListeners = [];
  const win = {
    __ModuleLoader__: { load: ({ factory: f }) => { factory = f; } },
    addEventListener: (type, fn) => { if (type === 'message') messageListeners.push(fn); },
    removeEventListener: () => {}
  };
  vm.runInNewContext(code, { window: win, console: { info() {}, error() {}, warn() {} } });
  const plugin = factory((name) => (name === 'react' ? {} : null));
  ok(typeof plugin.apply === 'function', '插件加载成功');

  const registeredSources = [];
  let slotDef = null;
  let state = { phase: 'plain', draft: '', draftRev: 1, occurrences: [] };
  const emitted = [];
  const emittedText = [];
  const actx = {
    get: (name) => (name === 'conversation' ? conversation : undefined),
    emit: (type, payload) => {
      if (type === 'slash/input-insert-reference') emitted.push(payload);
      else if (type === 'slash/input-insert-text') emittedText.push(payload);
    }
  };
  const input = {
    state: { getSnapshot: () => state },
    insertFileReferences: () => false
  };
  const conversation = { input: { for: () => input } };
  const ctx = {
    inputTriggers: { registerSource(src) { registeredSources.push(src.name); return () => {}; } },
    slots: {
      inject: (_name, cb) => { cb(); },
      register: (def) => { slotDef = def; return {}; }
    },
    sessions: { scope: () => actx },
    effect: (fn) => { fn(); }
  };
  plugin.apply(ctx);
  ok(registeredSources.includes('dsh-vscode-path-insert-auto'), '注册自动选区专用引用源');
  slotDef.inject('sess-1');
  const onMessage = messageListeners[messageListeners.length - 1];

  state = { phase: 'plain', draft: '', draftRev: 5, occurrences: [] };
  onMessage({ data: { type: 'insert-selection-auto', filePath: 'E:\\proj\\a.c', startLine: 10, endLine: 12, auto: true } });
  ok(emitted.length === 1, '首次自动选区发出插入事件');
  ok(emitted[0].span.start === 0 && emitted[0].span.end === 0 && emitted[0].span.draftRev === 5, '空输入框：span 为末尾 0..0');
  ok(emitted[0].reference.source === 'dsh-vscode-path-insert-auto' && emitted[0].reference.label === 'a.c:10-12', '使用自动选区专用引用源和标签');

  // 已有手动 chip + 自动 chip：应替换自动 chip 的 detect 跨度，保留手动 chip。
  state = {
    phase: 'plain',
    draft: 'x.c:1 a.c:10-12 ',
    draftRev: 9,
    occurrences: [
      { source: 'dsh-vscode-path-insert', ref: 'E:\\proj\\x.c:1', offset: 0, length: 5, label: 'x.c:1' },
      { source: 'dsh-vscode-path-insert-auto', ref: 'E:\\proj\\a.c:10-12', offset: 6, length: 9, label: 'a.c:10-12' }
    ]
  };
  emitted.length = 0;
  onMessage({ data: { type: 'insert-selection-auto', filePath: 'E:\\proj\\b.c', startLine: 3, endLine: 4, auto: true } });
  ok(emitted.length === 1, '再次自动选区发出替换事件');
  ok(emitted[0].span.start === 2 && emitted[0].span.end === 3, 'detect 坐标换算：定位到旧自动 chip 的 1 字符占位跨度');
  ok(emitted[0].span.draftRev === 9, '携带当前 draftRev');
  ok(emitted[0].reference.ref === 'E:\\proj\\b.c:3-4' && emitted[0].reference.label === 'b.c:3-4', '引用更新为新选区');

  emitted.length = 0;
  onMessage({ data: { type: 'insert-selection', filePath: 'E:\\proj\\c.c', startLine: 1, endLine: 1, auto: false } });
  ok(emitted.length === 0, '手动 insert-selection 仍由 dsh-drop-caret 处理');

  state = {
    phase: 'plain',
    draft: 'x.c:1 ',
    draftRev: 11,
    occurrences: [
      { source: 'dsh-vscode-path-insert', ref: 'E:\\proj\\x.c:1', offset: 0, length: 5, label: 'x.c:1' }
    ]
  };
  emitted.length = 0;
  onMessage({ data: { type: 'insert-selection-auto', filePath: 'E:\\proj\\d.c', startLine: 7, endLine: 7 } });
  ok(emitted.length === 1 && emitted[0].span.start === 2 && emitted[0].span.end === 2, '已有手动 chip 时按 detect 坐标追加到末尾');

  // 取消选区：只删除自动 chip（连同自动补的尾随空格），手动 chip 保留。
  state = {
    phase: 'plain',
    draft: 'x.c:1 a.c:10-12 ',
    draftRev: 12,
    occurrences: [
      { source: 'dsh-vscode-path-insert', ref: 'E:\\proj\\x.c:1', offset: 0, length: 5, label: 'x.c:1' },
      { source: 'dsh-vscode-path-insert-auto', ref: 'E:\\proj\\a.c:10-12', offset: 6, length: 9, label: 'a.c:10-12' }
    ]
  };
  emittedText.length = 0;
  onMessage({ data: { type: 'clear-auto-selection' } });
  ok(emittedText.length === 1, '清除消息发出 insert-text 空串事件');
  ok(emittedText[0].text === '' && emittedText[0].span.start === 2 && emittedText[0].span.end === 4 && emittedText[0].span.draftRev === 12, '清除跨度覆盖自动 chip + 尾随空格（detect 2..4）');

  // 没有自动 chip 时清除消息无操作。
  emittedText.length = 0;
  state = {
    phase: 'plain',
    draft: '',
    draftRev: 13,
    occurrences: []
  };
  onMessage({ data: { type: 'clear-auto-selection' } });
  ok(emittedText.length === 0, '无自动引用时清除消息不产生编辑');
}

console.log(`全部通过（${passed} 项）`);