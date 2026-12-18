'use strict';
/**
 * dsh-webview-popover-fix：点击被纠偏浮层内部时不清除纠偏样式（否则 pointerup 前跳回视口外，
 * 按钮 click 丢失并再次抖动）。
 * 运行：node test/popover-fix-pointerdown.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0;
function ok(cond, name) {
  if (!cond) {
    console.error('  ✗ ' + name);
    throw new Error('断言失败: ' + name);
  }
  passed += 1;
  console.log('  ✓ ' + name);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeStyle() {
  const props = new Map();
  return {
    display: '',
    getPropertyValue(k) { return props.get(k) || ''; },
    setProperty(k, v) { props.set(k, String(v)); },
    removeProperty(k) { props.delete(k); }
  };
}

(async function main() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'dsh-plugins', 'dsh-webview-popover-fix', 'lib', 'client.js'), 'utf8');
  const dialogStyle = makeStyle();
  const anchorStyle = makeStyle();
  anchorStyle.setProperty('anchor-name', '--composer-anchor');
  const dialog = {
    nodeType: 1,
    isConnected: true,
    offsetParent: null,
    style: dialogStyle,
    getBoundingClientRect: () => ({ top: 50000, bottom: 50100, left: 100, right: 360, width: 260, height: 100 }),
    contains(node) { return node === dialog || (node && node._parent === dialog); }
  };
  const anchor = {
    nodeType: 1,
    isConnected: true,
    offsetParent: null,
    style: anchorStyle,
    getBoundingClientRect: () => ({ top: 700, bottom: 740, left: 100, right: 140, width: 40, height: 40 })
  };
  let pointerHandler = null;
  const document = {
    body: {},
    querySelectorAll: (sel) => (String(sel).includes('role="dialog"') ? [dialog] : [anchor]),
    addEventListener: (type, fn) => { if (type === 'pointerdown') pointerHandler = fn; },
    removeEventListener: () => {}
  };
  const window = {
    innerHeight: 800,
    innerWidth: 800,
    getComputedStyle: (el) => ({ positionAnchor: el === dialog ? '--composer-anchor' : '' }),
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => setTimeout(fn, 16),
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  let loaded = null;
  window.__ModuleLoader__ = { load: (mod) => { loaded = mod; } };
  class MutationObserver {
    observe() {}
    disconnect() {}
  }
  const sandbox = { window, document, MutationObserver, console, setTimeout, clearTimeout, Map };
  vm.runInNewContext(source, sandbox, { filename: 'popover-fix-client.js' });
  ok(loaded && typeof loaded.factory === 'function', '插件客户端脚本可加载');
  const exportsObj = loaded.factory();
  let dispose = null;
  exportsObj.apply({ effect: (fn) => { dispose = fn(); } });

  await sleep(230);
  const rescuedTop = dialogStyle.getPropertyValue('top');
  ok(rescuedTop !== '' && dialogStyle.getPropertyValue('position') === 'fixed', '完全在视口外且锚点在输入区的浮层被纠偏');

  const buttonInside = { nodeType: 1, _parent: dialog };
  pointerHandler({ target: buttonInside });
  ok(dialogStyle.getPropertyValue('top') === rescuedTop && dialogStyle.getPropertyValue('left') !== '',
    'pointerdown 落在被纠偏浮层内部时保留纠偏样式（不在 pointerup 前跳走）');

  pointerHandler({ target: { nodeType: 1 } });
  ok(dialogStyle.getPropertyValue('top') === '' && dialogStyle.getPropertyValue('position') === '',
    'pointerdown 落在浮层外部时清掉纠偏样式，把定位权交还框架（原有行为保留）');

  if (typeof dispose === 'function') dispose();
  console.log('\n全部通过：' + passed + ' 项断言 ✓');
  process.exit(0);
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});