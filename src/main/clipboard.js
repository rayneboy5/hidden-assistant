'use strict';

/**
 * 剪贴板监听（T12）
 *
 * 边界：
 *   - 只读剪贴板，绝不写入
 *   - 不判断内容该不该被粘贴，只如实上报「有没有、多长、开头什么样」
 *   - 面板不可见时必须 stop()：常驻后台读剪贴板是隐私问题，也没必要
 *
 * 为什么是轮询：Electron 在 Windows 上不提供剪贴板变更事件。
 * 1.2s 的间隔是「够快」和「不打扰」的折中，实测读一次 <1ms。
 */

const { clipboard } = require('electron');
const { stripHtml } = require('./html-text');

/** 单次可粘贴上限：再长的内容塞进输入框只会让页面卡住 */
const MAX_LEN = 20000;
/** 预览长度：面板按钮的 tooltip 用 */
const PREVIEW_LEN = 60;

/**
 * 内容指纹。
 * 用「长度 + 首尾片段」而不是完整字符串比较：
 * 剪贴板可能是几万字的文档，每 1.2s 全量比较是浪费。
 */
function fingerprint(text) {
  if (!text) return '';
  return `${text.length}\u0000${text.slice(0, 40)}\u0000${text.slice(-40)}`;
}

function createClipboardWatcher(options = {}) {
  const onState = options.onState || (() => {});
  const intervalMs = Math.max(400, options.intervalMs || 1200);

  let timer = null;
  let lastSig = '';
  let consumedSig = '';
  let state = { available: false, preview: '', length: 0, truncated: false, image: false };

  function readText() {
    try {
      let text = clipboard.readText();
      if (!text) {
        // 纯文本读不到时退一步从 HTML 里抠：Excel / PDF / 网页富文本常见这种剪贴板
        const html = clipboard.readHTML();
        if (html) text = stripHtml(html);
      }
      if (!text) return '';
      // 统一换行：Windows 是 CRLF，塞进网页后可能产生多余空行
      text = text.replace(/\r\n/g, '\n');
      return text;
    } catch (_) {
      return '';
    }
  }

  /** 剪贴板里只有图（截图/图片复制）时给个准确原因，而不是让按钮静默消失 */
  function hasImage() {
    try {
      return !clipboard.readImage().isEmpty();
    } catch (_) {
      return false;
    }
  }

  function publish(next) {
    state = next;
    onState({ ...state });
  }

  function tick() {
    const text = readText();
    const sig = fingerprint(text);

    if (!text) {
      // 没有文字也要把「是图片 / 什么都没有」报上去：
      // 按钮据此显示灰色不可用并给出准确原因，而不是干脆消失让用户以为功能坏了。
      const image = hasImage();
      if (state.available || state.image !== image) {
        publish({ available: false, preview: '', length: 0, truncated: false, image });
      }
      lastSig = '';
      return;
    }

    if (sig === lastSig) return; // 内容没变
    lastSig = sig;

    // 刚被粘过的那一条不再提示；等用户复制了新东西（sig 变了）才重新亮起
    if (sig === consumedSig) {
      if (state.available || state.image) {
        publish({ available: false, preview: '', length: 0, truncated: false, image: false });
      }
      return;
    }

    const normalized = text.replace(/\s+/g, ' ').trim();
    publish({
      available: true,
      preview: normalized.slice(0, PREVIEW_LEN) + (normalized.length > PREVIEW_LEN ? '…' : ''),
      length: text.length,
      truncated: text.length > MAX_LEN,
      image: false,
    });
  }

  function start() {
    if (timer) return;
    tick(); // 立刻反映当前状态，不等第一个周期
    timer = setInterval(tick, intervalMs);
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    // 收起面板后清空提示状态：下次展开时重新检测，而不是沿用旧内容
    if (state.available || state.image) {
      publish({ available: false, preview: '', length: 0, truncated: false, image: false });
    }
    lastSig = '';
  }

  /**
   * 取出待粘贴文本。
   * 这里重新读一次剪贴板而不是用缓存 —— 提示出现后用户可能又换了一次复制内容，
   * 此时应当粘贴「他现在剪贴板里的」，而不是「提示弹出来那一刻的」。
   */
  function take() {
    const raw = readText();
    if (!raw) return { ok: false, reason: 'empty', image: hasImage() };
    consumedSig = fingerprint(raw);
    const text = raw.length > MAX_LEN ? raw.slice(0, MAX_LEN) : raw;
    publish({ available: false, preview: '', length: 0, truncated: false, image: false });
    lastSig = consumedSig;
    return { ok: true, text, truncated: raw.length > MAX_LEN };
  }

  function isRunning() {
    return Boolean(timer);
  }

  return { start, stop, take, isRunning, getState: () => ({ ...state }) };
}

module.exports = { createClipboardWatcher, MAX_LEN, fingerprint, stripHtml };
