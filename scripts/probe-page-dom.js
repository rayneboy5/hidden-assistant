'use strict';
/** 探测 DS 聊天页的「发送按钮」与「回答消息」DOM 结构（只读，不改内容） */
const { app, BrowserWindow } = require('electron');
const path = require('path');

app.setPath('userData', path.join(app.getPath('appData'), 'deepseek-floatball'));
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
  try { await win.loadURL('https://chat.deepseek.com/'); } catch (e) { console.log('load:', e.message); }
  await sleep(6000);

  const out = await win.webContents.executeJavaScript(`(() => {
    const desc = (el) => {
      const r = el.getBoundingClientRect();
      return {
        tag: el.tagName,
        id: el.id || '',
        cls: typeof el.className === 'string' ? el.className.slice(0, 100) : '',
        aria: el.getAttribute('aria-label') || '',
        title: el.getAttribute('title') || '',
        dataTest: el.getAttribute('data-testid') || '',
        text: (el.textContent || '').trim().slice(0, 30),
        html: el.outerHTML.slice(0, 220),
        w: Math.round(r.width), h: Math.round(r.height),
      };
    };
    const res = { url: location.href, buttons: [], messageish: [] };
    for (const b of document.querySelectorAll('button,[role="button"],[role="menuitem"]')) {
      const r = b.getBoundingClientRect();
      if (r.width > 8 && r.height > 8) res.buttons.push(desc(b));
    }
    for (const sel of ['[class*="message"]','[class*="assistant"]','[class*="markdown"]','[data-testid]']) {
      const list = document.querySelectorAll(sel);
      res.messageish.push({ sel, count: list.length, sample: list.length ? desc(list[list.length-1]) : null });
    }
    return res;
  })()`, true);

  console.log('URL', out.url);
  console.log('BUTTONS', JSON.stringify(out.buttons, null, 1).slice(0, 9000));
  console.log('MESSAGEISH', JSON.stringify(out.messageish, null, 1).slice(0, 6000));
  win.destroy();
  app.exit(0);
});
