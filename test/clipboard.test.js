'use strict';

/**
 * 剪贴板文本提取：shape.js 的邻居，纯函数，不依赖 Electron。
 *
 * 背景（2026-11-17 用户反馈「剪贴板不能用」）：
 *   1. 有些来源只往剪贴板写 text/html、不写 text/plain → readText() 返回空，
 *      面板按钮不亮。这里覆盖 HTML 兜底的转换规则。
 *   2. 渲染层漏了 click 绑定（已在 panel.js 补上 + AC-61 守住）。
 */

const { test, summary } = require('./harness');
const { stripHtml } = require('../src/main/html-text');

console.log('\n[clipboard.test]');

test('去标签后保留文字', () => {
  const out = stripHtml('<b>你好</b>，<i>世界</i>');
  if (out !== '你好，世界') throw new Error(`实际: ${JSON.stringify(out)}`);
});

test('块级标签与 <br> 换成换行', () => {
  const out = stripHtml('<p>第一行</p><p>第二行</p>a<br>b');
  const want = '第一行\n第二行\na\nb';
  if (out !== want) throw new Error(`实际: ${JSON.stringify(out)}`);
});

test('实体解码（&nbsp; &amp; &lt; &gt; &quot; &#39;）', () => {
  const out = stripHtml('a&nbsp;b &amp; c &lt;d&gt; &quot;e&quot; &#39;f&#39;');
  if (out !== 'a b & c <d> "e" \'f\'') throw new Error(`实际: ${JSON.stringify(out)}`);
});

test('script / style 整段丢掉，不留脚本内容', () => {
  const out = stripHtml('<style>.a{color:red}</style><script>alert(1)</script><div>正文</div>');
  if (out !== '正文') throw new Error(`实际: ${JSON.stringify(out)}`);
});

test('空输入返回空串，不抛异常', () => {
  if (stripHtml('') !== '') throw new Error('空串处理异常');
  if (stripHtml(null) !== '') throw new Error('null 处理异常');
});

test('Excel 复制出来的表格 HTML 能取到单元格文字', () => {
  const html =
    '<table><tr><td>物料号</td><td>批次</td></tr><tr><td>P-001</td><td>B2026</td></tr></table>';
  const out = stripHtml(html);
  if (out.indexOf('物料号') === -1 || out.indexOf('B2026') === -1) {
    throw new Error(`实际: ${JSON.stringify(out)}`);
  }
});

test('连续空行收敛，不会给输入框塞一堆空行', () => {
  const out = stripHtml('<div>a</div><div></div><div></div><div>b</div>');
  if (out.indexOf('\n\n\n') !== -1) throw new Error(`空行未收敛: ${JSON.stringify(out)}`);
});

summary();
