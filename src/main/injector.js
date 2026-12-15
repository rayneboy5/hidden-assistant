'use strict';

/**
 * 网页面板注入器（T13）
 *
 * 这个函数会被序列化后丢进 chat.deepseek.com 的页面上下文执行，
 * 所以**不能引用外部任何变量**，只能靠入参和 DOM。
 *
 * 三个必须考虑的现实：
 *   1. React 受控组件直接改 .value 不会触发 onChange，必须走原生 setter + input 事件
 *   2. 登录页的「验证码」框要整体替换，聊天框要追加在末尾 —— 两种行为相反
 *   3. 未登录时页面上根本没有聊天框，选择器必须有兜底梯度
 */

function injectClipboardText(text) {
  const result = { ok: false, target: null, mode: null, error: null, before: '', after: '' };

  const isVisible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) return false;
    const st = window.getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && st.opacity !== '0' && Number(st.opacity) > 0.05;
  };

  const isEditable = (el) => {
    if (!el || !el.tagName) return false;
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return !el.disabled && !el.readOnly;
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      if (['hidden', 'checkbox', 'radio', 'submit', 'button', 'file', 'range', 'color'].includes(t)) return false;
      return !el.disabled && !el.readOnly;
    }
    if (el.isContentEditable) return true;
    return false;
  };

  const kindOf = (el) => {
    if (el.tagName === 'TEXTAREA') return 'textarea';
    if (el.tagName === 'INPUT') return 'input';
    if (el.isContentEditable) return 'contenteditable';
    return 'unknown';
  };

  /** 选择目标：聚焦的 > 面积最大的多行框 > 第一个可用单行框 */
  const pick = () => {
    const active = document.activeElement;
    if (active && active !== document.body && isEditable(active) && isVisible(active)) {
      return active;
    }

    const multi = Array.from(
      document.querySelectorAll('textarea, [contenteditable="true"]')
    ).filter((e) => isEditable(e) && isVisible(e));
    // 聊天框通常远大于搜索框，按面积排序能自然选中它
    multi.sort(
      (a, b) => b.offsetWidth * b.offsetHeight - a.offsetWidth * a.offsetHeight
    );
    if (multi.length) return multi[0];

    const single = Array.from(document.querySelectorAll('input')).filter(
      (e) => isEditable(e) && isVisible(e)
    );
    if (single.length) return single[0];

    return null;
  };

  /** 绕过 React 的值拦截：必须调用原型上的原生 setter */
  const setNativeValue = (el, value) => {
    const proto =
      el.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : el.tagName === 'INPUT'
        ? window.HTMLInputElement.prototype
        : null;
    if (!proto) return false;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (!desc || !desc.set) return false;
    desc.set.call(el, value);
    return true;
  };

  const el = pick();
  if (!el) {
    result.error = 'NO_INPUT';
    return result;
  }

  result.target = kindOf(el);
  result.before = (el.value !== undefined ? el.value : el.textContent || '').slice(0, 40);

  try {
    el.focus();
  } catch (_) {}

  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    const existing = el.value || '';
    const isSingleLine = el.tagName === 'INPUT';

    // 空框：直接插。单行框有内容：整体替换（验证码/手机号场景）。
    // 多行框有内容：追加到末尾并换行（聊天场景）。
    if (!existing) {
      result.mode = 'insert';
      try {
        el.setSelectionRange(0, 0);
      } catch (_) {}
    } else if (isSingleLine) {
      result.mode = 'replace';
      try {
        el.select();
      } catch (_) {}
    } else {
      result.mode = 'append';
      try {
        el.setSelectionRange(existing.length, existing.length);
      } catch (_) {}
    }

    let inserted = false;
    try {
      inserted = document.execCommand('insertText', false, text);
    } catch (_) {
      inserted = false;
    }

    // 判据不是「execCommand 返回 true」，也不是「值变了」，而是「值里真的有这段文字」。
    // 中文输入法处于组合态时，execCommand 会返回 true 却只塞进去零星几个字符
    // （实测只进了 2 个字），这种情况下必须用原生 setter 补一次完整写入。
    if (!inserted || (el.value || '').indexOf(text) === -1) {
      const next =
        result.mode === 'append'
          ? existing + (existing.endsWith('\n') ? '' : '\n') + text
          : text;
      if (setNativeValue(el, next)) {
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        result.mode = result.mode + '+native';
      }
    }
  } else {
    result.mode = 'contenteditable';
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false); // 光标移到内容末尾
    sel.removeAllRanges();
    sel.addRange(range);

    let inserted = false;
    try {
      inserted = document.execCommand('insertText', false, text);
    } catch (_) {
      inserted = false;
    }

    if (!inserted || String(el.textContent || '').indexOf(text) === -1) {
      // 兜底：直接写入文本节点。会丢富文本结构，但至少内容进去了，
      // 且多数编辑器的 MutationObserver 能感知到并回写自己的 model。
      el.textContent = (el.textContent || '') + text;
      try {
        el.dispatchEvent(
          new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' })
        );
      } catch (_) {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      result.mode = 'contenteditable+text';
    }
  }

  const full = el.value !== undefined ? String(el.value) : String(el.textContent || '');
  result.after = full.slice(0, 40);

  // 成功判据：全文里真的包含这段文字。
  // 只比「变了没有」不够 —— 中文输入法组合态下 execCommand 会只塞进去几个字符，
  // 值确实变了，但内容是错的。比较时忽略空白，避免富文本把换行渲染成 <div> 后误判。
  const squash = (v) => String(v).replace(/\s+/g, '');
  result.ok = squash(full).indexOf(squash(text)) !== -1;

  return result;
}

/** 序列化成可在页面里执行的表达式 */
function buildInjectionExpression(text) {
  return `(${injectClipboardText.toString()})(${JSON.stringify(String(text))})`;
}

module.exports = { injectClipboardText, buildInjectionExpression };
