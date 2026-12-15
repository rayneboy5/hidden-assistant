'use strict';

/**
 * 把参数写进系统剪贴板（验收辅助工具）
 * 用法：electron scripts/set-clipboard.js "要复制的文本"
 */

const { app, clipboard } = require('electron');

app.whenReady().then(() => {
  const text = process.argv[2] || '';
  clipboard.writeText(text);
  console.log(`clipboard <- ${JSON.stringify(text.slice(0, 60))} (${text.length} chars)`);
  app.exit(0);
});
