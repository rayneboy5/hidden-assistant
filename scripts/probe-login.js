'use strict';

/**
 * 登录态与输入框探针（一次性诊断工具，不是运行时代码）
 *
 * 回答两件事：
 *   1. persist:deepseek 分区里的登录态还在不在（cookie / localStorage 双查）
 *   2. chat.deepseek.com 的输入框到底是什么 DOM 结构 —— 剪贴板注入必须按真实结构写
 */

const { app, BrowserWindow, session } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SHOT = path.join(ROOT, '_shots', 'login-probe.png');

// 必须指到应用真实的 userData。
// 不设这一句，Electron 会用 %APPDATA%\Electron 这个全新的空 profile，
// 探出来的「未登录」是那个空目录的假象，与应用的真实状态无关。
app.setPath('userData', path.join(app.getPath('appData'), 'deepseek-floatball'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PROBE_JS = `(() => {
  const out = { url: location.href, title: document.title, readyState: document.readyState };

  const describe = (el) => {
    if (!el) return null;
    const attrs = {};
    for (const a of el.attributes || []) {
      let v = a.value;
      if (v && v.length > 80) v = v.slice(0, 80) + '…';
      attrs[a.name] = v;
    }
    return {
      tag: el.tagName,
      attrs,
      cls: typeof el.className === 'string' ? el.className : null,
      placeholder: el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || null,
      visible: !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length),
      rect: (() => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })(),
    };
  };

  out.textareas = [...document.querySelectorAll('textarea')].map(describe);
  out.editables = [...document.querySelectorAll('[contenteditable="true"]')].map(describe);
  out.inputs = [...document.querySelectorAll('input')].map(describe);

  // 登录态线索：localStorage 全量键名（值只留长度，避免把令牌原文写进报告）
  const ls = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      const v = localStorage.getItem(k) || '';
      ls.push({ key: k, valueLen: v.length, head: v.slice(0, 24) });
    }
  } catch (e) { out.lsError = String(e); }
  out.localStorage = ls;

  // 页面上有没有"登录"字样，用来区分登录页与聊天页
  const bodyText = (document.body && document.body.innerText || '').slice(0, 400);
  out.bodyHead = bodyText;
  out.looksLikeLogin = /登录|注册|Log in|Sign in/i.test(bodyText);
  out.hasComposerHint = /发送给 DeepSeek|Message DeepSeek|有什么可以帮|How can I help/i.test(bodyText);

  return out;
})()`;

app.whenReady().then(async () => {
  const ses = session.fromPartition('persist:deepseek');

  // 先 flush，确保读到的是磁盘上真实持久化的内容，而不是内存缓存
  try {
    await ses.cookies.flushStore();
  } catch (_) {}

  const cookies = await ses.cookies.get({});
  const dsCookies = cookies.filter((c) => /deepseek/i.test(c.domain || ''));

  console.log('=== COOKIES (deepseek domains) ===');
  if (!dsCookies.length) {
    console.log('  (none)');
  } else {
    for (const c of dsCookies) {
      const exp = c.expirationDate
        ? new Date(c.expirationDate * 1000).toISOString().slice(0, 19)
        : 'SESSION(session-only)';
      console.log(
        `  ${c.name.padEnd(22)} domain=${(c.domain || '').padEnd(22)} ` +
          `httpOnly=${String(!!c.httpOnly).padEnd(5)} expires=${exp} len=${(c.value || '').length}`
      );
    }
  }

  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 860,
    webPreferences: {
      partition: 'persist:deepseek',
      contextIsolation: true,
      sandbox: true,
    },
  });
  win.webContents.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
  );

  try {
    await win.loadURL('https://chat.deepseek.com/');
  } catch (e) {
    console.log('loadURL error:', e.message);
  }

  // 等 SPA 渲染完成
  await sleep(6000);

  let probe = null;
  try {
    probe = await win.webContents.executeJavaScript(PROBE_JS);
  } catch (e) {
    console.log('probe failed:', e.message);
  }

  if (probe) {
    console.log('');
    console.log('=== PAGE ===');
    console.log('  url        :', probe.url);
    console.log('  title      :', probe.title);
    console.log('  readyState :', probe.readyState);
    console.log('  looksLikeLogin :', probe.looksLikeLogin);
    console.log('  hasComposerHint:', probe.hasComposerHint);

    console.log('');
    console.log('=== TEXTAREA (' + probe.textareas.length + ') ===');
    for (const t of probe.textareas) console.log('  ', JSON.stringify(t));

    console.log('');
    console.log('=== CONTENTEDITABLE (' + probe.editables.length + ') ===');
    for (const t of probe.editables) console.log('  ', JSON.stringify(t));

    console.log('');
    console.log('=== INPUT (' + probe.inputs.length + ') ===');
    for (const t of probe.inputs) console.log('  ', JSON.stringify(t));

    console.log('');
    console.log('=== localStorage keys ===');
    if (!probe.localStorage.length) console.log('  (empty)');
    for (const k of probe.localStorage) {
      console.log(`  ${k.key.padEnd(34)} len=${String(k.valueLen).padEnd(6)} head=${JSON.stringify(k.head)}`);
    }

    console.log('');
    console.log('=== BODY HEAD ===');
    console.log(JSON.stringify(probe.bodyHead.slice(0, 300)));
  }

  try {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(SHOT, img.toPNG());
    console.log('');
    console.log('screenshot ->', path.relative(ROOT, SHOT));
  } catch (e) {
    console.log('capture failed:', e.message);
  }

  win.destroy();
  app.exit(0);
});
