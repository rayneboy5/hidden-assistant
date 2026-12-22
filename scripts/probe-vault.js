'use strict';

/**
 * 密码本探针（电脑端 + 手机端 + 本机模拟的 Supabase）
 *
 *   node scripts/run.js scripts/probe-vault.js
 *
 * 用临时 userData 起一个真的工作台窗口（提醒端口换成 17399，项目根指向空目录），再开一个 390×844 的窗口加载
 * mobile/www 当手机端。云端是本机起的模拟 Supabase：Auth + 两张表，按 RLS 只认自己的 user_id，POST 不是 JSON 回 415。
 * 复制、打开网址、确认框都换成只记录的桩，不碰真实剪贴板、不开浏览器；账号密码全是假数据。逐项验：
 *   A. 电脑端界面：创建、增改删、搜索筛选、显示 / 复制密码、打开网址、弹窗、Esc、上锁再解锁（更新时间不被改写）
 *   B. 电脑端云同步：开了端到端加密却没填口令，看板那份报错，密码本照样上传
 *   C. 手机端：没登录先引导；登录后看板解不开也拉得到密码本；解锁、编辑、删除后自动上传
 *   D. 电脑端「从云端拉取」只拉密码本，解得开手机端加密的密文
 *   E. 电脑端改主密码 → 手机端提示主密码不同 →「以云端为准」→ 用新主密码解锁
 * 截图写到 _shots/vault-*.png，逐项结果写到 _shots/vault-probe.json（PowerShell 有时不回显 stdout）。
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const { app, BrowserWindow, ipcMain } = require('electron');

const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(ROOT, '_shots');
const TMP_PARENT = path.join(ROOT, '_tmp');
fs.mkdirSync(TMP_PARENT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_PARENT, 'probe-vault-'));
app.setPath('userData', path.join(TMP, 'userData'));
// 探针窗口常被别的窗口盖住：不关遮挡检测就不画新帧，手机页还会当成切到后台而自动上锁
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const { createWorkbench } = require('../src/main/workbench');
const projectScanner = require('../src/main/project-scanner');

const ANON_KEY = 'anon-probe-key';
const ACCESS_TOKEN = 'tok-probe';
const REFRESH_TOKEN = 'refresh-probe';
const USER = {
  id: '00000000-0000-4000-8000-000000000001',
  email: 'probe@example.com',
  user_metadata: { display_name: 'Probe' },
};
const LOGIN_PASS = 'probe-login-1';
const MASTER = 'Probe#Master2026';
const MASTER_NEW = 'Probe#Master2027';
const E2EE_PASS = 'desk-e2ee-pass';
const PROBE_NOTE = '探针便签（假数据）';
const MV_CONFLICT_MSG = '手机和云端的密码本主密码不同，已暂停自动同步，可在密码本页选择「以云端为准」';

const ENTRIES = [
  { title: 'GitHub', category: '开发工具', url: 'github.com', username: 'octo-probe', generate: true, favorite: true, note: '两步验证在手机上（假数据）' },
  { title: '公司 OA', category: '工作系统', url: 'oa.example.com', username: 'zhang.san', password: 'Oa#2026old' },
  { title: 'QQ 邮箱', category: '邮箱', url: 'mail.qq.com', username: 'mail-probe@example.com', password: 'Mail#Probe1', favorite: true },
  { title: '阿里云服务器', category: '服务器', url: '', username: 'root', password: 'Srv#Probe99', note: 'ssh 22（假数据）' },
  { title: '网易云音乐', category: '个人账号', url: 'music.163.com', username: 'probe_music', password: 'Music#Probe7' },
];

const results = [];
const notes = {};
/** 电脑端「复制」桩收到的文本（不写真实剪贴板） */
const copied = [];
/** 电脑端「打开网址」桩收到的地址（不开系统浏览器） */
const opened = [];
/** 手机页 window.open 的地址（一律拦下） */
const mobileOpened = [];
const startedAt = Date.now();
let mock = null;
let stat = null;

function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail === undefined ? '' : detail });
  const text = detail === undefined ? '' : `  → ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${text}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询到 fn 返回真值；超时返回最后一次的（假）值 */
async function waitFor(fn, timeout = 8000, step = 120) {
  const end = Date.now() + timeout;
  let last = null;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (_) {
      last = null;
    }
    await sleep(step);
  }
  return last;
}

const js = (wc, code) => wc.executeJavaScript(code, true);

/** 等提示条出现含 part 的文字；等不到就返回当时的文字，方便看是哪句 */
async function waitToast(wc, sel, part, timeout = 5000) {
  const read = () => js(wc, `(document.querySelector(${JSON.stringify(sel)}) || {}).textContent || ''`);
  const hit = await waitFor(async () => {
    const text = await read();
    return text.includes(part) ? text : '';
  }, timeout);
  return hit || read();
}

async function shot(win, name) {
  const wc = win.webContents;
  // 刚切完视图时第一次截到的可能是上一帧：先要一帧，等它画完再截
  wc.invalidate();
  await wc.capturePage();
  await sleep(350);
  const image = await wc.capturePage();
  const png = image.toPNG();
  fs.mkdirSync(SHOTS, { recursive: true });
  fs.writeFileSync(path.join(SHOTS, name), png);
  notes.shots = { ...notes.shots, [name]: png.length };
}

/** 两个页面共用：查询 / 填表的小工具；确认框、剪贴板换成记录桩 */
const PAGE_HELPERS = `(() => {
  const pick = (sel) => (typeof sel === 'string' ? document.querySelector(sel) : sel);
  window.__p = {
    vis(sel) {
      const n = pick(sel);
      if (!n) return false;
      const cs = getComputedStyle(n);
      const r = n.getBoundingClientRect();
      return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    },
    text(sel) {
      const n = pick(sel);
      return n ? n.textContent.replace(/\\s+/g, ' ').trim() : null;
    },
    set(sel, value) {
      const n = pick(sel);
      if (!n) return false;
      n.value = value;
      n.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    },
    click(sel) {
      const n = pick(sel);
      if (!n) return false;
      n.click();
      return true;
    },
    submit(sel) {
      const f = pick(sel);
      if (!f) return false;
      f.requestSubmit();
      return true;
    },
    count(sel) {
      return document.querySelectorAll(sel).length;
    },
  };
  window.__confirms = [];
  window.confirm = (msg) => {
    window.__confirms.push(String(msg));
    return true;
  };
  window.__copied = [];
  const fakeClipboard = {
    writeText: async (text) => {
      window.__copied.push(String(text));
    },
    readText: async () => '',
  };
  try {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => fakeClipboard });
  } catch (_) {}
  const execCommand = document.execCommand.bind(document);
  document.execCommand = (cmd, ...rest) => {
    if (String(cmd).toLowerCase() === 'copy') {
      window.__copied.push('[execCommand]');
      return true;
    }
    return execCommand(cmd, ...rest);
  };
  return navigator.clipboard === fakeClipboard;
})()`;

/* ---------------- 模拟 Supabase ---------------- */

function startMockSupabase() {
  const rows = { profiles: new Map(), snapshots: new Map() };
  const log = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://mock');
    const origin = req.headers.origin || '';
    const cors = {
      'Access-Control-Allow-Origin': origin || '*',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'apikey, authorization, content-type, prefer, x-client-info',
    };
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const entry = {
        method: req.method,
        path: url.pathname,
        scope: '',
        origin,
        contentType: req.headers['content-type'] || '',
        prefer: req.headers.prefer || '',
        status: 0,
      };
      log.push(entry);
      const reply = (status, body) => {
        entry.status = status;
        const text = body === undefined ? '' : JSON.stringify(body);
        res.writeHead(status, text ? { ...cors, 'Content-Type': 'application/json; charset=utf-8' } : cors);
        res.end(text);
      };
      if (req.method === 'OPTIONS') return reply(204);
      if (req.headers.apikey !== ANON_KEY) return reply(401, { message: 'Invalid API key' });
      let body = null;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch (_) {
          body = null;
        }
      }

      if (url.pathname === '/auth/v1/settings') return reply(200, { disable_signup: false });
      if (url.pathname === '/auth/v1/token' && req.method === 'POST') {
        const refresh = url.searchParams.get('grant_type') === 'refresh_token';
        const valid = refresh
          ? Boolean(body && body.refresh_token === REFRESH_TOKEN)
          : Boolean(body && body.email === USER.email && body.password === LOGIN_PASS);
        if (!valid) return reply(400, { error: 'invalid_grant', error_description: 'Invalid login credentials' });
        return reply(200, {
          access_token: ACCESS_TOKEN,
          token_type: 'bearer',
          refresh_token: REFRESH_TOKEN,
          expires_in: 3600,
          user: USER,
        });
      }
      if (url.pathname === '/auth/v1/logout') return reply(204);

      if (!url.pathname.startsWith('/rest/v1/')) return reply(404, { message: 'not found' });
      if (req.headers.authorization !== `Bearer ${ACCESS_TOKEN}`) return reply(401, { message: 'JWT invalid' });
      const table = url.pathname.slice('/rest/v1/'.length);
      const store = table === 'workbench_profiles' ? rows.profiles : table === 'workbench_snapshots' ? rows.snapshots : null;
      if (!store) return reply(404, { message: `relation "public.${table}" does not exist` });

      if (req.method === 'GET') {
        const eq = (name) => {
          const val = url.searchParams.get(name);
          return val && val.startsWith('eq.') ? val.slice(3) : null;
        };
        const userId = eq('user_id');
        const scope = eq('scope');
        entry.userId = userId;
        entry.scope = scope || '';
        // RLS：只看得到自己的行
        const list = [...store.values()].filter(
          (row) => row.user_id === USER.id && (userId === null || row.user_id === userId) && (scope === null || row.scope === scope)
        );
        return reply(200, list);
      }
      if (req.method === 'POST') {
        if (!/application\/json/i.test(entry.contentType)) {
          return reply(415, { message: `Content-Type not acceptable: ${entry.contentType || '(none)'}` });
        }
        if (!body || typeof body !== 'object') return reply(400, { message: 'Empty or invalid json' });
        entry.userId = body.user_id;
        entry.scope = String(body.scope || '');
        if (body.payload && typeof body.payload === 'object') entry.entryCount = body.payload.entryCount;
        if (body.user_id !== USER.id) return reply(403, { message: 'new row violates row-level security policy' });
        const row = { ...body };
        store.set(table === 'workbench_profiles' ? row.user_id : `${row.user_id}|${row.scope}`, row);
        return /return=representation/.test(entry.prefer) ? reply(201, [row]) : reply(201);
      }
      return reply(405, { message: 'method not allowed' });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, rows, log }));
  });
}

/** 手机端 www 的静态服务（相当于 PWA 部署出来的样子） */
function startStatic(rootDir) {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
  };
  const server = http.createServer((req, res) => {
    let rel = '/';
    try {
      rel = decodeURIComponent(new URL(req.url, 'http://static').pathname);
    } catch (_) {
      res.writeHead(400);
      res.end();
      return;
    }
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.normalize(path.join(rootDir, rel));
    if (!file.startsWith(rootDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': types[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/* ---------------- 电脑端小工具 ---------------- */

const dIdOf = (wc, title) => js(wc, `(vaultEntries.find((e) => e.title === ${JSON.stringify(title)}) || {}).id || ''`);
const dCard = (id, sel) => `document.querySelector('#vault-list [data-ve-id="' + CSS.escape(${JSON.stringify(id)}) + '"] ${sel}')`;

async function desktopAddEntry(wc, entry) {
  await js(wc, "__p.click('#btn-vault-new')");
  if (!(await waitFor(() => js(wc, "__p.vis('#vault-entry-modal')"), 3000))) return { ok: false, detail: '弹窗没打开' };
  const before = await js(wc, 'vaultEntries.length');
  await js(
    wc,
    `(() => {
      __p.set('#ve-title', ${JSON.stringify(entry.title)});
      document.getElementById('ve-category').value = ${JSON.stringify(entry.category)};
      __p.set('#ve-url', ${JSON.stringify(entry.url)});
      __p.set('#ve-username', ${JSON.stringify(entry.username)});
      __p.set('#ve-note', ${JSON.stringify(entry.note || '')});
      document.getElementById('ve-favorite').checked = ${Boolean(entry.favorite)};
      return true;
    })()`
  );
  let gen = null;
  if (entry.generate) {
    await js(wc, "__p.click('#btn-ve-gen')");
    gen = await waitFor(
      () =>
        js(
          wc,
          `(() => {
            const input = document.getElementById('ve-password');
            return input.value ? { len: input.value.length, type: input.type, level: document.getElementById('ve-strength').dataset.level } : null;
          })()`
        ),
      3000
    );
  } else {
    await js(wc, `__p.set('#ve-password', ${JSON.stringify(entry.password)})`);
  }
  await js(wc, "document.getElementById('toast').textContent = ''; __p.submit('#vault-entry-form')");
  const saved = await waitFor(() => js(wc, `!__p.vis('#vault-entry-modal') && vaultEntries.length === ${before + 1}`), 6000);
  const toastText = await waitToast(wc, '#toast', '已加密保存', 2000);
  return { ok: saved === true && toastText === '已加密保存', detail: toastText, gen };
}

/** 后台的防抖同步正在跑时会回「正在同步中」：等它跑完再来 */
async function desktopSync(wc, payload) {
  for (let i = 0; i < 50; i += 1) {
    const res = await js(wc, `bridge.cloudSyncNow(${JSON.stringify(payload)})`);
    if (!(res && res.error === '正在同步中，请稍候')) return res;
    await sleep(300);
  }
  return { ok: false, error: '一直在同步中' };
}

function writeReport() {
  const failed = results.filter((item) => !item.ok).length;
  const report = {
    at: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    passed: results.length - failed,
    failed,
    stubs: { desktopCopied: copied.length, desktopOpened: opened, mobileOpened },
    notes,
    supabaseLog: mock
      ? mock.log
          .filter((e) => e.method !== 'OPTIONS')
          .map((e) => ({
            from: e.origin ? 'mobile' : 'desktop',
            method: e.method,
            path: e.path,
            scope: e.scope,
            status: e.status,
            contentType: e.contentType,
            prefer: e.prefer,
            entryCount: e.entryCount,
            userIdOk: e.userId === undefined ? undefined : e.userId === USER.id,
          }))
      : [],
    userData: app.getPath('userData'),
    results,
  };
  try {
    fs.mkdirSync(SHOTS, { recursive: true });
    fs.writeFileSync(path.join(SHOTS, 'vault-probe.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  } catch (_) {}
  return failed;
}

app.on('window-all-closed', () => {
  /* 由探针自己收尾 */
});

setTimeout(() => {
  console.log('  FAIL  探针超时（240s）');
  results.push({ name: '探针超时（240s）', ok: false, detail: '' });
  writeReport();
  app.exit(2);
}, 240000);

app.whenReady().then(async () => {
  let wb = null;
  let mobileWin = null;

  try {
    mock = await startMockSupabase();
    stat = await startStatic(path.join(ROOT, 'mobile', 'www'));
    const MOCK_URL = `http://127.0.0.1:${mock.port}`;
    const MOBILE_URL = `http://127.0.0.1:${stat.port}`;
    const vaultRow = () => mock.rows.snapshots.get(`${USER.id}|vault`) || null;

    const projectsRoot = path.join(TMP, 'projects');
    const kbRoot = path.join(TMP, 'kb');
    fs.mkdirSync(projectsRoot, { recursive: true });
    fs.mkdirSync(kbRoot, { recursive: true });
    // 打开工作台会顺手扫项目根：指到空目录，别去扫真实的 D:\AI项目
    projectScanner.setProjectsRoot(app, projectsRoot);

    wb = createWorkbench({
      reminderPort: 17399,
      rendererRoot: path.join(ROOT, 'src', 'renderer'),
      preloadRoot: path.join(ROOT, 'src', 'preload'),
      getAppVersion: () => require('../package.json').version,
      projectRoot: ROOT,
      kbRoot,
      packaged: false,
      userDataDir: app.getPath('userData'),
    });
    wb.registerIpc();
    // 复制、打开网址只记录：不碰真实剪贴板，不开系统浏览器
    ipcMain.removeHandler('workbench:vault-copy-secret');
    ipcMain.handle('workbench:vault-copy-secret', (_event, text) => {
      copied.push(String(text || ''));
      return { ok: true, clearAfterSec: 20 };
    });
    ipcMain.removeAllListeners('workbench:open-external');
    ipcMain.on('workbench:open-external', (_event, url) => opened.push(String(url || '')));
    // 探针不创建内嵌应用，给个空清单，免得渲染进程报 No handler registered
    ipcMain.removeHandler('workbench:apps-list');
    ipcMain.handle('workbench:apps-list', () => ({ ok: true, apps: [] }));

    wb.show();
    const win = wb.getWindow();
    const wc = win.webContents;
    const booted = await waitFor(
      () => js(wc, "document.readyState === 'complete' && Boolean(document.querySelector('.rail-btn[data-view=\"vault\"]'))"),
      15000
    );
    check('工作台加载完成', booted === true);
    await js(wc, PAGE_HELPERS);

    /* ── A. 电脑端界面 ── */
    await js(wc, "document.querySelector('.rail-btn[data-view=\"vault\"]').click()");
    const setupShown = await waitFor(() => js(wc, "__p.vis('#vault-setup-view')"), 5000);
    const gate = await js(
      wc,
      `(() => {
        const d = (id) => getComputedStyle(document.getElementById(id)).display;
        return { lock: d('vault-lock-view'), unlocked: d('vault-unlocked-view'), head: d('vault-head-actions') };
      })()`
    );
    check('A 首次进入只显示「创建密码本」', setupShown === true && gate.lock === 'none' && gate.unlocked === 'none' && gate.head === 'none', gate);
    await sleep(300);
    await shot(win, 'vault-d-setup.png');

    await waitFor(() => js(wc, 'Boolean(cloudState)'), 5000);
    await js(wc, "document.getElementById('toast').textContent = ''; __p.click('#btn-vault-pull-cloud-init')");
    const guided = await waitFor(() => js(wc, "currentScene() === 'cloud' ? __p.text('#toast') : ''"), 3000);
    check('A 没登录云同步时点「从云端拉取」：提示先登录，并跳到云同步页', String(guided || '').includes('先登录云同步账号'), guided);
    await js(wc, "document.querySelector('.rail-btn[data-view=\"vault\"]').click()");
    await waitFor(() => js(wc, "__p.vis('#vault-setup-view')"), 3000);

    const strength = await js(
      wc,
      `(() => {
        const out = {};
        __p.set('#vault-setup-pwd', 'abc');
        out.weak = document.getElementById('vault-setup-strength').dataset.level;
        __p.set('#vault-setup-pwd', ${JSON.stringify(MASTER)});
        out.strong = document.getElementById('vault-setup-strength').dataset.level;
        out.label = __p.text('#vault-setup-strength span');
        __p.click('[data-vault-peek="vault-setup-pwd"]');
        out.peekOn = document.getElementById('vault-setup-pwd').type;
        __p.click('[data-vault-peek="vault-setup-pwd"]');
        out.peekOff = document.getElementById('vault-setup-pwd').type;
        return out;
      })()`
    );
    check('A 主密码强度条随输入变化', strength.weak === '1' && strength.strong === '4' && strength.label === '很强', strength);
    check('A 眼睛按钮切换显示 / 隐藏主密码', strength.peekOn === 'text' && strength.peekOff === 'password', strength);

    await js(wc, "document.getElementById('toast').textContent = ''; __p.set('#vault-setup-pwd2', 'Probe#Other1'); __p.submit('#vault-setup-form')");
    const mismatch = await waitToast(wc, '#toast', '不一致', 3000);
    const stillSetup = await js(wc, "__p.vis('#vault-setup-view')");
    check('A 两次主密码不一致：提示且不创建', mismatch === '两次输入的主密码不一致' && stillSetup === true, mismatch);

    await js(wc, `__p.set('#vault-setup-pwd2', ${JSON.stringify(MASTER)}); __p.submit('#vault-setup-form')`);
    const created = await waitFor(() => js(wc, "__p.vis('#vault-unlocked-view') && vaultStatus.unlocked === true"), 8000);
    check('A 创建后直接解锁', created === true);
    const emptyState = await js(
      wc,
      `(() => ({
        empty: __p.vis('#vault-list .vault-empty'),
        newBtn: Boolean(document.querySelector('#vault-list [data-vault-new]')),
        cats: getComputedStyle(document.getElementById('vault-cats')).display,
        search: getComputedStyle(document.querySelector('.vault-search-box')).display,
        head: __p.vis('#vault-head-actions'),
        setup: getComputedStyle(document.getElementById('vault-setup-view')).display,
        cleared: document.getElementById('vault-setup-pwd').value === '' && document.getElementById('vault-setup-pwd2').value === '',
      }))()`
    );
    check(
      'A 空密码本：显示引导，隐藏分类和搜索',
      emptyState.empty && emptyState.newBtn && emptyState.cats === 'none' && emptyState.search === 'none' && emptyState.head && emptyState.setup === 'none',
      emptyState
    );
    check('A 创建后输入框里的主密码清空', emptyState.cleared === true);
    await sleep(1900);
    await shot(win, 'vault-d-empty.png');

    await js(wc, "__p.click('#vault-list [data-vault-new]')");
    const modalOpen = await waitFor(() => js(wc, "__p.vis('#vault-entry-modal')"), 3000);
    const modalBox = await js(
      wc,
      `(() => {
        const m = document.getElementById('vault-entry-modal');
        const b = m.querySelector('.vault-modal-box').getBoundingClientRect();
        return {
          position: getComputedStyle(m).position,
          width: Math.round(b.width),
          inView: b.left >= 0 && b.top >= 0 && b.right <= innerWidth && b.bottom <= innerHeight,
          focus: document.activeElement ? document.activeElement.id : '',
          title: __p.text('#ve-modal-title'),
        };
      })()`
    );
    check(
      'A 新增弹窗真的显示出来（固定定位、整个在窗口内）',
      modalOpen === true && modalBox.position === 'fixed' && modalBox.inView && modalBox.width >= 400 && modalBox.title === '新增账号',
      modalBox
    );
    check('A 弹窗打开后光标在「平台 / 名称」', modalBox.focus === 've-title', modalBox.focus);
    await js(wc, "__p.click('#btn-ve-close')");
    check('A 右上角 × 关闭弹窗', (await waitFor(() => js(wc, "!__p.vis('#vault-entry-modal')"), 2000)) === true);

    let genInfo = null;
    for (const entry of ENTRIES) {
      const res = await desktopAddEntry(wc, entry);
      if (entry.generate) genInfo = res.gen;
      check(`A 新增「${entry.title}」`, res.ok, res.detail);
    }
    check('A 随机生成：16 位、自动显示、强度「很强」', Boolean(genInfo && genInfo.len === 16 && genInfo.type === 'text' && genInfo.level === '4'), genInfo);

    const listInfo = await js(
      wc,
      `(() => {
        const cards = Array.from(document.querySelectorAll('#vault-list .vault-card'));
        const cats = {};
        document.querySelectorAll('#vault-cats [data-vault-cat]').forEach((b) => {
          cats[b.dataset.vaultCat] = b.hidden ? null : Number(b.querySelector('em').textContent);
        });
        const card = (title) => cards.find((c) => c.querySelector('.vault-card-title strong').textContent === title);
        const server = card('阿里云服务器');
        const gh = card('GitHub');
        return {
          n: cards.length,
          count: __p.text('#vault-count-text'),
          cats,
          favFirst: cards.slice(0, 2).every((c) => Boolean(c.querySelector('.vault-star.is-on'))),
          ghTone: gh ? gh.dataset.tone : '',
          ghHost: gh ? __p.text(gh.querySelector('.vault-host')) : '',
          serverSub: server ? __p.text(server.querySelector('.vault-sub')) : '',
          serverHasHost: Boolean(server && server.querySelector('.vault-host')),
        };
      })()`
    );
    const wantCats = { ALL: 5, FAV: 2, 工作系统: 1, 个人账号: 1, 邮箱: 1, 开发工具: 1, 服务器: 1, 其他: null };
    check('A 列表 5 张卡片，计数正确', listInfo.n === 5 && listInfo.count === '共 5 个账号', listInfo);
    check('A 分类按钮带数量，没有账号的分类不显示', JSON.stringify(listInfo.cats) === JSON.stringify(wantCats), listInfo.cats);
    check('A 星标账号排在最前', listInfo.favFirst === true);
    check('A 卡片：按分类配色，副标题是网址', listInfo.ghTone === 'dev' && listInfo.ghHost === 'github.com', listInfo);
    check('A 没填网址的卡片显示更新时间', listInfo.serverSub.startsWith('更新于 ') && !listInfo.serverHasHost, listInfo.serverSub);

    const search = await js(
      wc,
      `(() => {
        const out = {};
        __p.set('#vault-search', 'qq');
        out.qq = { n: __p.count('#vault-list .vault-card'), count: __p.text('#vault-count-text') };
        __p.set('#vault-search', '不存在的关键词');
        out.none = __p.text('#vault-list .vault-empty strong');
        __p.set('#vault-search', '');
        out.reset = __p.count('#vault-list .vault-card');
        return out;
      })()`
    );
    check(
      'A 搜索（命中、无结果、清空）',
      search.qq.n === 1 && search.qq.count === '筛选出 1 / 5 个账号' && search.none === '没有匹配的账号' && search.reset === 5,
      search
    );

    const filter = await js(
      wc,
      `(() => {
        const pick = (key) => {
          __p.click('#vault-cats [data-vault-cat="' + key + '"]');
          return { n: __p.count('#vault-list .vault-card'), on: document.querySelector('#vault-cats .vault-cat.is-on').dataset.vaultCat };
        };
        return { fav: pick('FAV'), server: pick('服务器'), all: pick('ALL') };
      })()`
    );
    check(
      'A 分类筛选（星标 / 服务器 / 全部）',
      filter.fav.n === 2 && filter.fav.on === 'FAV' && filter.server.n === 1 && filter.server.on === '服务器' && filter.all.n === 5,
      filter
    );

    const ghId = await dIdOf(wc, 'GitHub');
    const ghPwd = await js(wc, `(vaultEntries.find((e) => e.id === ${JSON.stringify(ghId)}) || {}).password || ''`);
    const reveal = await js(
      wc,
      `(() => {
        const card = () => document.querySelector('#vault-list [data-ve-id="' + CSS.escape(${JSON.stringify(ghId)}) + '"]');
        const pwdText = () => __p.text(card().querySelectorAll('.vault-field-val')[1]);
        const before = pwdText();
        card().querySelector('[data-ve-toggle]').click();
        const shown = pwdText();
        card().querySelector('[data-ve-toggle]').click();
        return { before, shown, after: pwdText() };
      })()`
    );
    check(
      'A 点眼睛显示密码，再点隐藏',
      reveal.before === '••••••••' && reveal.shown === ghPwd && reveal.after === '••••••••',
      { before: reveal.before, shownMatches: reveal.shown === ghPwd, after: reveal.after }
    );

    await js(wc, `document.getElementById('toast').textContent = ''; ${dCard(ghId, '[data-ve-copy-pwd]')}.click()`);
    const copyToast = await waitToast(wc, '#toast', '已复制');
    const copyDone = await js(wc, `${dCard(ghId, '[data-ve-copy-pwd]')}.classList.contains('is-done')`);
    check(
      'A 复制密码：交给主进程（20 秒后清空），按钮变成对勾',
      copied[copied.length - 1] === ghPwd && copyToast === '密码已复制，20 秒后自动清空剪贴板' && copyDone === true,
      { toast: copyToast, done: copyDone, copiedMatches: copied[copied.length - 1] === ghPwd }
    );
    await js(wc, `document.getElementById('toast').textContent = ''; ${dCard(ghId, '[data-ve-copy-user]')}.click()`);
    const copyUserToast = await waitToast(wc, '#toast', '已复制');
    check('A 复制账号', copied[copied.length - 1] === 'octo-probe' && copyUserToast === '账号已复制，20 秒后自动清空剪贴板', copyUserToast);

    await js(wc, `${dCard(ghId, '.vault-host')}.click()`);
    await waitFor(() => opened.length > 0, 2000);
    check('A 点网址交给系统浏览器（补全 https://）', opened[opened.length - 1] === 'https://github.com', opened);

    await sleep(2000);
    await shot(win, 'vault-d-list.png');
    await js(wc, "document.body.dataset.theme = 'dark'");
    await sleep(250);
    await shot(win, 'vault-d-list-dark.png');
    await js(wc, "document.body.dataset.theme = 'light'");

    const oaId = await dIdOf(wc, '公司 OA');
    await js(wc, `${dCard(oaId, '[data-ve-edit]')}.click()`);
    const editInfo = await waitFor(
      () =>
        js(
          wc,
          `__p.vis('#vault-entry-modal') ? {
            head: __p.text('#ve-modal-title'),
            title: document.getElementById('ve-title').value,
            cat: document.getElementById('ve-category').value,
            user: document.getElementById('ve-username').value,
            pwdKept: document.getElementById('ve-password').value === 'Oa#2026old',
            level: document.getElementById('ve-strength').dataset.level,
          } : null`
        ),
      3000
    );
    check(
      'A 编辑弹窗带出原有内容和密码强度',
      Boolean(editInfo && editInfo.head === '编辑账号' && editInfo.title === '公司 OA' && editInfo.cat === '工作系统' && editInfo.user === 'zhang.san' && editInfo.pwdKept && editInfo.level === '3'),
      editInfo
    );
    await js(wc, "__p.set('#ve-username', 'zhang.san01')");
    await sleep(200);
    await shot(win, 'vault-d-modal.png');
    await js(wc, "document.body.dataset.theme = 'dark'");
    await sleep(250);
    await shot(win, 'vault-d-modal-dark.png');
    await js(wc, "document.body.dataset.theme = 'light'");
    await js(wc, "document.getElementById('toast').textContent = ''; __p.submit('#vault-entry-form')");
    const editToast = await waitToast(wc, '#toast', '已更新');
    const oaAfter = await js(wc, `(() => { const e = vaultEntries.find((x) => x.id === ${JSON.stringify(oaId)}); return e ? { user: e.username, n: vaultEntries.length } : null; })()`);
    check('A 编辑保存', editToast === '已更新并重新加密' && Boolean(oaAfter && oaAfter.user === 'zhang.san01' && oaAfter.n === 5), { toast: editToast, oaAfter });

    await js(wc, "__p.click('#btn-vault-new')");
    await waitFor(() => js(wc, "__p.vis('#vault-entry-modal')"), 3000);
    await js(wc, "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await sleep(300);
    const esc = await js(wc, "({ modal: __p.vis('#vault-entry-modal'), unlocked: vaultStatus.unlocked })");
    check('A 弹窗里按 Esc 只关弹窗：工作台不收起、不上锁', esc.modal === false && esc.unlocked === true && win.isVisible(), { ...esc, visible: win.isVisible() });

    const musicId = await dIdOf(wc, '网易云音乐');
    await js(wc, `document.getElementById('toast').textContent = ''; ${dCard(musicId, '[data-ve-del]')}.click()`);
    const delToast = await waitToast(wc, '#toast', '已删除');
    const delInfo = await js(wc, "({ n: vaultEntries.length, cards: __p.count('#vault-list .vault-card'), confirm: window.__confirms[window.__confirms.length - 1] || '' })");
    check(
      'A 删除前确认，删除后重新加密',
      delToast === '已删除并重新加密' && delInfo.n === 4 && delInfo.cards === 4 && delInfo.confirm === '确定删除「网易云音乐」吗？删除后无法恢复。',
      { toast: delToast, ...delInfo }
    );

    const stampsBefore = await js(wc, 'JSON.stringify(vaultEntries.map((e) => [e.id, e.updatedAt]))');
    await js(wc, "__p.click('#btn-vault-lock')");
    const locked = await waitFor(() => js(wc, "__p.vis('#vault-lock-view') && !vaultStatus.unlocked"), 4000);
    const lockInfo = await js(
      wc,
      `({
        meta: __p.text('#vault-lock-meta'),
        entries: vaultEntries.length,
        listHtml: document.getElementById('vault-list').innerHTML.length,
        unlockedView: getComputedStyle(document.getElementById('vault-unlocked-view')).display,
        setupView: getComputedStyle(document.getElementById('vault-setup-view')).display,
        head: getComputedStyle(document.getElementById('vault-head-actions')).display,
      })`
    );
    check(
      'A 上锁：只剩解锁界面，页面里的明文清掉',
      locked === true && lockInfo.entries === 0 && lockInfo.listHtml === 0 && lockInfo.unlockedView === 'none' && lockInfo.setupView === 'none' && lockInfo.head === 'none',
      lockInfo
    );
    check(
      'A 解锁界面写明本机有几个账号、何时更新',
      /^本机已加密保存 4 个账号，更新于 \d{2}-\d{2} \d{2}:\d{2}。输入主密码解锁查看。$/.test(lockInfo.meta || ''),
      lockInfo.meta
    );
    await sleep(1900);
    await shot(win, 'vault-d-lock.png');

    await js(wc, "document.getElementById('toast').textContent = ''; __p.set('#vault-unlock-pwd', 'wrong-pass-1'); __p.submit('#vault-unlock-form')");
    const wrongToast = await waitToast(wc, '#toast', '主密码');
    const stillLocked = await js(wc, "__p.vis('#vault-lock-view') && !vaultStatus.unlocked && document.getElementById('vault-unlock-pwd').value === ''");
    check('A 主密码错了：提示并保持锁定', wrongToast === '主密码错误或密文已损坏' && stillLocked === true, wrongToast);
    await js(wc, `__p.set('#vault-unlock-pwd', ${JSON.stringify(MASTER)}); __p.submit('#vault-unlock-form')`);
    const reUnlocked = await waitFor(() => js(wc, "__p.vis('#vault-unlocked-view') && vaultStatus.unlocked && vaultEntries.length === 4"), 6000);
    check('A 主密码对了：解锁看到 4 个账号', reUnlocked === true);
    const stampsAfter = await js(wc, 'JSON.stringify(vaultEntries.map((e) => [e.id, e.updatedAt]))');
    check('A 上锁再解锁不改写各账号的更新时间', stampsAfter === stampsBefore, { before: stampsBefore, after: stampsAfter });

    /* ── B. 电脑端云同步 ── */
    // 还没登录时存一条便签：看板/工作台快照有内容才会上传（离线时存不会触发自动同步）
    const stateRes = await js(wc, `bridge.stateSave({ version: 1, todos: [], note: ${JSON.stringify(PROBE_NOTE)}, links: [], theme: 'light' })`);
    check('B 工作台便签存好', Boolean(stateRes && stateRes.ok), stateRes && stateRes.error);
    const cfg = await js(wc, `bridge.cloudSaveSupabase({ url: ${JSON.stringify(MOCK_URL)}, anonKey: ${JSON.stringify(ANON_KEY)} })`);
    const signIn = await js(wc, `bridge.cloudSignIn({ email: ${JSON.stringify(USER.email)}, password: ${JSON.stringify(LOGIN_PASS)} })`);
    check(
      'B 电脑端登录（模拟 Supabase）',
      Boolean(cfg && cfg.ok && signIn && signIn.ok && signIn.status && signIn.status.session && signIn.status.session.loggedIn),
      signIn && (signIn.error || (signIn.status && signIn.status.session))
    );

    await js(wc, 'bridge.cloudSavePrefs({ e2eeEnabled: true })');
    let mark = mock.log.length;
    const noPass = await desktopSync(wc, { direction: 'both' });
    const row1 = vaultRow();
    const push0 = mock.log.slice(mark).find((e) => e.method === 'POST' && e.scope === 'vault');
    check('B 开了端到端加密却没填口令：看板/工作台那份报错', Boolean(noPass && noPass.ok === false && /端到端加密/.test(noPass.error || '')), noPass && noPass.error);
    check(
      'B 同一次同步里密码本照样上传（4 个账号的密文）',
      Boolean(row1 && row1.payload && row1.payload.schema === 'saint-password-vault/v1' && row1.payload.entryCount === 4),
      noPass && noPass.details
    );
    check('B 上传请求是 JSON，服务端收下了', Boolean(push0 && /application\/json/.test(push0.contentType) && push0.status === 201), push0);
    const cloudText = row1 ? JSON.stringify(row1) : '';
    const leaked = ['zhang.san', 'Oa#2026old', 'octo-probe', 'Srv#Probe99', MASTER].filter((s) => cloudText.includes(s));
    check('B 云端只有密文：账号、密码、主密码都不在上传内容里', Boolean(row1) && leaked.length === 0, leaked);

    await js(wc, `bridge.cloudSavePrefs({ e2eeEnabled: true, e2eePassphrase: ${JSON.stringify(E2EE_PASS)} })`);
    const withPass = await desktopSync(wc, { direction: 'both' });
    const mainRow = mock.rows.snapshots.get(`${USER.id}|main`);
    check(
      'B 填了口令后整体同步成功，看板/工作台快照是加密的',
      Boolean(withPass && withPass.ok === true && mainRow && mainRow.payload && mainRow.payload.__e2ee === 2),
      withPass && (withPass.error || withPass.details)
    );
    const profileText = JSON.stringify(mock.rows.profiles.get(USER.id) || {});
    check('B 同步偏好里不带口令和密钥', !profileText.includes(E2EE_PASS) && !profileText.includes(ANON_KEY) && !profileText.includes(ACCESS_TOKEN));

    /* ── C. 手机端 ── */
    mobileWin = new BrowserWindow({
      width: 390,
      height: 844,
      useContentSize: true,
      x: 24,
      y: 24,
      show: true,
      autoHideMenuBar: true,
      title: '探针 · 手机端',
      webPreferences: { partition: 'probe-mobile', contextIsolation: true, sandbox: true },
    });
    const mwc = mobileWin.webContents;
    mwc.setWindowOpenHandler(({ url }) => {
      mobileOpened.push(url);
      return { action: 'deny' };
    });
    await mobileWin.loadURL(`${MOBILE_URL}/index.html`);
    const mBooted = await waitFor(() => js(mwc, "document.readyState === 'complete' && typeof switchTab === 'function'"), 10000);
    check('C 手机端页面加载', mBooted === true);
    const stubbed = await js(mwc, PAGE_HELPERS);
    check('C 手机端剪贴板换成了记录桩', stubbed === true, stubbed);

    await js(mwc, "switchTab('vault')");
    await sleep(200);
    const guide = await js(
      mwc,
      `({
        setup: __p.vis('#m-v-setup'),
        lock: __p.vis('#m-v-lock'),
        goCloud: __p.vis('#m-v-go-cloud'),
        pull: __p.vis('#m-v-pull-init'),
        tip: __p.text('#m-v-cloud-tip'),
        chips: __p.text('#m-v-status'),
      })`
    );
    check(
      'C 没登录：密码本页引导先去「云同步」登录',
      guide.setup && !guide.lock && guide.goCloud && !guide.pull && guide.tip.includes('先在「云同步」登录') && guide.chips.includes('云同步未登录'),
      guide
    );
    await shot(mobileWin, 'vault-m-guide.png');
    await js(mwc, "__p.click('#m-v-go-cloud')");
    const wentCloud = await js(mwc, 'activeTab');
    check('C 点引导按钮跳到「云同步」', wentCloud === 'cloud', wentCloud);

    await js(
      mwc,
      `(() => {
        __p.set('#m-sb-url', ${JSON.stringify(MOCK_URL)});
        __p.set('#m-sb-key', ${JSON.stringify(ANON_KEY)});
        __p.submit('#m-sb-form');
        return true;
      })()`
    );
    const sbSaved = await js(mwc, `cloud.supabaseUrl === ${JSON.stringify(MOCK_URL)} && cloud.anonKey === ${JSON.stringify(ANON_KEY)}`);
    check('C 保存 Supabase 连接', sbSaved === true);
    mark = mock.log.length;
    await js(
      mwc,
      `(() => {
        __p.set('#m-auth-email', ${JSON.stringify(USER.email)});
        __p.set('#m-auth-pass', ${JSON.stringify(LOGIN_PASS)});
        __p.submit('#m-auth-form');
        return true;
      })()`
    );
    const pulledEnv = await waitFor(() => js(mwc, "Boolean(localStorage.getItem('ha.mobile.vault.enc.v1'))"), 10000);
    check('C 登录后自动拉到电脑端的密码本', pulledEnv === true);
    const session = await js(mwc, '({ id: cloud.session ? cloud.session.user.id : null, mode: cloud.mode })');
    check('C 登录态里的用户 id 正确', session.id === USER.id && session.mode === 'online', session);
    const readLogs = () => js(mwc, "(cloud.logs || []).map((l) => l.level + ':' + l.message)");
    const mLogs = await waitFor(async () => {
      const list = await readLogs();
      return list.some((m) => m.includes('看板与工作台同步失败')) && list.some((m) => m.includes('密码本：已拉取云端密文')) ? list : null;
    }, 6000);
    check('C 看板那份解不开（手机没填加密口令）不影响拉密码本', Boolean(mLogs), mLogs || (await readLogs()));
    const mGet = mock.log.slice(mark).find((e) => e.method === 'GET' && e.scope === 'vault');
    check(
      'C 手机端按登录用户的 id 查询（跨域请求带 Origin）',
      Boolean(mGet && mGet.userId === USER.id && mGet.origin === MOBILE_URL && mGet.status === 200),
      mGet
    );

    await js(mwc, "switchTab('vault')");
    const mLock = await waitFor(
      () =>
        js(
          mwc,
          `__p.vis('#m-v-lock') ? {
            meta: __p.text('#m-v-lock-meta'),
            pull: __p.vis('#m-v-pull-lock'),
            setup: __p.vis('#m-v-setup'),
            chips: __p.text('#m-v-status'),
          } : null`
        ),
      3000
    );
    check(
      'C 锁定界面写明「本机 4 个加密账号」',
      Boolean(mLock && /^本机 4 个加密账号 · 更新于 /.test(mLock.meta) && mLock.pull && !mLock.setup && mLock.chips.includes('云同步已登录')),
      mLock
    );
    await sleep(2500);
    await shot(mobileWin, 'vault-m-lock.png');

    await js(mwc, "document.getElementById('m-toast').textContent = ''; __p.set('#m-v-unlock-pwd', 'wrong-pass-1'); __p.submit('#m-v-unlock-form')");
    const mWrong = await waitToast(mwc, '#m-toast', '主密码');
    check('C 主密码错了：提示「主密码不正确」', mWrong === '主密码不正确', mWrong);
    await js(mwc, `__p.set('#m-v-unlock-pwd', ${JSON.stringify(MASTER)}); __p.submit('#m-v-unlock-form')`);
    const mUnlocked = await waitFor(() => js(mwc, "__p.vis('#m-v-unlocked') && Array.isArray(mvEntries)"), 8000);
    const mList = await js(
      mwc,
      `(() => {
        const items = Array.from(document.querySelectorAll('#m-v-list .mv-item'));
        return {
          n: items.length,
          titles: items.map((i) => __p.text(i.querySelector('.mv-item-title strong'))).sort(),
          oaUser: (mvEntries.find((e) => e.title === '公司 OA') || {}).username,
          count: __p.text('#m-v-count'),
          cats: __p.text('#m-v-cats'),
          head: __p.vis('#m-v-btn-lock') && __p.vis('#m-v-btn-new'),
        };
      })()`
    );
    check(
      'C 用电脑端的主密码解锁，看到 4 个账号',
      mUnlocked === true && mList.n === 4 && JSON.stringify(mList.titles) === JSON.stringify(['GitHub', 'QQ 邮箱', '公司 OA', '阿里云服务器'].sort()),
      mList
    );
    check('C 电脑端改过的账号同步过来了', mList.oaUser === 'zhang.san01', mList.oaUser);
    await sleep(2500);
    await shot(mobileWin, 'vault-m-list.png');

    const mGhId = await js(mwc, "(mvEntries.find((e) => e.title === 'GitHub') || {}).id || ''");
    const mItem = (sel) => `document.querySelector('#m-v-list [data-mv-edit="' + CSS.escape(${JSON.stringify(mGhId)}) + '"]').closest('.mv-item').querySelector('${sel}')`;
    const mGhPwd = await js(mwc, `(mvEntries.find((e) => e.id === ${JSON.stringify(mGhId)}) || {}).password || ''`);
    check('C 手机端解出来的密码和电脑端一致', Boolean(mGhPwd) && mGhPwd === ghPwd);
    const mReveal = await js(
      mwc,
      `(() => {
        const item = () => document.querySelector('#m-v-list [data-mv-edit="' + CSS.escape(${JSON.stringify(mGhId)}) + '"]').closest('.mv-item');
        const pwdText = () => __p.text(item().querySelectorAll('.mv-field-val')[1]);
        const before = pwdText();
        item().querySelector('[data-mv-eye]').click();
        const shown = pwdText();
        item().querySelector('[data-mv-eye]').click();
        return { before, shown, after: pwdText() };
      })()`
    );
    check(
      'C 手机端点眼睛显示 / 隐藏密码',
      mReveal.before === '••••••••' && mReveal.shown === ghPwd && mReveal.after === '••••••••',
      { before: mReveal.before, shownMatches: mReveal.shown === ghPwd, after: mReveal.after }
    );
    await js(mwc, `document.getElementById('m-toast').textContent = ''; ${mItem('[data-mv-copy-pwd]')}.click()`);
    const mCopyToast = await waitToast(mwc, '#m-toast', '已复制');
    const mCopied = await js(mwc, 'window.__copied.slice()');
    check(
      'C 手机端复制密码（进了记录桩，没碰真实剪贴板）',
      mCopyToast === '密码已复制' && mCopied[mCopied.length - 1] === ghPwd,
      { toast: mCopyToast, count: mCopied.length }
    );
    await js(mwc, `${mItem('[data-open-url]')}.click()`);
    await waitFor(() => mobileOpened.length > 0, 2000);
    // Chromium 会把 window.open 的地址规范化成带结尾斜杠
    check('C 手机端「打开网址」补全 https://', /^https:\/\/github\.com\/?$/.test(mobileOpened[mobileOpened.length - 1] || ''), mobileOpened);

    const mOaId = await js(mwc, "(mvEntries.find((e) => e.title === '公司 OA') || {}).id || ''");
    await js(mwc, `document.querySelector('#m-v-list [data-mv-edit="' + CSS.escape(${JSON.stringify(mOaId)}) + '"]').click()`);
    const mEdit = await waitFor(
      () =>
        js(
          mwc,
          `__p.vis('#m-vault-modal') ? {
            head: __p.text('#m-ve-head'),
            pwdKept: document.getElementById('m-ve-pwd').value === 'Oa#2026old',
            cat: (document.querySelector('input[name="m-ve-cat"]:checked') || {}).value,
          } : null`
        ),
      3000
    );
    check('C 手机端编辑弹窗带出原有内容', Boolean(mEdit && mEdit.head === '编辑账号' && mEdit.pwdKept && mEdit.cat === '工作系统'), mEdit);
    await js(mwc, "__p.set('#m-ve-pwd', 'Oa#2026new')");
    await sleep(2500);
    await shot(mobileWin, 'vault-m-modal.png');
    mark = mock.log.length;
    await js(mwc, "document.getElementById('m-toast').textContent = ''; __p.submit('#m-ve-form')");
    const mEditToast = await waitToast(mwc, '#m-toast', '保存');
    check('C 手机端保存编辑', mEditToast === '已更新并加密保存', mEditToast);
    const push1 = await waitFor(
      () => mock.log.slice(mark).find((e) => e.method === 'POST' && e.scope === 'vault' && e.origin === MOBILE_URL && e.status === 201 && e.entryCount === 4),
      8000
    );
    check(
      'C 编辑后约 2 秒自动上传密文（JSON + return=minimal）',
      Boolean(push1 && /application\/json/.test(push1.contentType) && /return=minimal/.test(push1.prefer)),
      push1 || mock.log.slice(mark).filter((e) => e.method !== 'OPTIONS')
    );

    const mSrvId = await js(mwc, "(mvEntries.find((e) => e.title === '阿里云服务器') || {}).id || ''");
    mark = mock.log.length;
    await js(mwc, `document.getElementById('m-toast').textContent = ''; document.querySelector('#m-v-list [data-mv-del="' + CSS.escape(${JSON.stringify(mSrvId)}) + '"]').click()`);
    const mDelToast = await waitToast(mwc, '#m-toast', '删除');
    const mConfirm = await js(mwc, "window.__confirms[window.__confirms.length - 1] || ''");
    check('C 手机端删除前确认', mDelToast === '已删除' && mConfirm === '确定删除「阿里云服务器」吗？删除后无法恢复。', { toast: mDelToast, confirm: mConfirm });
    const push2 = await waitFor(
      () => mock.log.slice(mark).find((e) => e.method === 'POST' && e.scope === 'vault' && e.origin === MOBILE_URL && e.status === 201 && e.entryCount === 3),
      8000
    );
    const row2 = vaultRow();
    const mobileText = row2 ? JSON.stringify(row2) : '';
    check('C 删除后自动上传，云端剩 3 个账号', Boolean(push2 && row2 && row2.payload.entryCount === 3), push2);
    check('C 手机端上传的也只有密文', Boolean(row2) && !mobileText.includes('Oa#2026new') && !mobileText.includes(MASTER));

    await js(mwc, "applyTheme('dark')");
    await sleep(300);
    await shot(mobileWin, 'vault-m-dark.png');
    await js(mwc, "applyTheme('light')");

    await js(
      mwc,
      `(() => {
        const on = document.getElementById('m-e2ee-on');
        on.checked = true;
        on.dispatchEvent(new Event('change', { bubbles: true }));
        __p.set('#m-e2ee-pass', ${JSON.stringify(E2EE_PASS)});
        __p.submit('#m-e2ee-form');
        return true;
      })()`
    );
    const mE2ee = await js(mwc, `cloud.e2eeEnabled === true && cloud.e2eePassphrase === ${JSON.stringify(E2EE_PASS)}`);
    check('C 手机端填上和电脑端相同的加密口令', mE2ee === true);

    /* ── D. 电脑端「从云端拉取」 ── */
    await js(wc, "__p.click('#btn-vault-lock')");
    await waitFor(() => js(wc, "__p.vis('#vault-lock-view')"), 4000);
    mark = mock.log.length;
    await js(wc, "document.getElementById('toast').textContent = ''; __p.click('#btn-vault-pull-cloud')");
    const dPullToast = await waitToast(wc, '#toast', '拉取', 10000);
    const dPullLog = mock.log.slice(mark).filter((e) => e.method !== 'OPTIONS');
    check('D 电脑端「从云端拉取」拿到手机端改过的密码本', dPullToast === '已拉取云端密码本，输入主密码解锁', dPullToast);
    check(
      'D 只拉密码本，不碰看板/工作台快照',
      dPullLog.length > 0 && dPullLog.every((e) => e.method === 'GET' && e.scope === 'vault'),
      dPullLog.map((e) => `${e.method} ${e.path} ${e.scope}`)
    );
    const dMeta = await js(wc, "__p.text('#vault-lock-meta')");
    check('D 解锁界面更新成 3 个账号', /^本机已加密保存 3 个账号/.test(dMeta || ''), dMeta);
    await js(wc, `__p.set('#vault-unlock-pwd', ${JSON.stringify(MASTER)}); __p.submit('#vault-unlock-form')`);
    const dUnlocked = await waitFor(() => js(wc, "__p.vis('#vault-unlocked-view') && vaultStatus.unlocked"), 6000);
    const dEntries = await js(wc, "vaultEntries.map((e) => ({ title: e.title, pwdNew: e.password === 'Oa#2026new' }))");
    check(
      'D 电脑端解得开手机端加密的密文（3 个账号，OA 是新密码）',
      dUnlocked === true && dEntries.length === 3 && !dEntries.some((e) => e.title === '阿里云服务器') && dEntries.some((e) => e.title === '公司 OA' && e.pwdNew),
      dEntries
    );
    let backups = [];
    try {
      backups = fs.readdirSync(path.join(app.getPath('userData'), 'sync-conflicts')).filter((n) => n.startsWith('vault-before-cloud-pull-'));
    } catch (_) {}
    check('D 覆盖本机密文前留了备份', backups.length >= 1, backups);

    /* ── E. 改主密码后的冲突处理 ── */
    const oldSalt = (vaultRow() || { payload: {} }).payload.salt;
    await js(wc, "__p.click('#btn-vault-passwd')");
    await waitFor(() => js(wc, "__p.vis('#vault-passwd-modal')"), 3000);
    await js(
      wc,
      `(() => {
        __p.set('#vp-old', ${JSON.stringify(MASTER)});
        __p.set('#vp-new', ${JSON.stringify(MASTER_NEW)});
        __p.set('#vp-new2', ${JSON.stringify(MASTER_NEW)});
        return true;
      })()`
    );
    const vpInfo = await js(
      wc,
      `(() => {
        const m = document.getElementById('vault-passwd-modal');
        const b = m.querySelector('.vault-modal-box').getBoundingClientRect();
        return {
          position: getComputedStyle(m).position,
          inView: b.left >= 0 && b.top >= 0 && b.right <= innerWidth && b.bottom <= innerHeight,
          level: document.getElementById('vp-strength').dataset.level,
        };
      })()`
    );
    check('E 改主密码弹窗显示出来，新密码有强度条', vpInfo.position === 'fixed' && vpInfo.inView && vpInfo.level === '4', vpInfo);
    await sleep(200);
    await shot(win, 'vault-d-passwd.png');
    mark = mock.log.length;
    await js(wc, "document.getElementById('toast').textContent = ''; __p.submit('#vault-passwd-form')");
    const vpToast = await waitToast(wc, '#toast', '主密码', 8000);
    const vpClosed = await js(wc, "!__p.vis('#vault-passwd-modal')");
    check('E 电脑端改主密码', vpToast === '主密码已修改，全部账号已重新加密' && vpClosed === true, vpToast);
    const dPush = await waitFor(
      () => mock.log.slice(mark).find((e) => e.method === 'POST' && e.scope === 'vault' && !e.origin && e.status === 201),
      12000
    );
    const newSalt = (vaultRow() || { payload: {} }).payload.salt;
    check('E 改完约 2 秒自动把新密文推上云', Boolean(dPush) && Boolean(newSalt) && newSalt !== oldSalt, { pushed: Boolean(dPush), saltChanged: newSalt !== oldSalt });

    await js(mwc, "switchTab('cloud')");
    await js(mwc, "document.getElementById('m-toast').textContent = ''; __p.click('#m-btn-sync-both')");
    const conflictToast = await waitToast(mwc, '#m-toast', '主密码不同', 10000);
    const mConflict = await js(mwc, 'mvConflict');
    check('E 手机端同步：提示主密码不同，暂停自动同步', conflictToast === MV_CONFLICT_MSG && mConflict === true, conflictToast);
    const mNote = await js(mwc, 'wbState.note');
    check('E 同一次同步里，看板/工作台快照用相同口令解开了', mNote === PROBE_NOTE, mNote);
    await js(mwc, "switchTab('vault')");
    await sleep(200);
    const banner = await js(mwc, "({ alert: __p.vis('#m-v-alert'), btn: __p.text('#m-v-alert-btn'), text: __p.text('#m-v-alert') })");
    check('E 密码本页顶部出现「以云端为准」', banner.alert === true && banner.btn === '以云端为准', banner);
    await sleep(2500);
    await shot(mobileWin, 'vault-m-conflict.png');

    await js(mwc, "document.getElementById('m-toast').textContent = ''; __p.click('#m-v-alert-btn')");
    const adoptToast = await waitToast(mwc, '#m-toast', '拉取', 10000);
    const adopted = await js(
      mwc,
      `(() => {
        const bak = JSON.parse(localStorage.getItem('ha.mobile.vault.enc.v1.bak') || 'null');
        const cur = JSON.parse(localStorage.getItem('ha.mobile.vault.enc.v1') || 'null');
        return {
          lock: __p.vis('#m-v-lock'),
          alert: __p.vis('#m-v-alert'),
          conflict: mvConflict,
          bakCount: bak && bak.envelope ? bak.envelope.entryCount : null,
          bakSalt: bak && bak.envelope ? bak.envelope.salt : null,
          curSalt: cur ? cur.salt : null,
          confirm: window.__confirms[window.__confirms.length - 1] || '',
        };
      })()`
    );
    check(
      'E「以云端为准」先确认，再换成云端密文并上锁',
      adoptToast === '已拉取云端密码本，用电脑端的主密码解锁' &&
        adopted.lock === true &&
        adopted.alert === false &&
        adopted.conflict === false &&
        adopted.confirm.includes('云端这本密码本的主密码和手机上的不同'),
      { toast: adoptToast, lock: adopted.lock, alert: adopted.alert, conflict: adopted.conflict }
    );
    check(
      'E 手机上原来那本留了加密备份',
      adopted.bakCount === 3 && adopted.bakSalt === oldSalt && adopted.curSalt === newSalt,
      { bakCount: adopted.bakCount, bakIsOld: adopted.bakSalt === oldSalt, curIsNew: adopted.curSalt === newSalt }
    );

    await js(mwc, `document.getElementById('m-toast').textContent = ''; __p.set('#m-v-unlock-pwd', ${JSON.stringify(MASTER)}); __p.submit('#m-v-unlock-form')`);
    const oldPwdToast = await waitToast(mwc, '#m-toast', '主密码');
    check('E 旧主密码解不开新密文', oldPwdToast === '主密码不正确', oldPwdToast);
    await js(mwc, `__p.set('#m-v-unlock-pwd', ${JSON.stringify(MASTER_NEW)}); __p.submit('#m-v-unlock-form')`);
    const newUnlocked = await waitFor(() => js(mwc, "__p.vis('#m-v-unlocked') && Array.isArray(mvEntries) ? mvEntries.length : 0"), 8000);
    check('E 用电脑端的新主密码解锁，3 个账号都在', newUnlocked === 3, newUnlocked);
    await sleep(2500);
    await shot(mobileWin, 'vault-m-after.png');
  } catch (err) {
    check('探针本身没出异常', false, err && err.stack ? err.stack.split('\n').slice(0, 4).join(' | ') : String(err));
  } finally {
    const failed = writeReport();
    console.log(`\n  ${results.length - failed} passed, ${failed} failed`);
    try {
      if (mobileWin && !mobileWin.isDestroyed()) mobileWin.destroy();
    } catch (_) {}
    try {
      if (wb) wb.destroy();
    } catch (_) {}
    try {
      if (mock) mock.server.close();
      if (stat) stat.server.close();
    } catch (_) {}
    app.exit(failed ? 1 : 0);
  }
});
