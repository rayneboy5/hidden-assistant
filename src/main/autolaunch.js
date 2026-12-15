'use strict';

/**
 * 开机自启（T10）
 *
 * 设计约束（design.md ADR-8）：勾选状态一律以系统登录项为准，不在本地文件留副本。
 * 用户可能在「任务管理器 → 启动应用」里禁用，本地记录会与事实背离。
 *
 * Windows 下本质是写：
 *   HKCU\Software\Microsoft\Windows\CurrentVersion\Run
 */

const path = require('path');
const { app } = require('electron');

const LOGIN_LABEL = '开机自启';

/** 应用根目录（开发模式下需要作为命令行参数传给 electron.exe） */
const APP_DIR = path.resolve(__dirname, '..', '..');

/**
 * 读写登录项时必须使用同一套 options。
 *
 * Windows 上 getLoginItemSettings() 是拿 options.path + options.args
 * 去和注册表 Run 项里的命令行逐项比对的：
 *   - 写入时传了 args，读取时不传 → 永远匹配不上，openAtLogin 恒为 false
 *   - 打包后则不需要传，默认就用当前 exe
 * 这个不一致会让「开机自启」看起来设置成功、实际永远显示未勾选。
 */
function launchOptions() {
  if (app.isPackaged) return {};
  return { path: process.execPath, args: [APP_DIR] };
}

/** 当前是否已加入系统登录项 */
function isEnabled() {
  try {
    const settings = app.getLoginItemSettings(launchOptions());
    // executableWillLaunchAtLogin 不依赖 path/args 匹配，作为兜底判据
    return settings.openAtLogin === true || settings.executableWillLaunchAtLogin === true;
  } catch (_) {
    return false;
  }
}

/** 本次启动是否由开机自启拉起 */
function wasOpenedAtLogin() {
  try {
    const settings = app.getLoginItemSettings();
    // wasOpenedAtLogin 仅 Windows / macOS 部分版本可用，缺失时视为 false
    return settings.wasOpenedAtLogin === true;
  } catch (_) {
    return false;
  }
}

/**
 * 设置开机自启。
 * @param {boolean} enabled
 * @returns {boolean} 设置后系统的真实状态
 */
function setEnabled(enabled) {
  try {
    app.setLoginItemSettings({ ...launchOptions(), openAtLogin: Boolean(enabled) });
  } catch (err) {
    // 写入注册表失败（组策略限制 / 权限不足）时不要崩，交给上层提示
    return false;
  }

  return isEnabled();
}

/** 在「开启 → 关闭」之间切换，返回切换后的状态 */
function toggle() {
  return setEnabled(!isEnabled());
}

module.exports = { LOGIN_LABEL, isEnabled, wasOpenedAtLogin, setEnabled, toggle };
