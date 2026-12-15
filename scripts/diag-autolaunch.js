'use strict';

/**
 * 临时诊断：确认 setLoginItemSettings / getLoginItemSettings 在未打包模式下的匹配规则
 */

const path = require('path');
const { app } = require('electron');

app.whenReady().then(() => {
  const appPath = path.resolve(__dirname, '..');

  console.log('isPackaged:', app.isPackaged);
  console.log('execPath  :', process.execPath);
  console.log('appPath   :', appPath);

  console.log('\n[before]');
  console.log('default      :', JSON.stringify(app.getLoginItemSettings()));
  console.log('withOptions  :', JSON.stringify(app.getLoginItemSettings({ path: process.execPath, args: [appPath] })));

  app.setLoginItemSettings({ openAtLogin: true, path: process.execPath, args: [appPath] });

  console.log('\n[after set(true)]');
  console.log('default      :', JSON.stringify(app.getLoginItemSettings()));
  console.log('withOptions  :', JSON.stringify(app.getLoginItemSettings({ path: process.execPath, args: [appPath] })));

  app.setLoginItemSettings({ openAtLogin: false, path: process.execPath, args: [appPath] });

  console.log('\n[after cleanup(false)]');
  console.log('withOptions  :', JSON.stringify(app.getLoginItemSettings({ path: process.execPath, args: [appPath] })));

  app.exit(0);
});
