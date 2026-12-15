'use strict';

/**
 * 通用 Electron 运行器
 *
 * launch.js 的入口写死为应用本体（`.`），本文件用于跑任意脚本
 * （注入器测试、图标生成、探针）。
 *
 * 与 launch.js 同样必须先剔除 ELECTRON_RUN_AS_NODE，
 * 否则 Electron 会退化成纯 Node，脚本里 require('electron') 拿不到 app/window。
 */

const { spawn } = require('child_process');

const electronBinary = require('electron');

if (typeof electronBinary !== 'string') {
  console.error('[run] 无法定位 Electron 可执行文件，请先执行 npm install');
  process.exit(1);
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const args = process.argv.slice(2);
if (!args.length) {
  console.error('[run] 需要指定要执行的脚本，例如：node scripts/run.js scripts/test-injector.js');
  process.exit(1);
}

const child = spawn(electronBinary, args, {
  cwd: process.cwd(),
  env,
  stdio: 'inherit',
  windowsHide: false,
});

child.on('error', (err) => {
  console.error('[run] 启动失败:', err.message);
  process.exit(1);
});

child.on('exit', (code) => {
  process.exit(code === null ? 0 : code);
});
