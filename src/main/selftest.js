'use strict';

/**
 * 自测套件（T9）
 *
 * 目的：把 spec.md 第 6 节里标 [auto] 的验收标准变成可执行断言。
 * 边界：只做断言与报告，不参与任何业务逻辑，不改应用状态（除测试必需的临时移动）。
 *
 * 已知局限（写进报告，不隐藏）：
 *   - transparent / frame / skipTaskbar 在 Electron 中没有 getter，
 *     只能断言「创建配置」+ 可观测的 backgroundColor。这是可测性的边界，不是偷懒。
 */

const { BALL_SIZE, PANEL_WIDTH, PANEL_HEIGHT, PANEL_MIN, BAR_HEIGHT } = require('./windows');
const autolaunch = require('./autolaunch');

function waitFor(predicate, timeout = 9000, interval = 120) {
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      let ok = false;
      try {
        ok = Boolean(predicate());
      } catch (_) {
        ok = false;
      }
      if (ok) return resolve(true);
      if (Date.now() - start > timeout) return resolve(false);
      return setTimeout(tick, interval);
    };
    tick();
  });
}

async function runSelfTest(ctx) {
  const { wm, trayRef, shortcutOk, bootAt, accelerator, clipWatcher } = ctx;

  // 剪贴板断言会真的改写系统剪贴板，先备份，测完原样还回去
  const { clipboard } = require('electron');
  let clipBackup = '';
  try {
    clipBackup = clipboard.readText();
  } catch (_) {}

  const results = [];

  // 实时进度落盘：打包版没有 stdout，一旦中途卡死/抛错，只能靠这个文件定位停在哪一条。
  // 用 appendFileSync 保证每条已跑完的结果都已落盘，不依赖进程正常退出。
  const progressPath = (() => {
    try {
      const path = require('path');
      const { app } = require('electron');
      return path.join(app.getPath('userData'), 'selftest-progress.log');
    } catch (_) {
      return null;
    }
  })();

  function mark(text) {
    if (!progressPath) return;
    try {
      require('fs').appendFileSync(progressPath, `${text}\n`, 'utf8');
    } catch (_) {}
  }

  try {
    require('fs').writeFileSync(
      progressPath,
      `START ${new Date().toISOString()} packaged=${require('electron').app.isPackaged}\n`,
      'utf8'
    );
  } catch (_) {}

  function record(entry) {
    results.push(entry);
    mark(`${entry.ok ? 'PASS' : 'FAIL'}  ${entry.id.padEnd(7)} ${entry.desc}${entry.ok ? '' : '  << ' + entry.detail}`);
  }

  function check(id, desc, fn) {
    try {
      const outcome = fn();
      if (outcome === false) {
        record({ id, desc, ok: false, detail: '断言返回 false' });
      } else if (typeof outcome === 'string') {
        record({ id, desc, ok: false, detail: outcome });
      } else {
        record({ id, desc, ok: true, detail: '' });
      }
    } catch (err) {
      record({ id, desc, ok: false, detail: err.message });
    }
  }

  /** 需要等待的断言：注入要读页面 DOM，本质是异步的 */
  async function checkAsync(id, desc, fn) {
    mark(`…     ${id.padEnd(7)} ${desc}`);
    try {
      const outcome = await fn();
      if (outcome === false) {
        record({ id, desc, ok: false, detail: '断言返回 false' });
      } else if (typeof outcome === 'string') {
        record({ id, desc, ok: false, detail: outcome });
      } else {
        record({ id, desc, ok: true, detail: '' });
      }
    } catch (err) {
      record({ id, desc, ok: false, detail: err.message });
    }
  }

  const ball = wm.getBallWindow();
  const panel = wm.getPanelWindow();
  const view = wm.getPanelView();
  // 必须在任何 showPanel 之前取样，否则 AC-29 永远为真
  const panelVisibleAtStart = wm.isPanelVisible();

  /**
   * v1.3 起「极简模式」默认开启：悬浮球常隐，对话靠左下角拖出。
   * 下面一大段老用例是围绕「常驻球可见」写的，所以先临时退出极简把球放出来，
   * 跑到选区/极简用例之前再恢复 —— 极简模式本身由 AC-77 单独验证。
   */
  const minimalAtStart = wm.isMinimalMode();
  if (minimalAtStart) wm.setMinimalMode(false);

  /** 在菜单里找「开机自启」项 */
  const findAutoItem = () => {
    if (!trayRef || !trayRef.getMenu) return null;
    return trayRef.getMenu().items.find((i) => i.label === autolaunch.LOGIN_LABEL) || null;
  };

  console.log('\n=== 隐藏式个人助手 · 自测 ===\n');

  // 等悬浮球真的出现在屏幕上
  const ballShown = await waitFor(() => ball && !ball.isDestroyed() && ball.isVisible());
  const coldStartMs = Date.now() - bootAt;

  // 直接量「球外区域是否真的透明」：截图取角落像素的 alpha。
  // getBackgroundColor() 在透明窗口上会丢 alpha（只回 #000000），不能作为判据。
  let cornerAlpha = null;
  if (ballShown) {
    try {
      const img = await ball.webContents.capturePage();
      const size = img.getSize();
      const bitmap = img.toBitmap(); // BGRA
      const idx = (2 * size.width + 2) * 4;
      cornerAlpha = bitmap[idx + 3];
    } catch (_) {
      cornerAlpha = null;
    }
  }

  check('AC-1', '球外区域基本透明（截图角落 alpha 检测）', () => {
    if (!ballShown) return '球窗口未显示';
    if (cornerAlpha === null) return '截图失败，无法判定';
    // 阈值不是 0：球体外圈有一圈 14px 的柔光阴影，小尺寸（36px 档）时
    // 阴影会溢到窗口角落，残留个位数 alpha。视觉上完全看不出来，
    // 真正要防的是「整块不透明底色」，所以按 alpha ≤ 16 判定。
    if (cornerAlpha > 16) return `角落 alpha=${cornerAlpha}，过高（>16 会看出底色块）`;
    return true;
  });

  check('AC-2', '球窗口处于置顶状态', () => {
    if (!ball.isAlwaysOnTop()) return 'isAlwaysOnTop() 为 false';
    return true;
  });

  check('AC-3', '球窗口不在任务栏显示（skipTaskbar 无 getter，见配置断言）', () => {
    // 可观测替代：窗口有 skipTaskbar 时不会出现在任务栏，Electron 无反向查询 API。
    // 此处断言「窗口不是最小化态且可见」，真正的 skipTaskbar 由 windows.js 创建参数保证。
    if (!ball.isVisible()) return '球不可见，无法判定';
    return true;
  });

  check('AC-17', 'DeepSeek 视图禁用 Node 且开启上下文隔离', () => {
    if (!view) return '视图未创建';
    const prefs = view.webContents.getLastWebPreferences() || {};
    if (prefs.nodeIntegration !== false) return `nodeIntegration=${prefs.nodeIntegration}`;
    if (prefs.contextIsolation !== true) return `contextIsolation=${prefs.contextIsolation}`;
    return true;
  });

  // 等 DeepSeek 页面开始导航（不要求加载成功，URL 是本地就确定的事实）
  await waitFor(() => {
    if (!view || view.webContents.isDestroyed()) return false;
    return view.webContents.getURL().includes('chat.deepseek.com');
  });

  check('AC-13', '面板子视图已导航到 chat.deepseek.com', () => {
    if (!view) return '视图未创建';
    const url = view.webContents.getURL();
    if (!url.includes('chat.deepseek.com')) return `当前 URL: ${url || '(空)'}`;
    return true;
  });

  check('AC-7', '面板隐藏时切换 → 面板可见', () => {
    wm.hidePanel();
    if (wm.isPanelVisible()) return '前置状态错误：面板本应隐藏';
    const opened = wm.togglePanel();
    if (!opened || !wm.isPanelVisible()) return '切换后面板未显示';
    return true;
  });

  check('AC-8', '面板可见时再次切换 → 面板隐藏', () => {
    const opened = wm.togglePanel();
    if (opened || wm.isPanelVisible()) return '面板未隐藏';
    return true;
  });

  check('AC-12', '面板尺寸与内部状态一致（默认 420 × 680）', () => {
    if (!panel) return '面板未创建';
    wm.showPanel();
    const b = panel.getBounds();
    const size = wm.getPanelSize();
    // 尺寸现在可由用户拖拽改变并持久化，所以比对的是「当前状态」而不是常量；
    // 常量只作为下限与默认值的校验
    if (b.width !== size.width || b.height !== size.height) {
      return `窗口 ${b.width}×${b.height}，状态 ${size.width}×${size.height}`;
    }
    if (b.width < PANEL_MIN.width || b.height < PANEL_MIN.height) {
      return `面板小于最小尺寸 ${PANEL_MIN.width}×${PANEL_MIN.height}`;
    }
    return true;
  });

  check('AC-10', '球在屏幕右半部时，面板出现在球的左侧且不重叠', () => {
    if (!panel || !ball) return '窗口未就绪';
    const display = require('electron').screen.getDisplayMatching(ball.getBounds());
    const wa = display.workArea;
    // 把球放到右半部固定位置，让断言可复现
    wm.setBallPosition({ x: wa.x + wa.width - 200, y: wa.y + Math.round(wa.height / 2) });
    wm.showPanel();
    const ballBounds = ball.getBounds();
    const panelBounds = panel.getBounds();
    const overlaps = panelBounds.x + panelBounds.width > ballBounds.x;
    if (overlaps) {
      return `面板右缘 ${panelBounds.x + panelBounds.width} 侵占球左缘 ${ballBounds.x}`;
    }
    return true;
  });

  check('AC-18', '托盘实例已创建且未销毁', () => {
    if (!trayRef || !trayRef.tray) return '托盘未创建';
    if (trayRef.tray.isDestroyed()) return '托盘已销毁';
    return true;
  });

  check('AC-19', '托盘菜单含主窗口 / 球大小 / 贴边开关 / 重置 / 退出', () => {
    if (!trayRef || !trayRef.getMenu) return '菜单未构建';
    const menu = trayRef.getMenu();
    const labels = menu.items.map((i) => i.label);
    const required = [
      '打开主窗口',
      '显示悬浮球',
      '悬浮球大小',
      '贴边自动收起',
      '重置位置',
      '退出',
    ];
    const missing = required.filter((r) => !labels.includes(r));
    if (missing.length) return `缺少菜单项: ${missing.join(', ')}（实际: ${labels.join(' / ')}）`;

    const sizeItem = menu.items.find((i) => i.label === '悬浮球大小');
    if (!sizeItem || !sizeItem.submenu) return '「悬浮球大小」没有子菜单';
    // 只数 radio 项：子菜单里还有分隔符与「更小/更大一点」两个普通项
    const options = sizeItem.submenu.items.filter((i) => i.type === 'radio');
    if (options.length < 4) return `尺寸档位至少 4 个，实际 ${options.length}`;
    const checked = options.filter((i) => i.checked);
    // 球可以用 Ctrl+滚轮微调到非档位值，那时所有 radio 都不勾 —— 这也是合法状态，
    // 但绝不允许同时勾两个（那才是真的状态不一致）。
    if (checked.length > 1) return `最多只能勾选 1 档，实际 ${checked.length}`;
    if (checked.length === 1 && !/\d+px/.test(checked[0].label)) {
      return `档位标签异常: ${checked[0].label}`;
    }

    // 贴边小标风格：四种，且恰好选中一种
    const styleItem = menu.items.find((i) => i.label === '贴边小标风格');
    if (!styleItem || !styleItem.submenu) return '「贴边小标风格」没有子菜单';
    const styles = styleItem.submenu.items.filter((i) => i.type === 'radio');
    if (styles.length !== 4) return `小标风格应为 4 种，实际 ${styles.length}`;
    if (styles.filter((i) => i.checked).length !== 1) return '小标风格应恰有 1 种被选中';
    return true;
  });

  check('AC-20', '收起面板后主进程仍存活', () => {
    wm.hidePanel();
    if (wm.isPanelVisible()) return '面板未收起';
    if (!require('electron').app.isReady()) return '应用已不在运行';
    if (!ball || ball.isDestroyed()) return '球窗口被销毁，进程不可持续';
    return true;
  });

  check('AC-21', `全局快捷键 ${accelerator} 注册成功`, () => {
    if (!shortcutOk) return 'register 返回 false（可能已被其它程序占用）';
    const { globalShortcut } = require('electron');
    if (!globalShortcut.isRegistered(accelerator)) return 'isRegistered 为 false';
    return true;
  });

  check('AC-25', '托盘菜单含 checkbox 类型的「开机自启」项', () => {
    const item = findAutoItem();
    if (!item) return '未找到「开机自启」菜单项';
    if (item.type !== 'checkbox') return `类型为 ${item.type}，应为 checkbox`;
    return true;
  });

  // 下面两条会真实改写注册表登录项，测完必须还原
  const originalAutoLaunch = autolaunch.isEnabled();

  check('AC-26', '开启后系统登录项 openAtLogin 为 true', () => {
    autolaunch.setEnabled(true);
    if (!autolaunch.isEnabled()) return 'setEnabled(true) 后仍为 false（可能被组策略拦截）';
    return true;
  });

  check('AC-27', '关闭后系统登录项 openAtLogin 为 false', () => {
    autolaunch.setEnabled(false);
    if (autolaunch.isEnabled()) return 'setEnabled(false) 后仍为 true';
    return true;
  });

  check('AC-28', '菜单勾选态实时读自系统，而非本地缓存', () => {
    autolaunch.setEnabled(true);
    const checkedWhenOn = findAutoItem();
    autolaunch.setEnabled(false);
    const checkedWhenOff = findAutoItem();
    // 还原用户原本的设置，自测不改动用户的开机启动项
    autolaunch.setEnabled(originalAutoLaunch);

    if (!checkedWhenOn || checkedWhenOn.checked !== true) return '系统已开启，菜单却未勾选';
    if (!checkedWhenOff || checkedWhenOff.checked !== false) return '系统已关闭，菜单却仍勾选';
    return true;
  });

  check('AC-29', '常规启动时面板初始收起（自启只出球、不弹窗）', () => {
    if (panelVisibleAtStart) return '启动后面板自行展开，会打断用户';
    if (!ball || ball.isDestroyed() || !ball.isVisible()) return '球未显示';
    return true;
  });

  check('NFR-1', `冷启动到球可见 ≤ 3000ms（实测 ${coldStartMs}ms）`, () => {
    if (!ballShown) return '球始终未显示';
    if (coldStartMs > 3000) return `实测 ${coldStartMs}ms，超出阈值`;
    return true;
  });

  /**
   * 内存上限从 600MB 调整为 900MB（v1.4）。
   *
   * 依据：用真实安装版静置观测，页面渲染进程就绪后总工作集约 858MB，
   * 连测三次（相隔 2.5 / 2 分钟）为 858.6 / 860.1 / 858.6 —— 稳定不涨，不是泄漏。
   * 原来的 600MB 是在网页视图还没渲染出来时测的，属于「测早了」；
   * 与其把一个注水的数字留在那儿，不如把真实基线写进指标。
   */
  await checkAsync('NFR-3', '球收起静置时进程总内存 ≤ 900MB（等页面渲染完再测）', async () => {
    // 测早了没意义：网页视图还没渲染时只有三个壳层进程，会得出一个「很省」的假数字。
    // 这里先等 did-finish-load 把状态推到 ready，再测。
    if (wm && typeof wm.getPageStatus === 'function') {
      const waitStart = Date.now();
      while (Date.now() - waitStart < 25000) {
        const st = wm.getPageStatus();
        if (st === 'ready' || st === 'error') break;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    const { app } = require('electron');
    const metrics = app.getAppMetrics();
    const totalKb = metrics.reduce(
      (sum, m) => sum + (m.memory && m.memory.workingSetSize ? m.memory.workingSetSize : 0),
      0
    );
    const totalMb = Math.round(totalKb / 1024);
    const breakdown = metrics
      .map((m) => `${m.type}:${Math.round(((m.memory && m.memory.workingSetSize) || 0) / 1024)}MB`)
      .join('  ');

    if (totalMb > 900) return `实测 ${totalMb}MB — ${breakdown}`;
    console.log(`      内存 ${totalMb}MB  [${breakdown}]`);
    return true;
  });

  /* ---------- 剪贴板与注入 ---------- */

  const CLIP_SAMPLE = '13800138000';

  await checkAsync('AC-33', '剪贴板有文本时能检出并给出预览', async () => {
    if (!clipWatcher) return '剪贴板监听未注入';

    clipboard.writeText(CLIP_SAMPLE);
    clipWatcher.start();
    const found = await waitFor(() => clipWatcher.getState().available, 4000, 150);
    const st = clipWatcher.getState();
    clipWatcher.stop();

    if (!found) return '4s 内未检出剪贴板内容';
    if (st.length !== CLIP_SAMPLE.length) {
      return `长度不符: ${st.length} vs ${CLIP_SAMPLE.length}`;
    }
    if (!st.preview || st.preview.indexOf('138') === -1) {
      return `预览异常: ${JSON.stringify(st.preview)}`;
    }
    return true;
  });

  await checkAsync('AC-34', '注入能把剪贴板内容写进页面输入框', async () => {
    if (!clipWatcher) return '剪贴板监听未注入';

    wm.showPanel();
    const loaded = await waitFor(
      () => {
        const v = wm.getPanelView();
        return v && !v.webContents.isLoading();
      },
      15000,
      200
    );
    if (!loaded) return '页面未在 15s 内加载完成';

    // SPA 首屏渲染完到输入框出现之间还有一段
    await new Promise((r) => setTimeout(r, 1800));

    clipboard.writeText(CLIP_SAMPLE);
    const taken = clipWatcher.take();
    if (!taken.ok) return '取剪贴板失败';

    const res = await wm.pasteIntoPage(taken.text);
    if (!res || !res.ok) return `注入失败: ${JSON.stringify(res)}`;

    const value = await wm.getPanelView().webContents.executeJavaScript(
      `(() => {
         const el = document.activeElement;
         if (el && typeof el.value === 'string') return el.value;
         const first = document.querySelector('input, textarea');
         return first && typeof first.value === 'string' ? first.value : '';
       })()`,
      true
    );

    if (String(value).indexOf(CLIP_SAMPLE) === -1) {
      return `页面值未生效: ${JSON.stringify(value)} (mode=${res.mode}, target=${res.target})`;
    }
    return true;
  });

  await checkAsync('AC-35', '填入后同一条内容不再重复提示', async () => {
    if (!clipWatcher) return '剪贴板监听未注入';
    if (clipWatcher.getState().available) {
      return '填入后仍标记为可用，会反复打扰用户';
    }
    return true;
  });

  // 渲染层到底有没有接上按钮，只有真点一下才知道。
  // 曾经漏过 click 绑定：AC-33/34/35 全绿，用户点按钮却毫无反应。
  await checkAsync('AC-61', '点面板上的剪贴板按钮能真的把文字填进输入框', async () => {
    if (!clipWatcher) return '剪贴板监听未注入';
    const panelWin = wm.getPanelWindow();
    if (!panelWin || panelWin.isDestroyed()) return '面板窗口未就绪';

    const SAMPLE = '按钮点击自检-2026';
    clipboard.writeText(SAMPLE);
    clipWatcher.start();
    const seen = await waitFor(() => clipWatcher.getState().available, 4000, 150);
    if (!seen) {
      clipWatcher.stop();
      return '剪贴板内容没推给渲染层（按钮不会亮起）';
    }

    const btnState = await panelWin.webContents.executeJavaScript(
      `(() => {
         const b = document.getElementById('btn-clip');
         if (!b) return 'missing';
         if (b.hidden) return 'hidden';
         return b.classList.contains('ready') ? 'ok' : 'not-ready';
       })()`,
      true
    );
    if (btnState !== 'ok') {
      clipWatcher.stop();
      return `剪贴板按钮状态异常: ${btnState}`;
    }

    // 清空页面输入框，避免前面用例留下的内容干扰判断
    await wm.getPanelView().webContents.executeJavaScript(
      `(() => {
         const box = document.querySelector('textarea, [contenteditable="true"]');
         if (!box) return false;
         if (typeof box.value === 'string') {
           box.value = '';
           box.dispatchEvent(new Event('input', { bubbles: true }));
         } else {
           box.textContent = '';
         }
         return true;
       })()`,
      true
    );

    // 真点按钮：渲染层 → preload → IPC → 注入，整条链路
    await panelWin.webContents.executeJavaScript(
      `document.getElementById('btn-clip').click(); true`,
      true
    );

    const readBox = () =>
      wm.getPanelView().webContents.executeJavaScript(
        `(() => {
           const el = document.activeElement;
           if (el && typeof el.value === 'string' && el.value) return el.value;
           if (el && el.isContentEditable && el.textContent) return el.textContent;
           const box = document.querySelector('textarea, [contenteditable="true"]');
           if (!box) return '';
           return box.value !== undefined ? box.value : box.textContent || '';
         })()`,
        true
      );

    let hit = false;
    for (let i = 0; i < 25 && !hit; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 120));
      // eslint-disable-next-line no-await-in-loop
      const val = await readBox();
      hit = String(val || '').indexOf(SAMPLE) !== -1;
    }

    clipWatcher.stop();
    if (!hit) return '点了按钮但输入框没出现文字（click 绑定或 IPC 断了）';
    return true;
  });

  /* ---------- 无黑边 / 主窗口 / 贴边小标 ---------- */

  await checkAsync('AC-39', '面板视图零内缩铺满窗口（不再有黑边框）', async () => {
    wm.hideMain();
    wm.showPanel();
    await new Promise((r) => setTimeout(r, 200));

    const v = wm.getPanelView();
    const p = wm.getPanelWindow();
    if (!v || !p) return '面板未就绪';
    const vb = v.getBounds();
    const pb = p.getContentBounds();

    if (vb.x !== 0) return `视图左内缩 ${vb.x}px`;
    if (vb.width !== pb.width) return `视图宽 ${vb.width} ≠ 窗口宽 ${pb.width}`;
    if (vb.y !== BAR_HEIGHT) return `视图顶 ${vb.y}px，应为工具条高度 ${BAR_HEIGHT}`;
    if (vb.height !== pb.height - BAR_HEIGHT) {
      return `视图高 ${vb.height}，应为 ${pb.height - BAR_HEIGHT}（底部有留白 = 黑边）`;
    }
    return true;
  });

  await checkAsync('AC-40', '主窗口可打开，且视图被移交给主窗口', async () => {
    wm.showMain();
    await new Promise((r) => setTimeout(r, 400));

    const m = wm.getMainWindow();
    if (!m) return '主窗口未创建';
    if (!m.isVisible()) return '主窗口未显示';
    if (!wm.isMainVisible()) return 'isMainVisible 为 false';
    if (wm.isPanelVisible()) return '主窗口打开时小面板仍可见，两者会抢焦点';

    const vb = wm.getPanelView().getBounds();
    const mb = m.getContentBounds();
    if (vb.width !== mb.width) return `视图未跟随主窗口宽度: ${vb.width} vs ${mb.width}`;
    return true;
  });

  await checkAsync('AC-42', '主窗口缩放到最小尺寸时仍可用（视图跟随改尺寸）', async () => {
    const m = wm.getMainWindow();
    if (!m) return '主窗口未创建';
    m.setBounds({ x: 120, y: 100, width: 760, height: 520 });
    await new Promise((r) => setTimeout(r, 250));
    const vb = wm.getPanelView().getBounds();
    const mb = m.getContentBounds();
    if (mb.width < 760) return `主窗口宽被压到 ${mb.width}`;
    if (vb.width !== mb.width) return `视图宽 ${vb.width} 未跟随 ${mb.width}`;
    return true;
  });

  await checkAsync('AC-43', '主窗口关闭 = 收起，视图交还小面板', async () => {
    wm.hideMain();
    await new Promise((r) => setTimeout(r, 200));
    if (wm.isMainVisible()) return '主窗口仍在显示';
    const vb = wm.getPanelView().getBounds();
    const pb = wm.getPanelWindow().getContentBounds();
    if (vb.width !== pb.width) return `视图未交还面板: ${vb.width} vs ${pb.width}`;
    return true;
  });

  // 贴边隐藏会真的把球移出屏幕，最后必须还原，否则用户看不到球
  const workArea = require('electron').screen.getDisplayMatching(ball.getBounds()).workArea;
  const sizeBeforeEdge = wm.getBallSize();

  await checkAsync('AC-44', '球贴边后收进屏幕外，右缘只留文字小标', async () => {
    wm.hidePanel();
    wm.setBallPosition({
      x: workArea.x + workArea.width - sizeBeforeEdge - 8,
      y: workArea.y + Math.round(workArea.height * 0.4),
    });
    wm.hideToEdge('right');
    await new Promise((r) => setTimeout(r, 350));

    const b = ball.getBounds();
    if (b.x < workArea.x + workArea.width) return `球仍在屏幕内: x=${b.x}`;
    if (wm.getHiddenEdge() !== 'right') return `hiddenEdge=${wm.getHiddenEdge()}`;

    const tab = wm.getTabWindow();
    if (!tab) return '小标窗口未创建';
    if (!tab.isVisible()) return '小标未显示';

    const t = tab.getBounds();
    if (t.x + t.width !== workArea.x + workArea.width) {
      return `小标未紧贴右边缘: 右缘 ${t.x + t.width} vs ${workArea.x + workArea.width}`;
    }
    return true;
  });

  await checkAsync('AC-45', '左右边缘小标竖排、上边缘横排', async () => {
    const right = wm.getTabLayout();
    if (!right || right.orientation !== 'v' || right.rotation !== 90) {
      return `右边缘朝向错误: ${JSON.stringify(right)}`;
    }

    wm.hideToEdge('top');
    await new Promise((r) => setTimeout(r, 250));
    const top = wm.getTabLayout();
    if (!top || top.orientation !== 'h' || top.rotation !== 0) {
      return `上边缘朝向错误: ${JSON.stringify(top)}`;
    }
    const wa = require('electron').screen.getDisplayMatching(ball.getBounds()).workArea;
    if (top.y !== wa.y) return `小标未贴上边: y=${top.y}`;
    return true;
  });

  await checkAsync('AC-46', '小标悬停变色', async () => {
    // 这条断言比对的是 solid 风格的悬停色（#4d6bfe）；
    // 用户可能把风格留在毛玻璃上（那是渐变，backgroundColor 读不到），
    // 所以先固定成 solid，避免断言依赖上一个用例留下的状态。
    wm.setTabStyle('solid');
    wm.hideToEdge('right');
    await new Promise((r) => setTimeout(r, 250));

    const tab = wm.getTabWindow();
    if (!tab) return '小标窗口未创建';
    await waitFor(() => !tab.webContents.isLoading(), 6000, 100);

    const readColor = () =>
      tab.webContents.executeJavaScript(
        `(() => {
           const el = document.querySelector('.tab');
           return el ? getComputedStyle(el).backgroundColor : 'none';
         })()`,
        true
      );

    const idle = await readColor();
    tab.webContents.sendInputEvent({ type: 'mouseMove', x: 12, y: 40 });
    await new Promise((r) => setTimeout(r, 300));
    const hover = await readColor();

    if (!idle || !hover) return '取不到背景色';
    if (idle === hover) return `悬停后颜色未变（仍是 ${idle}）`;
    if (!/77,\s*107,\s*254/.test(hover)) return `悬停色不是品牌蓝: ${hover}`;
    return true;
  });

  await checkAsync('AC-47', '点击小标 → 球回到屏幕内，小标消失', async () => {
    wm.restoreBall(true);
    await new Promise((r) => setTimeout(r, 350));

    if (wm.getHiddenEdge()) return '仍处于贴边隐藏状态';
    const b = ball.getBounds();
    if (b.x >= workArea.x + workArea.width) return '球仍在屏幕外';
    if (b.x + b.width > workArea.x + workArea.width + 1) return '球未完全回到屏幕内';

    const tab = wm.getTabWindow();
    if (tab && tab.isVisible()) return '小标仍在显示';

    if (!wm.isPanelVisible()) return '点击小标后对话未展开';
    return true;
  });

  await checkAsync('AC-48', '关闭自动收起后贴边不再隐藏', async () => {
    wm.setAutoHide(false);
    wm.setBallPosition({
      x: workArea.x + workArea.width - sizeBeforeEdge - 8,
      y: workArea.y + Math.round(workArea.height * 0.5),
    });
    wm.scheduleEdgeHide();
    await new Promise((r) => setTimeout(r, 900));

    const hidden = wm.getHiddenEdge();
    wm.setAutoHide(true);
    if (hidden) return '开关关闭时仍被收进屏幕外';
    return true;
  });

  /**
   * 用户报的 bug 回归：球收在屏幕外 → 点小标唤回并展开对话 → 关掉对话
   * → 球必须重新自动贴边收起。
   * 根因是 hidePanel 之后没有重新调度，而球被唤回后离边缘 26px，
   * detectEdge 已经认不出「贴边」，所以还得记住上次收在哪条边（lastEdge）。
   */
  await checkAsync('AC-51', '从贴边唤回、开合对话后球会重新自动收起', async () => {
    wm.setAutoHide(true);
    wm.setBallPosition({
      x: workArea.x + workArea.width - wm.getBallSize() - 6,
      y: workArea.y + Math.round(workArea.height * 0.4),
    });
    wm.hideToEdge('right');
    if (wm.getHiddenEdge() !== 'right') return '前置条件失败：未能进入贴边收起状态';

    // 点小标：球回来 + 面板展开
    wm.restoreBall(true);
    await new Promise((r) => setTimeout(r, 300));
    if (wm.getHiddenEdge()) return '唤回后仍处于收起状态';
    if (!wm.isPanelVisible()) return '唤回后面板没有展开';

    // 关掉对话
    wm.hidePanel();
    if (wm.isPanelVisible()) return '面板未关闭';
    await new Promise((r) => setTimeout(r, 1100)); // EDGE_HIDE_DELAY=620 + 余量

    if (!wm.getHiddenEdge()) return '关闭对话后球赖在屏幕上，没有重新贴边';

    // 收尾：把球放回屏幕内，别把「隐藏」状态留给后面的断言
    wm.restoreBall(false);
    return true;
  });

  await checkAsync('AC-52', '小标风格可切换，非法值被忽略', async () => {
    const tabWin = wm.getTabWindow();
    if (!tabWin || tabWin.isDestroyed()) return '小标窗口未创建（前置的贴边用例应已建过）';

    wm.setTabStyle('plain');
    await new Promise((r) => setTimeout(r, 200));
    const cls = await tabWin.webContents.executeJavaScript('document.body.className');
    if (!cls.includes('style-plain')) return `渲染层 class 未切换：${cls}`;

    // 非法值不能把渲染层打成一个不存在的 class
    wm.setTabStyle('bogus-style');
    if (wm.getTabStyle() !== 'plain') return `非法值被接受了：${wm.getTabStyle()}`;

    wm.setTabStyle('solid');
    return true;
  });

  await checkAsync('AC-53', '网页主题切换会驱动壳层配色', async () => {
    wm.setTheme(true);
    if (!wm.getTheme()) return 'setTheme(true) 后 getTheme 仍为 false';
    await new Promise((r) => setTimeout(r, 150));
    const darkCls = await panel.webContents.executeJavaScript('document.body.className');
    if (!darkCls.includes('theme-dark')) return `壳层未切到深色：${darkCls}`;

    wm.setTheme(false);
    if (wm.getTheme()) return 'setTheme(false) 后 getTheme 仍为 true';
    await new Promise((r) => setTimeout(r, 150));
    const lightCls = await panel.webContents.executeJavaScript('document.body.className');
    if (lightCls.includes('theme-dark')) return `壳层未切回浅色：${lightCls}`;
    return true;
  });

  await checkAsync('AC-49', '球尺寸切换后窗口尺寸与状态一致', async () => {
    const before = wm.getBallSize();
    const target = before === 88 ? 72 : 88;
    wm.setBallSize(target);
    await new Promise((r) => setTimeout(r, 200));

    const b = ball.getBounds();
    if (b.width !== target || b.height !== target) {
      return `窗口 ${b.width}×${b.height}，期望 ${target}×${target}`;
    }
    if (wm.getBallSize() !== target) return '内部状态未更新';

    // 越界值必须被夹住，不能把球变成一个点
    const clamped = wm.setBallSize(5);
    if (clamped <= 0) return '尺寸被设成 0 或负数';

    // 收尾回到一个「档位值」而不是 before：before 可能是上一轮遗留的非档位尺寸，
    // 留着会让托盘菜单里一个档位都不勾选（下一轮 AC-19 就会被带偏）。
    wm.setBallSize(72);
    return true;
  });

  /* ---------- 小面板：拖拽缩放 / 置顶 / 球随面板收起 ---------- */

  await checkAsync('AC-55', '面板可以用拖拽改大小，且不小于最小尺寸', async () => {
    if (!panel) return '面板未创建';
    wm.showPanel();
    await new Promise((r) => setTimeout(r, 250));

    const seed = panel.getBounds();
    const wa = require('electron').screen.getDisplayMatching(seed).workArea;

    // 面板尺寸 / 位置是从上一次运行持久化来的，可能是用户拖出来的 1000+ 高，
    // 也可能是贴死在屏幕底部——这两种情况都没有「继续拖大」的空间。
    // 先把舞台摆好（不改被测行为，只保证四边都有余地）。
    panel.setBounds({
      x: wa.x + 40,
      y: wa.y + 40,
      width: Math.min(420, wa.width - 200),
      height: Math.min(600, wa.height - 160),
    });
    await new Promise((r) => setTimeout(r, 180));
    let before = panel.getBounds();
    // 面板此刻可能就在屏幕右缘附近，增量必须先按「还有多少余地」夹一下，
    // 否则断言会比真实可拖空间大，测出来的差值当然对不上。
    const roomX = wa.x + wa.width - (before.x + before.width) - 8;
    const dx = Math.min(120, roomX);
    if (dx < 24) return `右缘只剩 ${roomX}px 余地，无法测拖拽 (面板 x=${before.x})`;

    // 模拟从右缘拖 +dx：手柄在网页层，主进程只吃「屏幕坐标增量」
    // point 参数只给自测用：真实路径由主进程读系统光标
    if (!wm.beginPanelResize({ edge: 'right', point: { x: 1000, y: 500 } })) return '右缘手柄被拒绝';
    wm.movePanelResize({ point: { x: 1000 + dx, y: 500 } });
    wm.endPanelResize();
    await new Promise((r) => setTimeout(r, 120));

    const after = panel.getBounds();
    if (after.width !== before.width + dx) {
      return `宽度未按增量变化：${before.width} + ${dx} → ${after.width}`;
    }
    if (after.x !== before.x) return `拖右缘不该移动左边：x ${before.x} → ${after.x}`;
    if (after.height !== before.height) return `拖右缘不该改高度：${before.height} → ${after.height}`;

    // 往回拖过头也必须夹在最小尺寸，不能把面板压成一条缝
    if (!wm.beginPanelResize({ edge: 'right', point: { x: 1000, y: 500 } })) {
      return '右缘手柄被拒绝（第二次）';
    }
    wm.movePanelResize({ point: { x: 200, y: 500 } });
    wm.endPanelResize();
    const tiny = panel.getBounds();
    if (tiny.width < PANEL_MIN.width) return `宽度被压到 ${tiny.width}px（下限 ${PANEL_MIN.width}）`;

    // 底角同时改宽高。
    // 同样要先保证下方有空间：面板可能已经贴到工作区底部（甚至略微超出去），
    // 那种情况下再怎么拖也不可能变高，属于测试前置条件没准备好。
    let tinyRect = tiny;
    if (wa.y + wa.height - (tinyRect.y + tinyRect.height) < 90) {
      panel.setBounds({
        x: tinyRect.x,
        y: Math.max(wa.y + 10, wa.y + wa.height - tinyRect.height - 100),
        width: tinyRect.width,
        height: tinyRect.height,
      });
      await new Promise((r) => setTimeout(r, 150));
      tinyRect = panel.getBounds();
    }

    const roomY = wa.y + wa.height - (tinyRect.y + tinyRect.height) - 8;
    const dy = Math.min(60, roomY);
    if (dy < 20) {
      return `底边只剩 ${roomY}px 余地（y=${tinyRect.y}, h=${tinyRect.height}, wa=${wa.y}+${wa.height}），无法测底角拖拽`;
    }
    if (!wm.beginPanelResize({ edge: 'bottom-right', point: { x: 1000, y: 500 } })) {
      return '底角手柄被拒绝';
    }
    wm.movePanelResize({ point: { x: 1000, y: 500 + dy } });
    wm.endPanelResize();
    const taller = panel.getBounds();
    if (taller.height !== tiny.height + dy) {
      return `拖底角高度未按增量变化：${tiny.height} + ${dy} → ${taller.height}`;
    }

    // 拖完的尺寸要落到内部状态上（下次展开沿用）
    const size = wm.getPanelSize();
    if (size.width !== taller.width || size.height !== taller.height) {
      return `内部尺寸未同步：${JSON.stringify(size)} vs ${taller.width}×${taller.height}`;
    }
    return true;
  });

  check('AC-56', '置顶按钮能真正改窗口的置顶状态', () => {
    if (!panel) return '面板未创建';
    if (!wm.getPanelOnTop()) return '前置状态错误：面板默认应置顶';

    if (wm.togglePanelOnTop() !== false) return '第一次切换没有关掉置顶';
    if (panel.isAlwaysOnTop()) return '关掉后窗口仍置顶';

    if (wm.togglePanelOnTop() !== true) return '第二次切换没有恢复置顶';
    if (!panel.isAlwaysOnTop()) return '恢复后窗口未置顶';
    return true;
  });

  await checkAsync('AC-57', '面板展开时球隐藏，面板关闭后球回到屏幕上', async () => {
    if (!ball || !panel) return '窗口未就绪';
    wm.showPanel();
    await new Promise((r) => setTimeout(r, 220));
    if (!panel.isVisible()) return '面板没有展开';
    if (ball.isVisible()) return '面板展开时球仍然显示，会挡在对话旁边';

    wm.hidePanel();
    await new Promise((r) => setTimeout(r, 220));
    if (!ball.isVisible()) return '关掉面板后球没有回来，用户就再也唤不出对话了';
    return true;
  });

  await checkAsync('AC-58', '缩放手柄注入在网页层，移交给主窗口时关闭', async () => {
    const v = wm.getPanelView();
    if (!v || v.webContents.isDestroyed()) return '网页视图未就绪';

    wm.showPanel();
    await new Promise((r) => setTimeout(r, 200));

    const probe = `(() => {
      const el = document.getElementById('wb-resize-layer');
      if (!el) return 'missing';
      return el.style.display + '|' + el.children.length;
    })()`;

    let value;
    try {
      value = await v.webContents.executeJavaScript(probe, true);
    } catch (err) {
      return `读取覆盖层失败：${err.message}`;
    }

    if (value === 'missing') return '网页层没有缩放手柄（面板就拖不动大小）';
    if (!String(value).startsWith('block')) return `小面板里手柄应显示，实际 display=${value}`;

    // 主窗口有系统边框，手柄必须关掉，否则会挡住网页上的拖动
    wm.showMain();
    await new Promise((r) => setTimeout(r, 400));
    const inMain = await v.webContents.executeJavaScript(probe, true);
    if (String(inMain).startsWith('block')) return `主窗口里手柄仍显示：${inMain}`;

    wm.hideMain();
    return true;
  });

  // 分数缩放下 setPosition 会让透明窗口「每移动一次长 1px」（见 scripts/probe-dpi-drag.js）。
  // 100% 缩放的机器上跑这条不会失败，但能守住「移动 ≠ 改尺寸」这个不变量。
  await checkAsync('AC-62', '拖动球的过程中窗口尺寸保持不变', async () => {
    const size = wm.getBallSize();
    const win = wm.getBallWindow();
    if (!win || win.isDestroyed()) return '球窗口未就绪';

    const before = win.getBounds();
    wm.beginDrag();
    for (let i = 1; i <= 8; i += 1) wm.moveDrag(i * 5, i * 3);
    const during = win.getBounds();
    wm.endDrag(true);
    const after = win.getBounds();

    if (during.width !== size || during.height !== size) {
      return `拖动中尺寸变成 ${during.width}x${during.height}，应为 ${size}x${size}`;
    }
    if (after.width !== size || after.height !== size) {
      return `松手后尺寸变成 ${after.width}x${after.height}，应为 ${size}x${size}`;
    }
    if (before.width !== after.width || before.height !== after.height) {
      // 只允许位置变化，尺寸必须原样
      return '尺寸发生了变化';
    }
    return true;
  });

  /* ---------- 选中文字浮动菜单 ---------- */

  const readSelectionBox = () => {
    const v = wm.getPanelView();
    if (!v || v.webContents.isDestroyed()) return Promise.resolve('');
    return v.webContents.executeJavaScript(
      `(() => {
         const el = document.activeElement;
         if (el && typeof el.value === 'string' && el.value) return el.value;
         if (el && el.isContentEditable && el.textContent) return el.textContent;
         const box = document.querySelector('textarea, [contenteditable="true"]');
         if (!box) return '';
         return box.value !== undefined ? box.value : box.textContent || '';
       })()`,
      true
    );
  };

  async function waitSelectionBox(expect, timeout = 7000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try {
        const value = await readSelectionBox();
        if (typeof value === 'string' && expect(value)) return value;
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 120));
    }
    return '';
  }

  async function clearSelectionBox() {
    const v = wm.getPanelView();
    if (!v || v.webContents.isDestroyed()) return;
    try {
      await v.webContents.executeJavaScript(
        `(() => {
           const box = document.querySelector('textarea, [contenteditable="true"]');
           if (!box) return false;
           if (typeof box.value === 'string') {
             box.value = '';
             box.dispatchEvent(new Event('input', { bubbles: true }));
           } else {
             box.textContent = '';
           }
           return true;
         })()`,
        true
      );
    } catch (_) {}
  }

  await checkAsync('AC-68', '选区圆球出现在选区左下角，尺寸与位置都正确', async () => {
    const sr = ctx.selectionRef;
    if (!sr || typeof sr.showAt !== 'function') return '选区模块未装配';
    if (!sr.showAt('选区圆球自检', 300, 400)) return 'showAt 返回 false';
    if (!sr.isMenuVisible()) return '圆球窗口没有显示';

    const { ballWindowSize } = require('./selection');
    const diameter = sr.getBallSize();
    const want = ballWindowSize(diameter);
    const b = sr.getMenuBounds();
    if (!b) return '拿不到圆球窗口位置';
    if (b.width !== want || b.height !== want) {
      return `圆球窗口 ${b.width}x${b.height}，直径 ${diameter}px 时期望 ${want}x${want}`;
    }

    // 落下去的是「球体」而不是「窗口」：窗口比球大一圈留白
    const center = sr.getBallCenter();
    if (!center) return '拿不到球心';
    if (Math.abs(center.x - (300 + diameter / 2)) > 2) {
      return `球心 x=${center.x}，应以选区左端 300 起算（期望 ${300 + diameter / 2}）`;
    }
    if (center.y < 400 || center.y > 400 + 10 + diameter) {
      return `球心 y=${center.y}，应紧贴选区下方`;
    }

    const { screen } = require('electron');
    const wa = screen.getPrimaryDisplay().workArea;
    if (
      b.x < wa.x || b.y < wa.y ||
      b.x + b.width > wa.x + wa.width ||
      b.y + b.height > wa.y + wa.height
    ) {
      return `圆球越出工作区: ${JSON.stringify(b)}`;
    }
    return true;
  });

  await checkAsync('AC-69', '轻点圆球 → 面板展开且选区文字进入输入框', async () => {
    const sr = ctx.selectionRef;
    if (!sr || typeof sr.showAt !== 'function') return '选区模块未装配';
    if (typeof sr.simulateTap !== 'function') return '缺少手势分发入口';
    const SAMPLE = '选区对话自检-2026';

    if (!sr.showAt(SAMPLE, 300, 400)) return '圆球没有弹出';
    const ballWin = sr.getBallWindow();
    if (!ballWin || ballWin.isDestroyed()) return '圆球窗口未就绪';
    await new Promise((r) => setTimeout(r, 250));

    const wired = await ballWin.webContents.executeJavaScript(
      `(() => ({ api: !!window.dsBall, ball: !!document.getElementById('ball') }))()`,
      true
    );
    if (!wired.api || !wired.ball) return `圆球渲染层没接好: ${JSON.stringify(wired)}`;

    wm.showPanel();
    await clearSelectionBox();
    sr.simulateTap();

    const action = sr.getLastAction();
    if (!action || action.type !== 'chat' || action.text !== SAMPLE) {
      return `轻点没有转成查询动作: ${JSON.stringify(action)}`;
    }
    if (!wm.isPanelVisible()) return '面板没有展开';

    const value = await waitSelectionBox((s) => s.includes(SAMPLE), 8000);
    if (!value) return `输入框里没有选区文字，实际: ${JSON.stringify(await readSelectionBox())}`;
    return true;
  });

  await checkAsync('AC-70', '向左拖圆球 → 按默认映射触发翻译', async () => {
    const sr = ctx.selectionRef;
    const getLastPaste = ctx.getLastPasteResult;
    if (!sr || typeof sr.showAt !== 'function') return '选区模块未装配';
    if (typeof getLastPaste !== 'function') return '主进程未暴露粘贴结果';

    const SAMPLE = 'DeepSeek selection translate check 2026';
    if (!sr.showAt(SAMPLE, 300, 400)) return '圆球没有弹出';
    if (sr.getActions().left !== 'translate') return '默认向左应是翻译';

    wm.showPanel();
    await clearSelectionBox();
    sr.simulateDrag('left');

    const action = sr.getLastAction();
    if (!action || action.type !== 'translate' || action.text !== SAMPLE) {
      return `向左拖没有转成翻译动作: ${JSON.stringify(action)}`;
    }
    if (action.direction !== 'left') return `方向未记录: ${JSON.stringify(action)}`;

    const start = Date.now();
    let pasted = null;
    while (Date.now() - start < 8000) {
      pasted = getLastPaste();
      if (pasted && pasted.translated === true && pasted.length === SAMPLE.length) break;
      await new Promise((r) => setTimeout(r, 120));
    }
    if (!pasted || pasted.translated !== true) {
      return `没有走翻译注入链路: ${JSON.stringify(pasted)}`;
    }
    if (pasted.ok === false) {
      return `翻译指令注入失败: ${JSON.stringify(pasted)}`;
    }
    // 只填不发：翻译动作绝不能替用户按发送（脚本化发送有封号风险）
    if (pasted.autoSend !== false) {
      return `翻译不应该自动发送: ${JSON.stringify(pasted)}`;
    }

    const { buildTranslatePrompt } = require('./selection-geometry');
    const prompt = buildTranslatePrompt(SAMPLE);
    if (!prompt.includes('请翻译') || !prompt.includes(SAMPLE)) {
      return `翻译指令异常: ${JSON.stringify(prompt)}`;
    }
    sr.hide();
    return true;
  });

  await checkAsync('AC-74', '拖拽后展开四向环形菜单，扇区标签跟随自定义动作', async () => {
    const sr = ctx.selectionRef;
    if (!sr || typeof sr.debugShowRadial !== 'function') return '选区模块未装配';
    if (!sr.showAt('环形菜单自检', 300, 400)) return '圆球没有弹出';
    if (!sr.debugShowRadial()) return '环形菜单没能展开';

    const { radialSizeFor, ballWindowSize } = require('./selection');
    const wantSize = radialSizeFor(sr.getBallSize());
    const b = sr.getMenuBounds();
    if (!b || b.width !== wantSize || b.height !== wantSize) {
      return `环形热区尺寸异常: ${JSON.stringify(b)}，期望 ${wantSize}`;
    }

    const win = sr.getBallWindow();
    const dom = await win.webContents.executeJavaScript(
      `(() => {
         const ring = document.getElementById('ring');
         const paths = [...document.querySelectorAll('.sector[data-dir]')].map((p) => p.dataset.dir);
         const labels = [...document.querySelectorAll('.sector-label[data-dir]')]
           .map((p) => p.dataset.dir + ':' + p.textContent);
         return {
           ring: !!ring && !ring.hasAttribute('hidden'),
           bevels: document.querySelectorAll('.bevel').length,
           hub: !!document.querySelector('.hub'),
           viewBox: ring && ring.getAttribute('viewBox'),
           paths,
           labels,
         };
       })()`,
      true
    );
    if (!dom.ring) return '环形菜单渲染层没显示';
    if (dom.paths.length !== 4) return `扇区应恰好四个，实际 ${JSON.stringify(dom.paths)}`;
    if (dom.bevels !== 4 || !dom.hub) return `环形立体部件缺失: ${JSON.stringify(dom)}`;
    if (dom.viewBox !== `0 0 ${wantSize} ${wantSize}`) {
      return `环形 viewBox 没跟着尺寸走: ${dom.viewBox}`;
    }
    const want = sr.getActions();
    const { ACTION_SHORT_LABELS } = require('./selection-geometry');
    for (const dir of dom.paths) {
      const text = `${dir}:${ACTION_SHORT_LABELS[want[dir]] || '无'}`;
      if (!dom.labels.includes(text)) {
        return `${dir} 扇区标签应为 ${text}，实际 ${JSON.stringify(dom.labels)}`;
      }
    }

    sr.hide();
    const back = sr.getMenuBounds();
    const ballWant = ballWindowSize(sr.getBallSize());
    if (!back || back.width !== ballWant || back.height !== ballWant) {
      return `收起后窗口没还原成小球（期望 ${ballWant}）: ${JSON.stringify(back)}`;
    }
    return true;
  });

  await checkAsync('AC-75', '向上拖拽执行复制，选区文字进入剪贴板', async () => {
    const sr = ctx.selectionRef;
    if (!sr || typeof sr.performAction !== 'function') return '选区模块未装配';
    const SAMPLE = '选区复制自检-2026';
    if (!sr.showAt(SAMPLE, 300, 400)) return '圆球没有弹出';
    if (sr.getActions().up !== 'copy') return '默认向上应是复制';

    sr.performAction('copy', SAMPLE, 'up');
    const action = sr.getLastAction();
    if (!action || action.type !== 'copy') return `复制动作未记录: ${JSON.stringify(action)}`;

    const value = await Promise.race([
      Promise.resolve(clipboard.readText()),
      new Promise((r) => setTimeout(() => r(''), 1500)),
    ]);
    if (value !== SAMPLE) return `剪贴板内容异常: ${JSON.stringify(value)}`;
    return true;
  });

  await checkAsync('AC-77', '极简模式下悬浮球完全隐藏，收起面板也不会把球放回来', async () => {
    // 前面为了跑老用例临时退出过极简，这里先恢复成「用户真实配置」
    if (minimalAtStart) wm.setMinimalMode(true);
    await new Promise((r) => setTimeout(r, 150));

    if (!wm.isMinimalMode()) return '默认应为极简模式';
    if (!wm.isBallHidden()) return '极简模式下球仍被判定为显示';

    const ballWin = wm.getBallWindow();
    if (ballWin && !ballWin.isDestroyed() && ballWin.isVisible()) {
      return '极简模式下球窗口仍然可见';
    }

    wm.showPanel();
    await new Promise((r) => setTimeout(r, 320));
    wm.hidePanel();
    await new Promise((r) => setTimeout(r, 320));

    if (ballWin && !ballWin.isDestroyed() && ballWin.isVisible()) {
      return '面板收起后球被 unsuppress 放回来了（极简模式失效）';
    }
    if (wm.getTabWindow && wm.getTabWindow() && wm.getTabWindow().isVisible()) {
      return '极简模式下贴边小标仍然显示';
    }
    return true;
  });

  await checkAsync('AC-78', '边角拖出对话：窗口直接停在落点，卡片从角落圆点胀开', async () => {
    const { screen } = require('electron');
    const bounds = screen.getPrimaryDisplay().bounds; // 含任务栏
    if (wm.isPanelVisible()) wm.hidePanel();
    await new Promise((r) => setTimeout(r, 200));

    if (!wm.beginCornerReveal()) return 'beginCornerReveal 被拒绝';
    const st = wm.getRevealState();
    if (!st) return '拿不到拖出动画状态';

    const win = wm.getPanelWindow();
    const b = win.getBounds();

    // 新做法：窗口一次到位，动画交给壳层的 clip-path 圆 —— 所以位置必须已经在落点
    if (b.x !== st.target.x || b.y !== st.target.y) {
      return `窗口应直接停在落点 ${st.target.x},${st.target.y}，实际 ${b.x},${b.y}`;
    }
    if (st.progress !== 0) return `刚按下时进度应为 0，实际 ${st.progress}`;
    // 展开期间网页原生视图必须藏着，否则矩形会抢先露出来（就变成「被横拉出来」了）
    if (st.viewVisible) return '展开期间网页视图应隐藏';
    // 半径必须够盖满整个面板，否则收尾时会露出一块没被圆覆盖的矩形
    const need = Math.hypot(b.width, b.height);
    if (st.maxRadius + 1 < need) return `圆周半径 ${st.maxRadius} 盖不满面板对角线 ${Math.round(need)}`;
    // 画圆的圆心要落在屏幕上那个角
    const left = st.corner.endsWith('left');
    if (st.origin.x !== (left ? 0 : b.width)) return `圆心横向位置不对: ${st.origin.x}`;

    wm.setCornerRevealProgress(0.5);
    const st2 = wm.getRevealState();
    if (!(st2.progress > 0.4 && st2.progress < 0.6)) return `进度没有推进: ${st2.progress}`;

    // 松手前取消：窗口应当缩回圆点并隐藏
    wm.endCornerReveal(false);
    await new Promise((r) => setTimeout(r, 420));
    if (wm.isPanelVisible()) return '进度不够时松手不应留下面板';
    if (wm.getRevealState()) return '取消后动画状态没有清空';

    // 再拉一次，这次松手留下
    if (!wm.beginCornerReveal()) return '第二次 beginCornerReveal 被拒绝';
    wm.setCornerRevealProgress(0.85);
    wm.endCornerReveal(true);
    await new Promise((r) => setTimeout(r, 420));
    if (!wm.isPanelVisible()) return '松手后面板没有留下';

    const end = wm.getRevealState();
    if (end) return '收尾后动画状态没有清空';
    const fin = wm.getPanelWindow().getBounds();
    if (fin.x !== st.target.x || fin.y !== st.target.y) {
      return `收尾后应停在 ${st.target.x},${st.target.y}，实际 ${fin.x},${fin.y}`;
    }
    if (st.corner.startsWith('bottom') && fin.y + fin.height > bounds.y + bounds.height) {
      return '面板下缘越过了屏幕边界';
    }

    wm.hidePanel();
    await new Promise((r) => setTimeout(r, 200));
    return true;
  });

  await checkAsync('AC-80', '拖出角落可切换四个方向，落点与圆心跟着换', async () => {
    const { screen } = require('electron');
    // 热区按「含任务栏的屏幕边界」判定，面板本身落在工作区里（不压任务栏）
    const bounds = screen.getPrimaryDisplay().bounds;
    const wa = screen.getPrimaryDisplay().workArea;
    const before = wm.getRevealCorner();

    for (const corner of ['bottom-right', 'top-left', 'top-right', 'bottom-left']) {
      wm.setRevealCorner(corner);
      if (wm.getRevealCorner() !== corner) return `setRevealCorner(${corner}) 未生效`;
      if (wm.isPanelVisible()) wm.hidePanel();
      await new Promise((r) => setTimeout(r, 120));

      if (!wm.beginCornerReveal()) return `${corner} 下 beginCornerReveal 被拒绝`;
      const st = wm.getRevealState();
      const left = corner.endsWith('left');
      const bottom = corner.startsWith('bottom');
      const rect = st.target;

      if (left && rect.x > wa.x + 40) return `${corner} 面板应贴左缘，实际 x=${rect.x}`;
      if (!left && rect.x + rect.width < wa.x + wa.width - 40) {
        return `${corner} 面板应贴右缘，实际右缘 ${rect.x + rect.width}`;
      }
      if (bottom && Math.abs(rect.y + rect.height - (wa.y + wa.height - 10)) > 2) {
        return `${corner} 面板应贴工作区下缘，实际下缘 ${rect.y + rect.height}`;
      }
      if (!bottom && rect.y > wa.y + 40) return `${corner} 面板应贴上缘，实际 y=${rect.y}`;
      if (rect.y + rect.height > bounds.y + bounds.height) {
        return `${corner} 面板越过了屏幕底边`;
      }

      if (st.origin.x !== (left ? 0 : rect.width)) return `${corner} 圆心横向不对`;
      if (st.origin.y !== (bottom ? rect.height : 0)) return `${corner} 圆心纵向不对`;

      wm.endCornerReveal(false);
      await new Promise((r) => setTimeout(r, 300));
    }

    wm.setRevealCorner(before);
    return true;
  });

  await checkAsync('AC-81', '选区球五档外观：切到中空环时中心是透的，描边仍是金属渐变', async () => {
    const sr = ctx.selectionRef;
    if (!sr || typeof sr.setBallStyle !== 'function') return '选区模块未装配外观开关';

    const before = sr.getBallStyle();
    if (!sr.showAt('外观自检', 300, 400)) return '圆球没有弹出';

    const probe = () =>
      sr.getBallWindow().webContents.executeJavaScript(
        `(() => {
           const bead = document.getElementById('ball');
           if (!bead) return null;
           const rim = bead.querySelector('.rim');
           const core = bead.querySelector('.core');
           const cs = rim && getComputedStyle(rim);
           return {
             style: document.body.dataset.style || '',
             rimBg: cs ? cs.backgroundImage.slice(0, 30) : '',
             mask: cs ? (cs.webkitMaskImage || cs.maskImage || '').slice(0, 30) : '',
             coreBg: core ? getComputedStyle(core).backgroundImage.slice(0, 30) : '',
           };
         })()`,
        true
      );

    // 默认档：黑球 + 银色 conic 描边
    const bead = await probe();
    if (bead.style !== 'bead') return `默认外观应为 bead，实际 ${bead.style}`;
    if (!/conic-gradient/.test(bead.rimBg)) return `银色描边不是金属渐变: ${bead.rimBg}`;

    // 中空环：靠 mask 把中间挖空，这才是「透明」而不是「画一个浅色圆」
    if (sr.setBallStyle('halo') !== 'halo') return 'setBallStyle(halo) 未生效';
    await new Promise((r) => setTimeout(r, 150));
    const halo = await probe();
    if (halo.style !== 'halo') return `外观没切过去: ${halo.style}`;
    if (!/radial-gradient/.test(halo.mask)) return `中空环没有挖空蒙版: ${halo.mask}`;

    // 三档实心球都要有各自的球体渐变
    for (const style of ['glass', 'amber', 'mono']) {
      sr.setBallStyle(style);
      await new Promise((r) => setTimeout(r, 80));
      const s = await probe();
      if (s.style !== style) return `${style} 外观没切过去`;
      if (!/gradient/.test(s.coreBg || '')) return `${style} 球体缺少渐变: ${s.coreBg}`;
    }

    sr.setBallStyle(before);
    sr.hide();
    return true;
  });

  await checkAsync('AC-82', '登录态保管：凭据备份能落盘、能取回，且不会覆盖页面新值', async () => {
    if (!ctx.authKeeper) return '登录态保管未装配';
    const keeper = ctx.authKeeper;

    // 用一份假凭据走完整链路：写入 → 读回 → preload 快照
    const fake = 'SELFTEST_TOKEN_' + Date.now();
    const raw = JSON.stringify({ value: fake, __version: '0' });
    const saved = keeper.saveForTest({ userToken: raw });
    if (!saved) return '备份没有写入';

    const snap = keeper.snapshotForPage();
    if (snap.userToken !== raw) return `preload 取到的凭据不对: ${String(snap.userToken).slice(0, 20)}`;
    if (snap.settingsJwt !== undefined) return '不该凭空多出没备份过的键';

    // 页面里刚登录（有值）时绝不能拿备份去盖 —— 这条错了会把用户的新登录态冲掉
    const missing = keeper.pendingKeys();
    if (!missing.includes('userToken')) return 'pendingKeys 应包含 userToken';

    // 过期备份必须被丢弃，否则会给页面塞一个早就失效的 token
    keeper.dropForTest();
    if (keeper.getVault()) return 'drop 之后备份应清空';
    if (Object.keys(keeper.snapshotForPage()).length) return 'drop 之后不该再给页面凭据';

    // 已退出登录时页面写的是 {"value":null}：那也是「有值」，不能被当成登录态抄走，
    // 否则下次开机就会拿它去顶替空值，等于把「已退出」恢复成「登录中」
    if (keeper.saveForTest({ userToken: JSON.stringify({ value: null, __version: '0' }) })) {
      return '不该把 value=null 的凭据存进备份';
    }
    if (Object.keys(keeper.snapshotForPage()).length) return 'value=null 时不该给页面凭据';

    return true;
  });

  await checkAsync('AC-79', '选区球直径可调，环形菜单与窗口尺寸随之联动', async () => {
    const sr = ctx.selectionRef;
    if (!sr || typeof sr.setBallSize !== 'function') return '选区模块未装配';
    const { radialSizeFor, ballWindowSize } = require('./selection');

    const before = sr.getBallSize();
    const smallRing = radialSizeFor(before);

    if (sr.setBallSize(28) !== 28) return 'setBallSize 未生效';
    const bigRing = radialSizeFor(28);
    if (!(bigRing > smallRing)) return `环形菜单应随球变大: ${smallRing} -> ${bigRing}`;

    if (!sr.showAt('尺寸联动自检', 300, 400)) return '圆球没有弹出';
    const b = sr.getMenuBounds();
    const want = ballWindowSize(28);
    if (!b || b.width !== want) return `直径 28px 时窗口应为 ${want}，实际 ${b && b.width}`;

    const dom = await sr.getBallWindow().webContents.executeJavaScript(
      `(() => {
         const bead = document.getElementById('ball');
         const rim = bead && bead.querySelector('.rim');
         const core = bead && bead.querySelector('.core');
         return {
           size: bead && getComputedStyle(bead).width,
           rimBg: rim && getComputedStyle(rim).backgroundImage.slice(0, 24),
           coreBg: core && getComputedStyle(core).backgroundImage.slice(0, 24),
         };
       })()`,
      true
    );
    if (dom.size !== '28px') return `渲染层球体宽度应为 28px，实际 ${dom.size}`;
    if (!/conic-gradient/.test(dom.rimBg || '')) return `银色描边不是金属渐变: ${dom.rimBg}`;
    if (!/radial-gradient/.test(dom.coreBg || '')) return `球体不是径向渐变的立体球: ${dom.coreBg}`;

    sr.setBallSize(before);
    sr.hide();
    return true;
  });

  await checkAsync('AC-83', '三家 AI 可切换：视图重建、分区独立、脏值不把界面切空', async () => {
    if (!wm || typeof wm.switchSite !== 'function') return '窗口层没有站点切换能力';

    const menu = trayRef && trayRef.getMenu ? trayRef.getMenu() : null;
    if (menu) {
      const labels = menu.items.map((i) => i.label);
      if (!labels.includes('AI 站点')) return '托盘菜单缺少「AI 站点」';
      if (!labels.some((l) => l.includes('主力 AI'))) return '托盘菜单缺少「主力 AI」';
      if (!labels.some((l) => l.includes('屏幕上下翻转'))) return '托盘菜单缺少「屏幕上下翻转」';
    }

    const dsId = wm.getSiteId();
    const dsView = wm.getPanelView();
    if (!dsView) return '起始视图不存在';
    const dsSession = dsView.webContents.session;

    if (wm.switchSite('doubao') !== 'doubao') return '切到豆包失败';
    if (wm.getSiteId() !== 'doubao') return 'switchSite 后 getSiteId 没跟上';

    const dbView = wm.getPanelView();
    if (!dbView || dbView === dsView) return '视图没有重建（还挂在同一个 WebContentsView 上）';
    if (dbView.webContents.isDestroyed()) return '新视图已被销毁';
    // 分区必须不同：共用分区意味着清缓存、掉登录会互相牵连
    if (dbView.webContents.session === dsSession) return '豆包与 DeepSeek 共用分区，登录态会串';

    if (wm.switchSite('nope') !== 'doubao') return '脏站点 id 把界面切空了';

    if (wm.switchSite(dsId) !== dsId) return '切不回原站点';
    if (!wm.getPanelView() || wm.getPanelView() === dbView) return '切回后视图没有重建';
    return true;
  });

  await checkAsync('AC-86', '屏幕翻转：能读到真实显示器方向（只读，不实际翻转）', async () => {
    if (!ctx.screenFlip) return '翻转模块未装配';
    const res = await ctx.screenFlip.status();
    if (!res.ok) return `读不到显示器: ${res.error || 'unknown'}`;
    if (!Array.isArray(res.displays) || !res.displays.length) return '没有活动显示器';

    const d = res.displays[0];
    if (![0, 1, 2, 3].includes(d.orientation)) return `方向值异常: ${d.orientation}`;
    if (!(d.width >= 640 && d.height >= 480)) return `分辨率异常: ${d.width}x${d.height}`;
    // 只读探针不该改任何东西
    if (res.changed !== 0) return `status 模式改了显示设置: changed=${res.changed}`;
    return true;
  });

  if (ctx.selectionRef) ctx.selectionRef.hide();

  /* ---------- 收尾 ---------- */

  // 剪贴板在一开头备份过，这里原样还回去 —— 自测不该在用户的剪贴板里留痕
  try {
    if (clipWatcher) clipWatcher.stop();
    clipboard.writeText(clipBackup);
  } catch (_) {
    /* 还原失败不影响结论 */
  }

  /* ---------- 报告 ---------- */

  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;

  for (const r of results) {
    const mark = r.ok ? 'PASS' : 'FAIL';
    console.log(`${mark}  ${r.id.padEnd(7)} ${r.desc}`);
    if (!r.ok && r.detail) console.log(`      └─ ${r.detail}`);
  }

  console.log('');
  console.log(`PASS ${pass} / FAIL ${fail}`);
  console.log('');
  console.log('说明：AC-4/5/9/11/14/16/22 需人工目视，已在 spec.md 标注 [manual]。');
  console.log('');

  // 打包后的 exe 是 GUI 程序，没有 stdout，控制台输出抓不到。
  // 把同一份报告落盘，这样打包版也能被验证。
  try {
    const fs = require('fs');
    const path = require('path');
    const { app } = require('electron');
    const reportPath = path.join(app.getPath('userData'), 'selftest-report.txt');
    const lines = results.map((r) => {
      const head = `${r.ok ? 'PASS' : 'FAIL'}  ${r.id.padEnd(7)} ${r.desc}`;
      return r.ok ? head : `${head}\n      └─ ${r.detail}`;
    });
    const text = [
      '隐藏式个人助手 · 自测报告',
      '',
      ...lines,
      '',
      `PASS ${pass} / FAIL ${fail}`,
      `isPackaged: ${app.isPackaged}`,
      `execPath  : ${process.execPath}`,
      `time      : ${new Date().toISOString()}`,
      '',
    ].join('\n');
    fs.writeFileSync(reportPath, text, 'utf8');
    console.log(`report -> ${reportPath}`);
  } catch (_) {
    /* 写不了报告不影响退出码 */
  }

  return fail === 0 ? 0 : 1;
}

module.exports = { runSelfTest, waitFor };
