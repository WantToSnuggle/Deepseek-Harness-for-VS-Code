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
}

console.log(`全部通过（${passed} 项）`);