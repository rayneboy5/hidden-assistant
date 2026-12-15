'use strict';

/**
 * 真实聊天页注入测试
 *
 * 谨慎点：这是用户真在用的页面。如果输入框里已经有草稿，绝不覆盖 ——
 * 只报告并退出。测试内容用完立刻清空。
 */

const { app, BrowserWindow } = require('electron');
const path = require('path');
const { buildInjectionExpression } = require('../src/main/injector');

app.setPath('userData', path.join(app.getPath('appData'), 'deepseek-floatball'));

const MARK = '悬浮球注入自测-0427';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 800,
    webPreferences: { partition: 'persist:deepseek', contextIsolation: true, sandbox: true },
  });
  win.webContents.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
  );

  try {
    await win.loadURL('https://chat.deepseek.com/');
  } catch (e) {
    console.log('load error:', e.message);
  }
  await sleep(5000);

  const wc = win.webContents;

  const before = await wc.executeJavaScript(
    `(() => { const t = document.querySelector('textarea'); return t ? t.value : null; })()`,
    true
  );

  console.log('textarea 当前值 :', JSON.stringify(before));

  if (before === null) {
    console.log('RESULT: NO_TEXTAREA (可能未登录或页面结构变了)');
    win.destroy();
    return app.exit(1);
  }

  if (before.trim().length > 0) {
    console.log('RESULT: SKIPPED — 输入框里已有内容，不覆盖用户草稿');
    win.destroy();
    return app.exit(0);
  }

  wc.focus();
  const res = await wc.executeJavaScript(buildInjectionExpression(MARK), true);
  console.log('注入结果        :', JSON.stringify(res));

  const after = await wc.executeJavaScript(
    `(() => { const t = document.querySelector('textarea'); return t ? t.value : null; })()`,
    true
  );
  console.log('注入后 textarea :', JSON.stringify(after));

  const ok = typeof after === 'string' && after.indexOf(MARK) !== -1;

  // 立刻清空，不给用户留垃圾；用原生 setter + input 事件让 React 同步状态
  await wc.executeJavaScript(
    `(() => {
       const t = document.querySelector('textarea');
       if (!t) return false;
       const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
       desc.set.call(t, '');
       t.dispatchEvent(new Event('input', { bubbles: true }));
       return t.value === '';
     })()`,
    true
  );

  const cleared = await wc.executeJavaScript(
    `(() => { const t = document.querySelector('textarea'); return t ? t.value : null; })()`,
    true
  );
  console.log('清理后 textarea :', JSON.stringify(cleared));
  console.log('');
  console.log(ok ? 'RESULT: INJECTED_OK' : 'RESULT: INJECTED_FAIL');

  win.destroy();
  app.exit(ok ? 0 : 1);
});
