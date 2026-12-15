'use strict';

/**
 * HTML → 纯文本（剪贴板兜底用）
 *
 * 为什么单独一个文件：它不依赖 Electron，可以被纯 Node 单测覆盖。
 * 剪贴板模块本身 require('electron')，在 node 里跑不起来。
 */

/**
 * 有些来源（Excel 单元格、部分 PDF 阅读器、网页富文本）往剪贴板里只写 text/html，
 * 不写 text/plain。此时 clipboard.readText() 返回空串，面板的「填入剪贴板」按钮
 * 就永远不亮 —— 用户看到的是「剪贴板功能坏了」。
 */
function stripHtml(html) {
  if (!html) return '';
  return String(html)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

module.exports = { stripHtml };
