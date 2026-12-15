'use strict';

/**
 * 外壳（T6 / T12 / T15）
 *
 * 同一份脚本服务两种形态：
 *   mode=panel —— 悬浮球旁的 420×680 小对话
 *   mode=main  —— 主窗口（系统标题栏隐藏，自带四角缩放）
 *
 * 只负责工具条交互与状态显示。DeepSeek 网页本身由主进程的 WebContentsView 承载。
 * 剪贴板按钮也遵守这条边界：壳层只发「请把剪贴板填进去」这个指令，
 * 真正读剪贴板和写 DOM 都在主进程，网页内容从不经过壳层（design.md ADR-4）。
 */

const api = window.deepseekPanel;

const MODE = new URLSearchParams(location.search).get('mode') === 'main' ? 'main' : 'panel';
document.body.classList.add(`mode-${MODE}`);

// 额头配色跟网页主题走：浅色网页配浅色工具条，深色网页配深色工具条。
// 具体色值都在 panel.css 的 CSS 变量里，这里只切一个 class。
api.onTheme((dark) => {
  document.body.classList.toggle('theme-dark', Boolean(dark));
});

/* ---------------- AI 站点（FR-21） ---------------- */

const siteBtn = document.getElementById('site-btn');
const siteName = document.getElementById('site-name');

/** 当前站点信息由主进程推过来，壳层不自己记 */
let currentSite = null;
const siteLabel = () => (currentSite && currentSite.label) || 'AI';

/** 最近一次状态：站点信息晚到时可以照着它重渲染一遍文案 */
let lastStatusPayload = { status: 'loading', message: '' };

api.onSite((payload) => {
  if (!payload || !payload.id) return;
  currentSite = payload;
  siteName.textContent = payload.label;
  document.documentElement.style.setProperty('--site-accent', payload.accent || '#4d6bfe');
  siteBtn.title = `当前：${payload.label} · 点击切换 AI`;
  document.title = payload.label;

  // 首帧的「正在连接 AI」是在拿到站点名之前画的，这里补一次，
  // 免得切到豆包后还写着「正在连接 AI」这种半截话
  setStatus(lastStatusPayload.status, lastStatusPayload.message);
});

siteBtn.addEventListener('click', () => api.pickSite());

/* ---------------- 角落拖出：从圆点胀开 ---------------- */

/**
 * 主进程只推进度，形状全部由 CSS 的 clip-path 圆来画。
 *
 * 为什么不挪窗口：原生 WebContentsView 无法被 DOM 裁切，横着挪窗口就是「被拉出来」；
 * 窗口停在落点、让壳层从角上长出一个圆，才是用户说的「从一个圆点展开」。
 * 圆点半径兜底 MIN_REVEAL_R —— 进度为 0 时也要看得见那一小颗，
 * 否则整段时间里窗口是空的，像没反应。
 */
const MIN_REVEAL_R = 7;
const revealStyle = document.documentElement.style;
let revealing = false;

api.onReveal((payload) => {
  const p = Math.max(0, Math.min(1, Number(payload.progress) || 0));

  if (!payload.active) {
    if (revealing) {
      revealing = false;
      document.body.classList.remove('revealing');
    }
    return;
  }

  const maxR = Number(payload.maxRadius) || 0;
  const origin = payload.origin || { x: 0, y: 0 };
  if (!revealing) {
    revealing = true;
    document.body.classList.add('revealing');
  }

  revealStyle.setProperty('--rv-r', `${Math.max(MIN_REVEAL_R, maxR * p).toFixed(2)}px`);
  revealStyle.setProperty('--rv-x', `${origin.x}px`);
  revealStyle.setProperty('--rv-y', `${origin.y}px`);
  revealStyle.setProperty('--rv-t', p.toFixed(3));

  // 圆点自己那点尺寸：只在前 30% 里有戏，长到 72px 封顶后就该消失
  const orb = Math.min(72, Math.max(MIN_REVEAL_R * 2, maxR * p * 1.15));
  revealStyle.setProperty('--rv-orb', `${orb.toFixed(1)}px`);
  revealStyle.setProperty('--rv-orb-o', String(Math.max(0, 1 - p / 0.3)));
});

const dot = document.querySelector('.dot');
const hint = document.getElementById('hint');
const overlay = document.getElementById('overlay');
const overlayTitle = document.getElementById('overlay-title');
const overlayDesc = document.getElementById('overlay-desc');
const btnRetry = document.getElementById('btn-retry');
const btnClip = document.getElementById('btn-clip');
const btnMain = document.getElementById('btn-main');
const btnPin = document.getElementById('btn-pin');
const btnHide = document.getElementById('btn-hide');

let hintTimer = null;

/** 临时提示：抢在状态提示之上显示几秒，然后自动消失 */
function flashHint(text, ms = 2800) {
  if (hintTimer) clearTimeout(hintTimer);
  hint.textContent = text;
  hintTimer = setTimeout(() => {
    hint.textContent = '';
    hintTimer = null;
  }, ms);
}

function setStatus(status, message) {
  dot.classList.remove('busy', 'error');

  if (status === 'loading') {
    dot.classList.add('busy');
    // 开机自启时可能在「等网络」：这时让用户知道是没网，而不是我们卡了
    const waiting = Boolean(message);
    hint.textContent = waiting ? message : '连接中…';
    overlay.hidden = false;
    overlayTitle.textContent = waiting ? message : '加载中…';
    overlayDesc.textContent = waiting
      ? '检测到网络后再加载，避免把登录态清掉'
      : `正在连接 ${siteLabel()}`;
    btnRetry.hidden = true;
  } else if (status === 'ready') {
    hint.textContent = '';
    overlay.hidden = true;
    btnRetry.hidden = true;
  } else if (status === 'error') {
    dot.classList.add('error');
    hint.textContent = '连接失败';
    overlay.hidden = false;
    overlayTitle.textContent = `连不上 ${siteLabel()}`;
    overlayDesc.textContent = message || '请检查网络后重试。若身处需要代理的网络环境，请先确保系统代理可用。';
    btnRetry.hidden = false;
  }
}

document.getElementById('btn-reload').addEventListener('click', () => api.reload());
// 置顶开关：主进程改完会回推真实状态，界面只负责发请求 + 显示结果
btnPin.addEventListener('click', () => api.togglePin());
btnHide.addEventListener('click', () => api.hide());
btnRetry.addEventListener('click', () => api.retry());

// 剪贴板：把剪贴板里的文字填进页面输入框。
// ⚠️ 这里曾经漏过绑定：按钮画出来了、preload 也暴露了 pasteClipboard，
//    但没人接 click —— 用户点下去毫无反应，表现为「剪贴板功能不能用」。
btnClip.addEventListener('click', () => {
  btnClip.classList.add('busy');
  api.pasteClipboard();
});

api.onPin((payload) => {
  const on = Boolean(payload && payload.onTop);
  btnPin.setAttribute('aria-pressed', on ? 'true' : 'false');
  btnPin.title = on ? '已置顶，点击取消' : '置顶：让窗口始终浮在其他程序前面';
});

// 「在主窗口打开」：主进程把同一个网页视图移交给主窗口，页面状态不重载
if (btnMain) btnMain.addEventListener('click', () => api.openMain());

if (MODE === 'main') btnHide.title = '收起到悬浮球 (Esc)';

/* ---------- 剪贴板状态 ---------- */

api.onClipboard((payload) => {
  if (!payload) return;
  const ready = Boolean(payload.available);

  // 按钮始终显示：以前「没检测到文字就整个隐藏」，用户会以为这个功能根本不存在 /
  // 坏了，也拿不到任何解释。现在改成常驻 + 灰态，点一下会明确告诉你原因。
  btnClip.hidden = false;
  btnClip.classList.toggle('ready', ready);
  btnClip.classList.toggle('muted', !ready);

  if (ready) {
    btnClip.classList.remove('busy');
    btnClip.title = `填入剪贴板（${payload.length} 字）\n${payload.preview}`;
  } else if (payload.image) {
    btnClip.title = '剪贴板里是图片，目前只能填入文字';
  } else {
    btnClip.title = '剪贴板里没有文本（先复制一段文字）';
  }
});

api.onPasteResult((payload) => {
  btnClip.classList.remove('busy');
  const res = payload || {};

  if (res.ok) {
    // 翻译只填不发：必须说清楚「还差你按一下回车」，否则用户会以为没反应
    if (res.translated) {
      flashHint(`已填入翻译指令（${res.length} 字），按回车发送`, 5000);
      return;
    }
    const note = res.mode && res.mode.indexOf('contenteditable') === 0 ? '已填入输入框' : '已填入';
    flashHint(`${note}（${res.length} 字）`);
    return;
  }

  if (res.error === 'NO_INPUT') {
    flashHint(res.signIn ? `请先登录 ${siteLabel()}` : '页面上没找到可输入的位置');
  } else if (res.error === 'CLIPBOARD_EMPTY') {
    flashHint(res.image ? '剪贴板里是图片，暂时只能填入文字' : '剪贴板里没有文本');
  } else if (res.error === 'NO_PANEL') {
    flashHint('面板未就绪');
  } else {
    flashHint('填入失败，请重试');
  }
});

// Esc 收起面板（FR-2.5）
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    api.hide();
  }
});

api.onStatus((payload) => {
  lastStatusPayload = payload || { status: 'loading', message: '' };
  setStatus(lastStatusPayload.status, lastStatusPayload.message);
});

// 首次挂载时先显示加载态，等主进程回报真实状态
setStatus('loading');
