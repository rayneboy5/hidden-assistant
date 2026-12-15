'use strict';

/**
 * 注入器行为测试（T13 的可执行验收）
 *
 * 为什么必须在真实 DOM 里跑：注入依赖 execCommand / 原生 value setter /
 * selection，这些在 Node 里没有实现。用假对象测试等于测了个寂寞。
 *
 * 用法：electron scripts/test-injector.js
 */

const { app, BrowserWindow } = require('electron');
const path = require('path');
const { buildInjectionExpression } = require('../src/main/injector');

const ROOT = path.resolve(__dirname, '..');
const SCENE = path.join(ROOT, 'test', 'injector-scene.html');

let pass = 0;
let fail = 0;

function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    console.log(`  FAIL  ${name}${detail ? '  →  ' + detail : ''}`);
  }
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 700,
    height: 500,
    webPreferences: { contextIsolation: false, sandbox: false },
  });
  await win.loadFile(SCENE);
  const wc = win.webContents;

  const inject = (text) => wc.executeJavaScript(buildInjectionExpression(text), true);
  const setup = (kind, existing) =>
    wc.executeJavaScript(`window.setupScene(${JSON.stringify(kind)}, ${JSON.stringify(existing)})`);
  const read = (kind) => wc.executeJavaScript(`window.readScene(${JSON.stringify(kind)})`);

  console.log('');
  console.log('注入器行为测试');
  console.log('');

  /* 场景 1：空 textarea —— 直接写入 */
  await setup('textarea', '');
  let r = await inject('测试内容A');
  let v = await read('textarea');
  check('空 textarea 写入成功', r.ok && v === '测试内容A', `got=${JSON.stringify(v)} mode=${r.mode}`);
  check('空 textarea 模式为 insert', r.mode === 'insert' || r.mode === 'insert+native', `mode=${r.mode}`);

  /* 场景 2：有内容的 textarea —— 追加并换行，不能覆盖用户已有草稿 */
  await setup('textarea', '已有草稿');
  r = await inject('追加内容B');
  v = await read('textarea');
  check('非空 textarea 保留原文', v.indexOf('已有草稿') === 0, `got=${JSON.stringify(v)}`);
  check('非空 textarea 追加成功', v.indexOf('追加内容B') > 0, `got=${JSON.stringify(v)}`);
  check('非空 textarea 模式为 append', /append/.test(r.mode || ''), `mode=${r.mode}`);

  /* 场景 3：已填内容的手机号框 —— 整体替换，不能变成拼接 */
  await setup('input', '13000000000');
  r = await inject('13912345678');
  v = await read('input');
  check('手机号框整体替换', v === '13912345678', `got=${JSON.stringify(v)}`);
  check('手机号框模式为 replace', /replace/.test(r.mode || ''), `mode=${r.mode}`);

  /* 场景 4：空手机号框 —— 写入 */
  await setup('input', '');
  r = await inject('13700001111');
  v = await read('input');
  check('空手机号框写入成功', v === '13700001111', `got=${JSON.stringify(v)}`);

  /* 场景 5：contenteditable（富文本编辑器同款）—— 追加到末尾 */
  await setup('contenteditable', '开头文字');
  r = await inject('富文本追加');
  v = await read('contenteditable');
  check('contenteditable 保留原文', (v || '').indexOf('开头文字') === 0, `got=${JSON.stringify(v)}`);
  check('contenteditable 追加成功', (v || '').indexOf('富文本追加') > 0, `got=${JSON.stringify(v)}`);
  check('contenteditable 目标类型正确', r.target === 'contenteditable', `target=${r.target}`);

  /* 场景 6：多行内容带换行 —— 换行不能丢 */
  await setup('textarea', '');
  r = await inject('第一行\n第二行\n第三行');
  v = await read('textarea');
  check('多行文本换行保留', (v || '').split('\n').length === 3, `got=${JSON.stringify(v)}`);

  /* 场景 7：页面无输入框 —— 必须明确报错，不能静默 */
  await wc.executeJavaScript(`document.getElementById('stage').innerHTML = ''`);
  r = await inject('无处可去');
  check('无输入框时返回 NO_INPUT', r.ok === false && r.error === 'NO_INPUT', `got=${JSON.stringify(r)}`);

  console.log('');
  console.log(`PASS ${pass} / FAIL ${fail}`);
  console.log('');

  win.destroy();
  app.exit(fail === 0 ? 0 : 1);
});
