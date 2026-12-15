# 任务规范 — DeepSeek 桌面悬浮球

- 版本：v1.0
- 对应设计：`design.md` v1.0

拆解判据：**一个任务 = 一个可独立验证的交付物**。凡必须联调多个模块才能验证的，一律重切。

---

## 任务清单

### T1 项目骨架与依赖

- **产出**：`package.json`、已安装的 `electron@45.x`
- **输入**：Node 22（已确认）
- **依赖**：无
- **验收**：`npx electron --version` 输出 `v45.x`，退出码 0

### T2 状态持久化模块

- **产出**：`src/main/state.js`（纯 Node，不 require electron）
- **输入**：文件路径、默认值
- **依赖**：无
- **验收**：`node test/state.test.js`
  - 写入 `{x:100,y:100}` 再读取，差值 ≤ 5px（AC-23）
  - 文件内容为 `"{坏JSON"` 时返回默认值且不抛异常（AC-24）
  - 字段缺失时补默认值

### T3 定位与吸附算法

- **产出**：`src/main/geometry.js`（纯函数，不依赖 electron）
- **输入**：球矩形、屏工作区、面板尺寸
- **依赖**：无
- **验收**：`node test/geometry.test.js`
  - 球在右半屏 → panelX + panelW ≤ ballX（AC-10）
  - 球在左半屏 → panelX ≥ ballRight
  - 面板纵向始终夹在工作区内
  - 球拖出屏幕 → 返回坐标保证 ≥ 一半面积在屏内（AC-6）
  - 距边缘 10px → 吸附后距边缘 ≤ 24px（AC-5）

### T4 托盘图标资源

- **产出**：`assets/icon.png`（32×32）、`scripts/make-icon.js`
- **输入**：无（纯代码生成，不依赖外部素材）
- **依赖**：无
- **验收**：生成后文件非空，`nativeImage.createFromPath` 的 `isEmpty()` 为 false

### T5 球窗口与渲染层

- **产出**：`src/main/index.js`（最小启动）、`src/main/windows.js`（仅球）、
  `src/preload/ball.js`、`src/renderer/ball/*`
- **输入**：−59
- **依赖**：T1、T2
- **验收**：启动后屏幕出现圆形球；
  `selftest` 断言：`transparent===true`、`frame===false`、`isAlwaysOnTop()===true`、
  `isSkipTaskbar()===true`（AC-1/2/3）

### T6 面板窗口与 DeepSeek 装载

- **产出**：`src/main/windows.js`（加面板）、`src/main/panel-view.js`、
  `src/preload/panel.js`、`src/renderer/panel/*`
- **输入**：T5
- **依赖**：T5、T3
- **验收**：调用 `togglePanel()` 后面板可见（AC-7/8）；
  面板尺寸 420×680（AC-12）；子视图 URL 含 `chat.deepseek.com`（AC-13）；
  `nodeIntegration===false && contextIsolation===true`（AC-17）

### T7 拖动、点击与吸附

- **产出**：`ball` 渲染层的指针逻辑 + `windows.js` 的 `moveBallTo` / `snapBall`
- **输入**：T3、T5
- **依赖**：T3、T5
- **验收**：手动拖动 200px 后球移动（AC-4）；拖动不展开面板（AC-9）；
  拖到右边缘吸附（AC-5）

### T8 常驻能力（托盘 / 快捷键 / 单实例）

- **产出**：`src/main/tray.js`、`main/index.js` 中的 `requestSingleInstanceLock`
  与 `globalShortcut`
- **输入**：T4、T6
- **依赖**：T4、T6
- **验收**：`Tray` 实例存在（AC-18）；菜单含三项（AC-19）；
  面板隐藏后进程存活（AC-20）；`Ctrl+Shift+D` 注册返回 true（AC-21）

### T9 自测套件与收尾

- **产出**：`src/main/selftest.js`、`test/*.test.js`、`README.md`
- **输入**：T1–T8
- **依赖**：T2、T3、T5、T6、T8
- **验收**：`npm test` 全部纯函数断言通过；`npm run selftest` 输出
  `PASS n / FAIL 0` 且退出码 0

### T10 开机自启

- **产出**：`src/main/autolaunch.js`、`tray.js` 中的 checkbox 菜单项
- **输入**：T8（托盘）
- **依赖**：T8
- **验收**：`selftest` 断言
  - 菜单含 `checkbox` 类型且 label 为「开机自启」（AC-25）
  - 开启后 `getLoginItemSettings().openAtLogin === true`（AC-26）
  - 关闭后为 `false`（AC-27）
  - 勾选态读自系统而非本地文件（AC-28）
  - 自启启动时不展开面板（AC-29）

### T11 打包与产物验证

- **产出**：`dist/` 下的 NSIS 安装包、`package.json` 中的 `build` 配置
- **输入**：T10（自启需固定路径，见 design ADR-7）
- **依赖**：T10
- **验收**：
  - `npm run dist` 退出码 0，`dist/` 下存在 `.exe`（AC-30）
  - 安装后连续两次启动，`process.execPath` 一致（AC-31）
  - 控制面板可见卸载项（AC-32）
  - 打包版能正常加载 DeepSeek 页面（复用 selftest）

---

### T12 娘化形象图标

**产出**：`scripts/make-avatar.js`、`assets/{avatar,app,icon,icon@2x}.png`、`assets/icon.ico`、
`src/renderer/{ball,panel}/face.png`

**验收**：`AC-37`（人工目视三档尺寸 + 透明边缘）

**要点**：
- 原图存 `_src-art/`，脚本总是取最新一张，避免每次改图都要改代码
- 圆形遮罩在原始 1024 分辨率上做，之后才降采样 —— 反过来会得到毛边
- 渲染层单独存一份 `face.png`：页面 CSP 是 `img-src 'self'`，跨目录引用会被拦

**边界**：只产出位图，不涉及布局。球与工具条怎么用这些图属于 T5/T6。

---

### T13 剪贴板识别与一键填入

**产出**：`src/main/clipboard.js`、`src/main/injector.js`、工具条按钮、IPC 三件套

**验收**：`AC-33` / `AC-34` / `AC-35` / `AC-36`

**要点**：
- 注入函数要被序列化进页面执行，因此**不能引用任何外部变量**
- 按单行/多行分流：单行整体替换，多行追加；两者写反会丢用户草稿
- 成功判据是「页面值真的变了」，而不是相信 `execCommand` 的返回值
- 自测会改写系统剪贴板，必须先备份、测完原样还原

**边界**：不实现图片/文件粘贴，只处理纯文本。

### T14 圆角形状模块（消除黑边）

- **交付**：`src/main/shape.js` —— `roundedRectRects(w,h,r,step)` 纯函数，
  用阶梯矩形逼近圆角；`isPointInShape` 供断言使用。
- **验证**：`node test/shape.test.js`（9 条：角点在形状外、圆角内沿不被误裁、
  左右对称、纵向连续无空洞、半径收敛）。
- **前置结论**：`scripts/probe-shape.js` 已证明 `win.setShape` 能裁掉原生子视图。

### T15 面板去黑边 + 视图零内缩

- **交付**：`windows.js` 中 `applyRoundedShape()`、`layoutView()`（x=0、宽=窗宽）；
  `panel.css` 去掉 `.card` 的边框/阴影/圆角。
- **验证**：AC-39（视图 bounds 与内容区一致）。

### T16 主窗口（类豆包）与视图移交

- **交付**：`createMainWindow()` / `showMain()` / `hideMain()`；`hostView()` 在面板与主窗口之间
  移交同一个 `WebContentsView`；`panel/index.html` 增「在主窗口打开」按钮；
  托盘与悬浮球右键菜单加「打开主窗口」。
- **验证**：AC-40 / AC-41 / AC-42 / AC-43。

### T17 四角缩放

- **交付**：`geometry.resizeFromCorner()` 纯函数；渲染层 18px 四角手柄 + IPC；
  Shift 锁比例；主窗口尺寸持久化。
- **验证**：`node test/geometry.test.js`（5 条）+ AC-42。

### T18 球尺寸可调

- **交付**：`state.js` 增 `ballSize`（v2）；`windows.setBallSize()`；
  托盘与球右键菜单的四档单选项；`ball.css` 用 `calc(100% - 10px)` 自适应。
- **验证**：AC-49 + `test/state.test.js` 的尺寸夹取断言。

### T19 贴边隐藏与 deepseek 文字小标

- **交付**：`src/main/edge.js`（纯函数：贴边判定、隐藏坐标、还原坐标、小标矩形与朝向）；
  `tabWindow` + `renderer/edge/*`（SVG 矢量文字，横排/竖排，悬停变蓝）；
  球渲染层 `mouseleave` 上报；托盘「贴边自动收起」开关。
- **验证**：AC-44 / AC-45 / AC-46 / AC-47 / AC-48 + `node test/edge.test.js`（12 条）。

---

### T20 打包版可验收 + 主窗口按钮去重（返工）

这轮暴露的两个问题都只在「打包后」才出现，源码模式完全正常，因此必须写进任务清单：

- **交付**：
  1. `src/main/index.js`：开关支持环境变量（`DEEPSEEK_SELFTEST` / `DEEPSEEK_DEMO` /
     `DEEPSEEK_MAIN` / `DEEPSEEK_EDGE`），因为打包 exe 会把 `--selftest` 判为 `bad option`；
     `runSelfTest` 调用处加 try/catch 并写 CRASH 行，避免静默挂死。
  2. `src/main/selftest.js`：进度实时 `appendFileSync` 到 `selftest-progress.log`
     （GUI 子系统没有 stdout，卡住时只能靠它定位）。
  3. `src/renderer/panel/panel.css`：`body.mode-main #btn-hide { display: none }`
     —— 主窗口右上角已有系统绘制的最小化按钮，自绘「收起」会造成两个减号并排。
- **验证**：打包版与安装版各自 `PASS 33 / FAIL 0`；主窗口右上角只剩一组系统按钮（截图 5 倍放大确认）。

---

### T21 外观融合 / 圆角 / 贴边缺陷 / 球尺寸 / 小标风格（返工 v0.4）

用户一次性提了五件事，其中两件是「之前就该做对」的：圆角有锯齿、关面板后不贴边。

- **交付**：
  1. `src/main/windows.js` `applyPanelRadius()`：改用 `View.setBorderRadius()`（合成层抗锯齿），
     顺手 `win.setShape([])` 清掉历史阶梯形状；`setShape` 只作 API 缺失时的兜底。半径 14 → 16。
  2. `src/renderer/panel/panel.css`：整份改为 CSS 变量驱动，默认浅色额头，
     `body.theme-dark` 切深色；`.card` 补 `border-radius` 与内容同色。
  3. `src/preload/page.js`（新增）+ `windows.js setTheme()`：读网页背景亮度上报，
     主进程广播给壳层、同步视图底色与主窗口 `titleBarOverlay`。
  4. `windows.js`：新增 `lastEdge`，`hidePanel()` 结尾重新调度；`scheduleEdgeHide()`
     判据改成 `detectEdge(...) || lastEdge`；拖动与 `setBallPosition` 时清空。
  5. `state.js`：档位改为 36/48/60/72/88/104，范围 32~128；新增 `tabStyle`（v3 状态）。
  6. 球上 `Ctrl+滚轮` 无级微调（`preload/ball.js` + `ball.js` + `index.js nudgeBallSize`）。
  7. `renderer/edge/*` + `tray.js` + 球右键菜单：四种小标风格，切换即时生效。
- **验证**：AC-51（贴边回归）/ AC-52（风格切换）/ AC-53（主题驱动）自动通过；
  AC-54 人工目视 —— 圆角 8 倍放大无台阶、接缝无缺口、四种风格在深浅底板上均可读。
- **顺带修**：`AC-1` 的角落 alpha 判据从「严格 0」放宽到「≤16」，
  因为迷你档（球体 26px）时 14px 的柔光阴影会溢到窗口角落，残留 alpha=3，
  视觉上完全不可见，原来的断言会把正常现象判成失败。

---

### T22 小面板可拉可挪可置顶（v0.5）

用户主要用小面板，而它之前完全不能改大小，也不能移动；顺带把「回到首页」换成置顶。

- **交付**：
  1. `src/main/windows.js`：新增 `panelSize` / `panelPos` 两个状态，
     `resolvePanelRect()`（用户摆过就沿用，否则贴球）+ `applyPanelRect()`（程序化摆放时
     记时刻，供 `moved` 事件区分用户拖动）+ `persistPanelBounds()`（防抖落盘）。
  2. `windows.js`：`beginPanelResize/movePanelResize/endPanelResize`，
     坐标一律取 `screen.getCursorScreenPoint()`；重复 `pointerdown` 1.5s 内忽略。
  3. `src/preload/page.js`：注入 `#wb-resize-layer`（6px 左/右/底带 + 14px 底角带），
     只上报手柄名；`page:resize-layer` 开关只在面板形态生效。
  4. `src/renderer/panel/index.html` + `panel.css` + `panel.js`：`#btn-home` → `#btn-pin`
     （置顶，`aria-pressed` 高亮）；`.bar` 整条 `-webkit-app-region: drag`，
     `.bar button` 显式 `no-drag`。
  5. `state.js`：`panelSize` / `panelPos` / `panelOnTop` / `mainOnTop`，脏数据回退，旧文件自动补齐。
  6. `windows.js`：`setPanelOnTop/togglePanelOnTop/setMainOnTop`，
     面板展开 `suppressBall()`、关闭 `unsuppressBall()`；`showMain()` 时把球放回。
  7. `tray.js` + 球右键菜单：新增「小窗口置顶」勾选项。
- **验证**：AC-55（拖拽改尺寸与最小尺寸）/ AC-56（置顶切换）/ AC-57（球随面板收起）/
  AC-58（手柄作用域）/ AC-59（状态归一）自动通过；AC-60 用真实鼠标拖工具条确认。
  另用真实鼠标实测：右缘 420→340（x 不变）、底边 680→600、左缘 340→390（右缘不变）、
  底角同时改宽高，全部精确到 1px。
- **踩坑**：网页层上报 `screenX/screenY` 会漂（详见 design.md ADR-21）。

---

### T23 现场缺陷修复：拖球变大 + 剪贴板点了没反应（v0.5.1）

两条只在「别人的电脑」上暴露的问题：一条与环境（分数缩放）有关，一条是纯遗漏。

- **缺陷 1（拖球变大）**：
  1. `windows.js` 新增 `placeBall(x, y)`，内部 `setBounds({ x, y, width: ballSize, height: ballSize })`；
     球的所有位移（拖动 / 贴边收起 / 唤回 / 尺寸切换）全部改走它，删掉 `setPosition` 调用。
  2. `createBall()` 加 `resize` 兜底：尺寸偏离 `ballSize` 超过 2px 就按回去，带 120ms 静默期防自触发。
  3. `scripts/probe-dpi-drag.js`：125% / 175% 下对比 `setPosition` 与 `setBounds` 20 次移动的尺寸漂移。
  4. AC-62 守住「移动 ≠ 改尺寸」。
- **缺陷 2（剪贴板）**：
  1. `panel.js` 补上 `#btn-clip` 的 `click` 绑定（原来根本没绑，点了没反应）。
  2. 按钮改成常驻 + 灰态，点空剪贴板会明确说原因；`panel.css` 加 `.clip.muted`。
  3. `clipboard.js`：`readText()` 为空时用 `readHTML()` 抽文字；新增 `image` 状态说明「剪贴板里是图片」。
  4. `src/main/html-text.js`：把 `stripHtml` 拆成不依赖 Electron 的纯函数，`test/clipboard.test.js` 覆盖 7 条。
  5. `injector.js`：成功判据从「值变了」改成「值里包含这段文字」，中文输入法组合态下会被兜住。
- **验证**：AC-61（真点按钮走全链路）/ AC-62 通过；`npm test` 60 passed；源码版 / 免安装版 /
  安装版自测均 42/42；真实鼠标点按钮，中英文各验收一次（`_shots/fix-paste-ok.png`、`fix-paste-cn.png`）。

---

## T25 选区圆球 + 四向环形菜单（v1.2.0）

- **范围**：把横向双按钮菜单换成 48px 圆球；轻点 = DS 查询；拖拽展开 200px 四扇区环形菜单，
  默认左翻译 / 上复制 / 下粘贴 / 右删除，四向动作可通过球右键与托盘自定义并持久化。
- **落地**：`selection-geometry.js` 方向判定与动作归一；`selection.js` 手势状态机与轮询光标；
  `renderer/selectball/*` 纯展示层；`state.radialActions`；`radial-menu.js` 共用菜单模板。
- **坑**：uiohook 按住左键时不投递 `mousemove`，自测用内部函数绕过导致全绿但真机不动；
  改为主进程 `setInterval` 轮询 `screen.getCursorScreenPoint()`（见 ADR-24）。
- **验证**：`npm test` 72 passed；源码版 / 免安装 / 安装版自测各 47/47；
  真实鼠标四方向逐一验收（翻译 / 删除 / 复制 / 粘贴均作用于原程序）；
  环形展开截图 `_shots/v12-radial-left3.png`。

---

## T26 圆球 3D 化 + 极简模式 / 左下角拖出（v1.3.0）

- **范围**：圆球改 3D（黑球 + 银边）、直径缩到 10px 并可调、环形菜单随之缩放且立体化；
  新增极简模式（悬浮球完全隐藏）与「左下角拖拽拉出对话」手势（带顺滑动画）。
- **落地**：
  1. `selection-geometry.js`：`normalizeBallSize` / `ballWindowSize` / `radialSizeFor` /
     `ballWindowRect` / `cornerZone` / `cornerProgress` / `smoothStep` / `easeOutCubic`，
     全部纯函数，单测覆盖。
  2. `selection.js`：直径与环形尺寸改为状态量；`setBallSize()` 热更新；新增左下角手势状态机
     （16ms 轮询，`onCornerStart/Move/End` 三个回调把渲染交给 windows.js）。
  3. `windows.js`：`setMinimalMode` / `beginCornerReveal` / `setCornerRevealProgress` /
     `endCornerReveal`，位置插值动画（ADR-25）。
  4. `renderer/selectball/*`：球体改为 `.rim`（conic 银边）+ `.core`（径向黑球）+ `.glint`（高光）；
     环形改为 SVG 四块金属板 + 倒角 + 球窝，`viewBox` 与字号按直径现算。
  5. `state.js`：`selectionBallSize` / `minimalMode`（默认开）/ `cornerReveal`；`tray.js` 与
     球右键菜单同步三项开关。
- **坑**：
  1. 扇区标签用「DS 翻译」时 96px 环会被窗口边缘裁掉一半 → 环里改用两字短标签
     （`ACTION_SHORT_LABELS`），菜单项仍是完整说法。
  2. 环形一开始把球窝画成半径 0.325×d 的大圆，四块板只剩一圈细边，看着像「大黑盖套细圈」→
     球窝缩小到 `max(球半径+5, 0.16×d)`，四块板从球窝铺到外缘。
  3. 球窗口原来按球体大小，缩到 10px 后点不准；改成「窗口 = 直径 + 12px 留白 + 整窗鼠标穿透」，
     命中判定用球心半径（ADR-26）。
  4. 极简模式默认开启后，一串「球可见」的老用例全红（AC-1/3/21/29/NFR-1/51/57）→
     自测里临时退出极简跑老用例、到 AC-77 前恢复，而不是把老用例删掉。
- **验证**：`npm test` 78 passed；源码版自测 50/50；视觉核对 `_shots/select-preview.png`
  （球 8/10/16/28 与环 96/140 的 3~10 倍放大对照）。

---

## T27 任务栏边角拖出 + 圆点展开 + 多外观 + 记住登录态（v1.4.0）

- **范围**：① 热区改按含任务栏的屏幕边界判定，四个角可选；② 展开动画从「挪窗口」改为
  「壳层 clip-path 圆从圆点胀开」；③ 选区球五档外观 + 球→环的形变；④ 修「重启后要重新登录」。
- **落地**：
  1. `selection-geometry.js`：`normalizeCorner` / `CORNER_OPTIONS` / `cornerInward` /
     `screenCorner` / `revealTargetRect` / `revealOrigin` / `revealRadius`，
     `cornerZone`/`cornerProgress` 增加 `corner` 参数（默认左下，老调用不用改）；
     新增 `BALL_STYLES` / `normalizeBallStyle`。
  2. `selection.js`：`getCorner`/`getCornerBounds` 由上层注入；按下时按光标所在屏的
     **完整边界**判热区；松手阈值不变。
  3. `windows.js`：`setRevealCorner`/`getRevealCorner`；`beginCornerReveal` 直接把窗口摆到落点、
     `panelView.setVisible(false)`、整窗穿透，再用 `panel:reveal` 推 `{progress, origin, maxRadius}`；
     `finishRevealOpen` 先铺满圆再撤裁切、再显示视图（顺序反了会闪矩形）。
  4. `preload/panel.js` + `renderer/panel/panel.js`：订阅 `panel:reveal`，落 `--rv-r/--rv-x/--rv-y`
     与圆点自身的 `--rv-orb/--rv-orb-o`。
  5. `renderer/selectball/*`：`body[data-style]` 五档外观（中空环用 `mask` 真挖空）；
     `playMorph()` 触发 220ms 的球→环形变。
  6. `src/main/auth.js`（新）：凭据备份 + 启动回填 + 退出刷盘；`windows.js` 加 `loadWhenOnline`；
     `index.js` 在**建视图之前**注册 `page:auth-vault` 同步通道。
- **坑**：
  1. `{"value":null}` 也是「有值」的字符串，第一版备份直接把「已退出」存成了「已登录」→
     加 `usableToken()`，JSON 里 `value` 必须是非空字符串。
  2. 探针里给每个状态各开一个 140×140 透明窗口，窗口全在 (40,40) 互相遮挡 →
     Chromium 节流动画，拍出来的环形全是冻在首帧的空图。改为单窗口 + `getAnimations()`
     定格 `currentTime`。
  3. 隐藏窗口的第一次 `capturePage` 会拿到上屏前的旧帧（展开进度 0 拍出来是整块面板）→
     先预热拍一帧再进入循环。
  4. 圆点尺寸不能跟裁切半径一起长：进度到 42% 时它是一张 671px 的黑饼，把卡片压成灰雾 →
     `--rv-orb` 单独算、封顶 72px，且 30% 内淡出。
  5. 自测里 AC-80 一开始拿 `bounds`（1200）对面板下缘，实际落点是按 `workArea`（1152）算的 →
     面板不该压任务栏，断言改成对工作区。
- **验证**：`npm test` 80 passed；源码版自测 53/53；`scripts/probe-auth.js` 5/5；
  视觉核对 `_shots/_sheet_styles.png`（五档外观）、`_shots/_sheet_morph.png`（形变四帧）、
  `_shots/_sheet_reveal.png`（圆点展开六档）。

---

## T30 多 AI：DeepSeek / 豆包 / 千问 + 主力 AI（v1.5.0）

- **范围**：对话面板里接三家网页版 AI；三家各自保持登录；可设主力 AI；
  面板工具条可一键切换。
- **落地**：
  1. `src/main/sites.js`（新）：唯一配置源。`id / label / short / home / probeUrl /
     partition / hosts / loginHosts / accent / authKeys`。
     `deepseek` 分区沿用 `persist:deepseek`（改名 = 集体掉登录）。
  2. `state.js`：`STATE_VERSION 5 → 6`，新增 `activeSite`（此刻用谁，记住）与
     `primarySite`（主力，决定选区动作投向谁）；脏值 `normalizeSite` 回落 `deepseek`。
  3. `windows.js`：`createPanelView(siteId)` 按站点建视图；`switchSite()` 摘旧视图 →
     `webContents.close()` → 建新视图 → 挂回原宿主；`sitePayload()/pushSite()` 推
     `panel:site`；`flushSession()` 遍历三家分区；`isHostAllowed()` 用站点白名单
     （含登录跳转域）。
  4. `auth.js`：`createAuthKeeper({ site })`，键名/域名/文件名参数化；`authKeys` 为空的
     站点直接空转；DeepSeek 备份仍叫 `auth-vault.json`。
  5. `index.js`：`applyActiveSite` / `applyPrimarySite` / `ensurePrimarySite`；
     选区「AI 查询 / AI 翻译」先切主力再注入；`page:auth-vault` 只认当前 DeepSeek 视图；
     `panel:pick-site` 弹系统菜单（自绘下拉会被原生视图盖住）。
  6. `renderer/panel/*`：工具条站点胶囊（色点 + 名称 + 箭头），文案跟随站点。
- **坑**：
  1. 自绘站点下拉菜单会被 `WebContentsView` 盖住 —— 原生子视图永远压在壳层 DOM 之上，
     只能走 `Menu.popup()`。
  2. 千问登录跳 `passport.aliyun.com`，不在 `loginHosts` 里就会被 `will-navigate`
     甩到系统浏览器，Cookie 写不进分区 → 表现为「点了登录但面板里还是未登录」。
  3. 首帧的「正在连接 AI」在拿到站点名之前就画好了，切到豆包后会一直写着「AI」→
     `onSite` 里用 `lastStatusPayload` 重渲染一次。
  4. 三家同时常驻会越过 NFR-3（单页面实测 858MB），所以切站点必须销毁旧视图。
- **验证**：`npm test` 94 passed（新增 `test/sites.test.js` 14 条）；
  `scripts/probe-sites.js` 三家全部 `load` 成功（DeepSeek 4.3s / 豆包 3.1s / 千问 6.3s）；
  自测 55/55（源码 / 免安装 / 安装版各跑一次，AC-83 通过）。

---

## T31 屏幕上下翻转（v1.5.0）

- **范围**：托盘一键把屏幕转 180°，可复原；不影响重启后的桌面方向。
- **落地**：
  1. `src/main/screen-flip.js`（新）：`buildScript(mode)` 生成 PowerShell（内联 C# P/Invoke），
     用 `-EncodedCommand` 传；`status / toggle / restore` 三种模式；`parseOutput()` 容错。
  2. `index.js`：`toggleScreenFlip` / `restoreScreen` / `notify`；注册
     `Ctrl+Alt+↓` 与 `Ctrl+Alt+↑`（失败只影响快捷键，不影响菜单）。
  3. `tray.js`：`屏幕上下翻转（Ctrl+Alt+↓）` checkbox + `恢复屏幕正立（Ctrl+Alt+↑）`。
- **坑**：
  1. `flags` 必须是 0。第一版想用 `CDS_UPDATEREGISTRY` 让设置「稳定」，
     那会让用户重启后开机就是倒的桌面。
  2. `DEVMODEW` 大小必须 220；结构写错会带着错位字段改分辨率/刷新率，加硬守卫。
  3. PowerShell 的 here-string 里 `$` 会被展开，C# 源码里一个 `$` 都不能有。
  4. 中文 Windows 控制台是 OEM 936，脚本输出必须是纯 ASCII JSON。
- **验证**：真机往返 `0 → 2 → 0`（两次 `changed=1`）；自测 55/55（AC-86 只读探测通过）；
  单测覆盖脚本生成、220 守卫、无 `CDS_UPDATEREGISTRY`、输出解析。

---

## 依赖图（DAG）

```
T1 ──┬─→ T5 ──┬─→ T6 ──┐
     │        │        ├─→ T8 ──┬─→ T9
T4 ──┴────────┘        │        └─→ T10 ──→ T11
T2 ─────────────→ T5   │
T3 ─────────────→ T6 ──┘
```

可并行项：T2 / T3 / T4 三者互不依赖，可同时做。
关键路径：T1 → T5 → T6 → T8 → T10 → T11。

---

## 任务粒度自检

| 任务 | 预估行数 | 能否独立测试 | 结论 |
|---|---|---|---|
| T1 | ~35 | `electron --version` | 通过 |
| T2 | ~80 | 纯 Node 单测 | 通过 |
| T3 | ~90 | 纯 Node 单测 | 通过 |
| T4 | ~70 | 文件非空 + nativeImage | 通过 |
| T5 | ~140 | selftest 断言 | 通过 |
| T6 | ~160 | selftest 断言 | 通过 |
| T7 | ~110 | 手动 + 几何单测覆盖 | 通过 |
| T8 | ~130 | selftest 断言 | 通过 |
| T9 | ~150 | 自身即测试 | 通过 |

无任务需要「起整个应用联调好几个模块」才能判断成败。
