'use strict';

/**
 * 环形菜单四方向的自定义入口。
 *
 * 托盘和悬浮球右键共用同一份模板，避免两处菜单勾选项不一致
 * （以前置顶开关就出现过两边状态对不上的问题）。
 */

const {
  RADIAL_DIRECTIONS,
  DIRECTION_LABELS,
  ACTION_LABELS,
} = require('./selection-geometry');

function radialSubmenu(getActions, setAction) {
  const current = () => (typeof getActions === 'function' ? getActions() : {});
  return {
    label: '环形菜单方向',
    submenu: RADIAL_DIRECTIONS.map((dir) => ({
      label: `${DIRECTION_LABELS[dir]} · ${ACTION_LABELS[current()[dir]] || '无'}`,
      submenu: Object.keys(ACTION_LABELS).map((id) => ({
        label: ACTION_LABELS[id],
        type: 'radio',
        checked: current()[dir] === id,
        click: () => {
          if (typeof setAction === 'function') setAction(dir, id);
        },
      })),
    })),
  };
}

module.exports = { radialSubmenu };
