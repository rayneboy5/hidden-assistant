'use strict';

/**
 * 启动器
 *
 * 为什么需要它：某些宿主环境（例如 WorkBuddy、部分 IDE 的集成终端）会预置
 *   ELECTRON_RUN_AS_NODE=1
 * 这会让 Electron 退化成纯 Node 解释器 —— 进程正常退出、无任何报错，但窗口永远不出现。
 * 在这里显式剔除该变量，再拉起真正的 Electron。
 */

const { spawn } = require('child_process');

const electronBinary = require('electron'); // 在普通 Node 下这是可执行文件路径字符串

if (typeof electronBinary !== 'string') {
  console.error('[launch] 无法定位 Electron 可执行文件，请先执行 npm install');
  process.exit(1);
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const args = ['.', ...process.argv.slice(2)];

const child = spawn(electronBinary, args, {
  cwd: process.cwd(),
  env,
  stdio: 'inherit',
  windowsHide: false,
});

child.on('error', (err) => {
  console.error('[launch] 启动失败:', err.message);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.exit(0);
    return;
  }
  process.exit(code === null ? 0 : code);
});
