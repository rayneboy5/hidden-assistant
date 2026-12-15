# 设计规范 — DeepSeek 桌面悬浮球

- 版本：v1.0
- 对应需求：`spec.md` v1.0

---

## 1. 架构总览

```
┌──────────────────────────────────────────────────────┐
│                  Electron 主进程                       │
│                                                      │
│  app (单实例锁 / 生命周期)                              │
│    │                                                 │
│    ├── ballWindow   (72×72, 透明, 无边框, 置顶, 不可缩放) │
│    │     └─ webContents  ← src/renderer/ball/           │
│    │          负责：球体绘制、鼠标交互上报                  │
│    │                                                 │
│    ├── panelWindow  (420×680, 透明, 无边框, 置顶)        │
│    │     ├─ webContents ← src/renderer/panel/          │
│    │     │     负责：卡片外壳 + 48px 工具条（刷新/首页/收起）│
│    │     └─ WebContentsView (child view)               │
│    │           分区 persist:deepseek → chat.deepseek.com │
│    │                                                 │
│    ├── Tray  (托盘图标 + 菜单)                          │
│    └── globalShortcut (Ctrl+Shift+D)                  │
│                                                      │
│  state.js   ← userData/state.json（球坐标、面板宽高）      │
└──────────────────────────────────────────────────────┘
```

**模块边界（负向约束）**

| 模块 | 负责 | 明确不负责 |
|---|---|---|
| `main/index.js` | 应用生命周期、单实例、自测入口 | 不写任何窗口尺寸/样式细节 |
| `main/windows.js` | 窗口创建、定位、吸附、显隐切换 | 不读不写磁盘 |
| `main/state.js` | 状态读写与容错 | 不碰窗口对象 |
| `main/tray.js` | 托盘图标与菜单 | 不改窗口状态，只发命令 |
| `main/selftest.js` | 断言执行与报告输出 | 不参与业务逻辑 |
| `renderer/ball` | 视觉与鼠标事件采集 | 不直接操作其它窗口 |
| `renderer/panel` | 外壳与工具条 | 不注入/篡改网页内部 DOM |

> 边界的存在理由：AI 在没有边界约束时会倾向把逻辑就近塞进调用它的文件，
> 最终长成一个 600 行的 `main.js`。上表是硬约束。

---

## 2. 架构决策记录（ADR）

### ADR-1 使用 Electron，而非纯 Web / Tauri

- **背景**：需求要求「悬浮在桌面上」，即覆盖其它应用窗口。
- **决策**：Electron。
- **理由**：纯 Web 无法置顶、无法脱离浏览器窗口；Tauri 需要 Rust 工具链，且
  Windows WebView2 下透明置顶窗口的坑更多。Electron 的 `transparent` + `alwaysOnTop`
  是成熟路径，且能直接装载 `chat.deepseek.com` 绕过 iframe 嵌套限制。
- **代价**：安装包 ~150MB，常驻内存 ~150MB。
- **状态**：已接受。

### ADR-2 球与面板用两个独立窗口，而非单窗口尺寸动画

- **背景**：也可用一个窗口，展开时把 72×72 动画到 420×680。
- **决策**：两个独立 BrowserWindow。
- **理由**：① 单窗口在「小尺寸透明」与「大尺寸不透明内容」之间切换时，
  透明区域、圆角、阴影三者会互相打架，Windows 上易出现黑底闪烁；
  ② 球必须永远置顶在最前，即使面板打开，双击球也要能点到——单窗口在面板尺寸下球已不存在；
  ③ 自测时两窗口状态可独立断言，验证成本低。
- **代价**：两个 webContents，内存多约 30MB。
- **状态**：已接受。

### ADR-3 面板内装载官方网页，而非对接 API

- **背景**：可用 DeepSeek OpenAPI 自建对话界面。
- **决策**：`WebContentsView` 直接加载 `https://chat.deepseek.com`。
- **理由**：自建界面要自己实现流式渲染、Markdown、代码高亮、文件上传、联网搜索、
  推理过程折叠——工作量是壳的十倍，且永远追不上官方功能。需求本质是「少切一次窗口」，
  不是「重做客户端」。
- **代价**：受网页改版影响；无法离线；必须联网。
- **状态**：已接受。

### ADR-4 工具条自绘在壳上，不注入脚本改网页 DOM

- **背景**：也可注入 CSS/JS 隐藏网页自带导航栏，视觉更「原生」。
- **决策**：只做壳层工具条，只调用不依赖页面内部结构的能力（`reload` / `loadURL` / `hide`）。
- **理由**：注入方案依赖网页 DOM 结构，DeepSeek 一次改版就会失效，且容易误伤输入框。
  规范第 7 节已把「网页会变」列为已知风险，本决策是唯一的对冲手段。
- **状态**：已接受。

### ADR-5 拖动手动实现，不用 `-webkit-app-region: drag`

- **背景**：CSS 的 drag region 是最省事的窗口拖动方式。
- **决策**：在渲染进程监听 `mousedown/mousemove`，通过 IPC 让主进程 `setPosition`。
- **理由**：透明窗口 + drag region 在 Windows 上有已知问题：拖拽时会丢失 `click` 事件、
  且无法区分「点击」与「拖动」的 5px 阈值（FR-2.1 / FR-2.3 依赖这个阈值）。
  手动实现可以精确控制阈值与吸附时机，并且能保证拖动结束不误触展开。
- **代价**：拖动流畅度依赖 IPC 频率，需在渲染层做 16ms 节流。
- **状态**：已接受。

### ADR-6 自测以「独立进程 + 断言 JSON」形式内置

- **背景**：验收标准标了 `[auto]` 就必须真的能跑。
- **决策**：`npm run selftest` 启动 Electron，加载后依次执行断言，把结果打到 stdout 并退出。
- **理由**：让 AC 成为可执行契约而非文档装饰。跑一次 3 秒，比肉眼检查 24 条快得多。
- **代价**：需要在主进程里留出可被测试调用的纯函数（`togglePanel` 等），
  这反过来促使逻辑从事件回调里抽出来——是好事。
- **状态**：已接受。

### ADR-7 分发形态选 NSIS 安装包，不选 portable 单文件

- **背景**：需求同时要「EXE」和「开机自启」，两者存在冲突。
- **决策**：`electron-builder` 的 `nsis` 目标，安装到
  `%LOCALAPPDATA%\Programs\DeepSeek悬浮球`。
- **理由**：开机自启的实现方式是写注册表 `HKCU\...\Run`，值为**固定的 exe 绝对路径**。
  portable 单文件每次运行把自身解压到 `%TEMP%\{random}`，`process.execPath` 每次都不同，
  登录项里记下的路径下一分钟就失效——**功能会静默坏掉，且用户很难察觉原因**。
  NSIS 安装包把程序放到固定目录，`execPath` 永久稳定。
- **代价**：用户需要走一次安装流程；产物体积比 portable 大（含卸载器）。
- **被否决方案**：`portable`（自启失效）、`zip` 绿色版（路径取决于用户解压到哪，
  且没有卸载入口）、`msi`（WiX 工具链在无网络的构建机上额外依赖多）。
- **状态**：已接受。

### ADR-8 自启勾选状态以系统为准，不在本地持久化

- **背景**：托盘菜单的勾选态需要一个真相源。
- **决策**：每次构建托盘菜单时实时调用 `app.getLoginItemSettings().openAtLogin` 读取。
- **理由**：用户可能通过「任务管理器 → 启动应用」或第三方工具禁用自启，
  此时系统登录项已被移除，而本地 `state.json` 里仍记着 `true`。
  两处状态打架时，菜单会骗人——用户以为开着，实际没开。
  以系统为唯一真相源，这类不一致从根上不存在。
- **代价**：托盘菜单需在每次右键时重建（Electron 的 `setContextMenu` 支持动态重建，成本可忽略）。
- **状态**：已接受。

### ADR-9 构建链路自持：组装 win-unpacked + 自写 NSIS 脚本

- **背景**：`electron-builder` 是 Windows 打包的主流选择，但它在 `packaging` 阶段
  要联网拉取 winCodeSign / nsis 工具链，本机代理链路返回 502，
  预置缓存后仍失败（详见 spec.md 第 8 节）。
- **决策**：不依赖 electron-builder 的打包能力，改为手工组装：
  1. `cp -r node_modules/electron/dist dist/win-unpacked`
  2. `resources/app/` 放 `src/` + `assets/` + `package.json`，删掉 `default_app.asar`
  3. `rcedit-x64.exe` 写入图标与版本信息（该工具在 winCodeSign 缓存里本来就有一份）
  4. `build/installer.nsi` 由 `makensis.exe` 编译成安装包
- **理由**：整条链路的每个字节都可控，无网络依赖，且产物结构一目了然。
  排查「装完打不开」这类问题时，不需要理解打包工具的抽象层。
- **代价**：
  - 没有自动更新、代码签名、差分升级
  - 新增平台（macOS/Linux）需要重写打包脚本
  - `dist/win-unpacked` 不会被自动清理，重新打包前要手动覆盖
- **被否决方案**：继续与代理/镜像搏斗（时间不可控）、portable 单文件（自启失效，见 ADR-7）。
- **状态**：已接受。

---

### ADR-10 图标：模型出图 + Chromium canvas 处理，不自写像素算法

**背景**：需要把悬浮球、托盘、exe、面板工具条的形象统一成一张娘化头像，且必须在 16px 下可辨。

**选项**：

| 方案 | 评价 |
|---|---|
| 纯 Node 手写缩放 | 双线性插值在 16px 上必出锯齿；写 Lanczos 成本高，收益低 |
| 装 sharp / jimp | 国内拉二进制包有失败风险，为一张图引入重依赖不划算 |
| 模型出图 + canvas 裁圆降采样 | **选它** |

**决策**：图像模型产出 1024×1024 透明底原图，再由一个隐藏的 Electron 窗口用 canvas 完成
「圆形遮罩 → 逐级减半降采样 → 多档导出」。

**为什么逐级减半**：一次从 1024 缩到 16，等于每隔 64 个像素才取一个采样点，
必然丢细节；每级只缩一半，能保证每个目标尺寸都从「约两倍」的源取平均。

**代价与坑**：`file://` 页面读本地图片会把 canvas 标记为跨域，`toDataURL` 直接抛
`SecurityError`，必须在该窗口关掉同源限制（`webSecurity: false`）。
这是离线工具，无暴露面；但同样的写法**不能**照搬到加载远程内容的窗口里。

---

### ADR-11 剪贴板：自动识别、手动填入、仅可见时轮询

**背景**：需要「识别剪贴板内容并一键填进对话框」。

**三个独立决策，不要混为一谈**：

1. **识别是自动的** —— 面板展开即开始比对剪贴板指纹，用户不需要先做任何动作。
2. **填入是手动的** —— 只亮按钮，不自动灌入。剪贴板可能正放着密码、验证码、
   公司内部文档，自动填入等于替用户做了「把这段内容发给云端模型」的决定。
3. **只在面板可见时轮询** —— Electron 在 Windows 上没有剪贴板变更事件，只能轮询；
   既然如此，就必须用一个明确的开关限制侵入面：面板收起即 `stop()`。

**指纹策略**：用「长度 + 首 40 字 + 末 40 字」而非全量字符串比较。
剪贴板可能是几万字的文档，每 1.2s 做一次全量比较是纯浪费。

**消费语义**：`take()` 之后把该内容记为「已消费」，同一内容不再提示；
用户复制了新内容（指纹变化）才重新亮起。避免同一段文字反复打扰。

**注入的三条现实约束**（决定实现形态）：

- React 受控组件直接改 `.value` 不触发 `onChange`，必须走原型上的原生 setter 再派发 `input`
- 登录页的验证码框要**整体替换**，聊天框要**追加到末尾** —— 两种行为相反，按单行/多行分流
- 未登录时页面上根本没有聊天框，选择器必须有兜底梯度，且失败要明确报错，不能静默

**验证**：`scripts/test-injector.js` 覆盖 7 个场景 13 条断言（空框写入、追加保留草稿、
单行替换、多行换行保留、contenteditable、无输入框报错）；
另在真实聊天页（`textarea`，placeholder「给 DeepSeek 发送消息」）实测注入成功并已清理。

### ADR-12 圆角用 `win.setShape()` 裁窗口，不用「视图内缩 + 壳层画圆角」

- **背景**：`WebContentsView` 是原生子视图，CSS 的 `border-radius` / `overflow: hidden`
  对它无效。上一版的做法是把视图内缩 8px、由壳层画圆角遮住边角。
- **后果**：黑边过厚；且视图本身的直角就在圆角内侧 8px 处露出来，
  远看是圆角、近看是尖角。这正是这次返工的直接原因。
- **决策**：用 `win.setShape(roundedRectRects(w, h, r))` 把窗口区域裁成圆角，
  子视图被同一块区域裁掉。圆角由 `shape.js` 用阶梯矩形逼近（半径 14 → 约 18 段）。
- **已验证**：`scripts/probe-shape.js` 用「透明窗口里放品红子视图 + 截屏采样角落像素」
  证明裁剪对原生子视图生效；截图里角点像素是桌面而非品红。
- **否决**：改用 `<webview>` 标签（CSS 能直接圆角）—— 该 API 已被官方标记废弃，
  且注入链路要整体改造，风险大于收益；CSS 遮罩 —— 遮不出真正的透明圆角。
- **⚠️ 本轮已被 ADR-18 取代**：`setShape` 只能做阶梯逼近，100% 缩放下每行落差 1~2px，
  用户一眼就看出「圆角不圆润、有锯齿」。保留 `shape.js` 仅作 API 缺失时的兜底。

### ADR-13 主窗口用 `titleBarStyle: 'hidden'` + `titleBarOverlay`，不用 `frame: false`

- **背景**：主窗口要能拖四角缩放、要有阴影和圆角，还要看起来像原生应用。
- **决策**：保留原生边框（不设 `frame: false`），只隐藏标题栏，用 `titleBarOverlay`
  让系统在右上角画最小化/最大化/关闭。系统因此仍然负责：原生缩放（四条边 + 四个角）、
  Win11 圆角、投影、最大化动画。我们只负责自绘工具条。
- **否决**：`frame: false` 全自绘 —— 需要自己实现缩放、最大化、阴影，
  且透明窗口在拖拽缩放时容易掉帧；原生标题栏 —— 视觉上偏离「类豆包」的目标。
- **代价**：右上角按钮位置/大小由系统决定，不能自定义样式，只能改颜色。

### ADR-14 一个 `WebContentsView`，在多个宿主窗口之间移交

- **背景**：小面板和主窗口都要显示同一份对话。
- **决策**：只创建一个 `WebContentsView`，用 `contentView.removeChildView / addChildView`
  在「面板」和「主窗口」之间移交。页面不重新加载。
- **理由**：两个视图各加载一份会导致登录态之外的**草稿、滚动位置、正在生成的回答**
  全部丢失，而且内存翻倍（实测每个渲染进程约 70–88MB）。
- **约束**：同一时刻只有一个宿主，因此「主窗口可见时点球」被定义为「把主窗口叫到前面」，
  而不是「再开一个小面板」。

### ADR-15 贴边隐藏由渲染层的 `mouseleave` 触发，不在主进程轮询光标

- **背景**：需要判断「鼠标离开球」来决定是否收进屏幕外。
- **决策**：球窗口渲染层监听 `mouseleave`，通过 IPC 上报主进程；主进程延迟 620ms 后收起。
- **理由**：主进程轮询 `screen.getCursorScreenPoint()` 是 60Hz 的无谓唤醒；
  而渲染层事件本身就和「指针是否在球上」严格对应，逻辑更准。
- **附带好处**：自测环境没有真实指针，因此自动收起行为在自测中**不会意外触发**
  —— 行为是确定的，不会出现「跑测试时球自己不见了」。

### ADR-16 不自绘四角缩放手柄：子视图会盖住壳层 DOM

- **背景**：系统边框的缩放热区只有 4px 左右，一开始我判断「用户抓不准」，
  于是在壳层 DOM 上加了 18px 的四角手柄，通过 IPC 让主进程 `setBounds`。
- **实测否定了这个判断**：手柄从未收到指针事件。原因是 `WebContentsView` 是**原生子视图**，
  它被 `contentView.addChildView` 加进来后位于窗口自身 webContents 之上——
  壳层 DOM（包括手柄）在窗口下半部分完全被网页盖住，`pointerdown` 根本不会到达。
  同一个原因也解释了为什么工具条必须放在视图上方 48px 的独立区域里。
- **重新验证系统边框**：用 `_tmp/probe-resize2.py`（ctypes 模拟真实鼠标）逐点试拖，
  右边缘、底边缘、右下角、左上角**全部能改尺寸**（1120×760 → 1200×820）。
  第一次试拖失败是因为窗口没有前置激活，`SetForegroundWindow` 之后就正常了。
- **决策**：删掉自绘手柄、对应 IPC 与 `resizeFromCorner` 纯函数，改由系统负责缩放。
- **代价**：失去「Shift 锁比例」这个自定义能力（系统不提供）；热区回到标准的 4px。
  但换来的是：没有假控件、不用维护一套和系统重复的缩放状态机。
- **教训**：任何「我要在壳层加个浮层」的想法，先问一句「这块区域是否被 WebContentsView 盖住了」。

---

### ADR-17 打包版的验收入口走环境变量，结果落盘

- **背景**：验收要求「安装包里的程序本身」也跑一遍 33 条断言。直接在源码目录
  `electron . --selftest` 是通的，但打包后 `DeepSeek悬浮球.exe --selftest` 报
  `bad option: --selftest` 后立即退出（exit 9）；改 `exe -- --selftest` 又会被 Electron
  当成 app 入口模块，报 `MODULE_NOT_FOUND`。
- **原因**：exe 已内嵌入口，跟在后面的所有 `--xxx` 都交给 Chromium 命令行解析，
  未知开关直接拒绝；`--` 之后则被解释成「用这个路径作为主模块」。
- **决策**：开关统一走 `hasFlag(flag, envName)`，命令行与环境变量二选一；
  打包版用 `env -u ELECTRON_RUN_AS_NODE DEEPSEEK_SELFTEST=1 exe`。
- **附带决策**：GUI 子系统没有 stdout，`console.log` 全部丢弃，因此报告必须落盘——
  `selftest-report.txt` 记汇总，`selftest-progress.log` 逐条实时 append；
  调用处 `await runSelfTest()` 必须 try/catch 并写 `CRASH` 行。
- **代价**：多维护四个环境变量名。换来的是「打包产物可被机器验证」，而不是只靠肉眼。

### ADR-18 圆角改用 `View.setBorderRadius()`：合成层裁剪才没有锯齿

- **背景**：ADR-12 用 `win.setShape()` + 阶梯矩形，功能正确但边缘是台阶。
  用户反馈「额头的圆角和界面下端的圆角切得明显不圆润，有明显锯齿」。
- **关键发现**：Electron 38 的 `View` 基类（`WebContentsView` 的父类）有
  **`setBorderRadius(radius)`**，由合成器做抗锯齿裁剪。`electron.d.ts` 里有，
  但文档示例里几乎没人提，所以上一轮完全没想到。
- **验证**：`scripts/probe-radius.js` —— 透明窗口 + 品红子视图 + `setBorderRadius(20)`，
  截屏后把角落放大 8 倍：圆弧连续、边缘带半透明过渡，没有任何台阶。
  对比 `setShape` 的结果，高下立判。
- **决策**：面板视图统一走 `applyPanelRadius()`：有 `setBorderRadius` 就用它，
  并顺手 `win.setShape([])` 清掉历史形状（两层叠加仍然会露出台阶）；API 缺失才退回 `setShape`。
- **分层**：上圆角（工具条那 48px）由壳层 `.card` 的 CSS `border-radius` 负责，
  下圆角由视图自己裁，两者同为 16px。壳层底色与网页同色，所以视图上圆角切掉的
  16px 方块不会露出来（浅色/深色各自同色）。
- **代价**：被裁掉的四角仍会捕获鼠标（Electron 文档明说 `border still captures clicks`），
  16px 的可点死角可以接受。

### ADR-19 工具条配色跟随网页主题，而不是固定深色

- **背景**：工具条原来是深色 `#1e1e26`，而 DeepSeek 网页是白底。视觉上像在白纸上
  贴了一块黑胶带，用户原话是「这个额头也很丑，需要和正常的界面融为一体」。
- **决策**：抽出一组 CSS 变量（`--bar-bg` / `--bar-fg` / `--bar-line` …），
  默认浅色；`body.theme-dark` 切深色。深/浅由**网页真实背景亮度**驱动：
  `preload/page.js` 读 `getComputedStyle(body|html).backgroundColor` 算相对亮度，
  变化时 `ipcRenderer.send('page:theme', dark)`，主进程再广播给壳层、
  同步视图底色与主窗口 `titleBarOverlay` 的按钮颜色。
- **为什么不用 `nativeTheme`**：那是操作系统的深浅，跟网页自身的主题不是一回事。
  用户在网页里手动切深色时，系统不会变。
- **副作用（正向）**：额头由深变浅后，上圆角处的强对比消失，
  原先最扎眼的那几级台阶随之一并不见了。

### ADR-20 记住「上次收在哪条边」（lastEdge），修掉关面板后不收起

- **现象**：球收在屏幕外 → 点小标唤回并展开对话 → 关掉对话 → 球留在屏幕上不走了。
- **根因**有两层，缺一不可：
  1. `hidePanel()` 只隐藏窗口，**没有重新调度**贴边定时器；
  2. 就算调度了也收不起来 —— `restoreBall()` 会把球挪到离边 26px 处
     （必须 > `EDGE_TOLERANCE` 20，否则「唤回→立刻又被收」死循环），
     此时 `detectEdge()` 已经判定「没贴边」。
- **决策**：新增 `lastEdge`，在 `hideToEdge()` 里记下，`endDrag(moved)` 与
  `setBallPosition()` 里清空（用户亲手挪过就不作数）。`scheduleEdgeHide()` 的判据变成
  `detectEdge(...) || lastEdge`，`hidePanel()` 结尾重新调度一次。
- **验证**：AC-51 完整复现这条路径（收起 → 唤回 → 开面板 → 关面板 → 1.1s 后应重新收起）。

### ADR-21 小面板的缩放手柄必须做在网页层，坐标必须由主进程读

- **背景**：小面板是透明无边框窗口，用户要求能拖边改大小。两条路看似都行，实测都不行：
  1. **系统边框缩放**：`transparent: true` 的窗口，Electron 会把 `resizable` 强行置 false。
     `scripts/probe-resize.js` 实测：构造时传 `resizable: true`，`isResizable()` 返回 false；
     运行时 `setResizable(true)` 后仍返回 false。这条路在 Windows 上根本不存在。
  2. **壳层自绘手柄**：`WebContentsView` 是原生子视图，盖在壳层 DOM 之上，
     壳层收不到其范围内的任何鼠标事件，手柄点不到。
- **决策**：手柄下沉到网页层 —— `preload/page.js` 往 `documentElement` 追加
  `#wb-resize-layer`（`position: fixed`、整层 `pointer-events: none`、只有 6px 的
  左/右/底带和 14px 底角带吃事件）。它只上报「哪个手柄被按下」，
  真正的 `setBounds` 全部在主进程（`beginPanelResize/movePanelResize/endPanelResize`）。
- **关键细节：坐标必须由主进程读**。第一版让网页层把 `event.screenX/screenY` 传给主进程，
  结果窗口一边缩放、渲染进程缓存的「窗口原点」就一边滞后，
  一次水平拖拽里 `dy` 从 -7 漂到 +27，宽度来回跳（420 → 320 → 386）。
  改成主进程用 `screen.getCursorScreenPoint()` 每次取绝对坐标后，同一拖拽全程单调、误差 0px。
- **附带细节**：`setBounds` 重排窗口时网页层偶尔补发一次 `pointerdown`，
  照单全收会把起点挪到当前鼠标处、尺寸瞬间跳一下。`beginPanelResize` 因此加了
  1.5s 内的重复 start 直接忽略。
- **边界**：主窗口（有系统边框）不收手柄 —— `hostView()` 切宿主时下发
  `page:resize-layer { enabled }`，主窗口里整层 display:none（AC-58）。
  这也修正了 `page.js` 原先「只读不写 DOM」的边界：现在会追加一个自建覆盖层，
  但不读、不改 DeepSeek 的任何节点，且通过 CSSOM 设置样式（不受页面 CSP 的 inline style 限制）。

### ADR-22 面板位置「用户优先」，球一挪就重新锚定

- **背景**：面板既可以贴球自动定位，也可以被用户拖走。两种语义会打架：
  用户拖到屏幕中间后关掉，再打开时应该回哪儿？
- **决策**：分开记。
  - `panelSize`：永远沿用（用户拉出来的大小是他对这个面板的定义）。
  - `panelPos`：只有**用户亲手拖过**（`moved` 事件且不是我们 `setBounds` 造成的，
    用 `panelApplyAt` 150ms 窗口区分）才记；否则为 null，表示「跟着球走」。
  - 用户拖动悬浮球或被「重置位置」时调 `reanchorPanel()` 把 `panelPos` 清空 ——
    球搬到左上角而面板还留在右下角，会像两个不相干的东西。
- **代价**：多了一个「位置何时该忘」的判断。换来的是行为可预测：
  面板默认待在球旁边，只有你亲手挪过它才待在别处，直到你挪球。

### ADR-23 选区球的点击/拖拽都由全局钩子判定，不靠窗口内 DOM 事件

- **背景**：选区球只有 48px，且必须 `focusable: false` —— 一旦抢焦点，
  目标程序里的选区立刻消失，后面复制/粘贴/删除全成了无的放矢。
  但 `focusable: false` 的小窗口在鼠标拖出边界后就收不到 `mousemove` / `mouseup`。
- **决策**：按下与松开挂在 uiohook 的全局 `mousedown` / `mouseup` 上；
  球窗口只是纯展示层，渲染层不处理任何鼠标事件。
  拖拽一旦超过 9px，主进程把窗口从 48px 放大到 200px 环形热区，
  球心在屏幕上的绝对位置保持不变（窗口 origin 反推），渲染层按消息画四个扇区。
- **代价**：主进程多了手势状态机。换来的是拖拽可以甩出球几倍远仍然有效。

### ADR-24 拖拽途中的位置由主进程轮询，不信 uiohook 的 `mousemove` 坐标

- **背景**：真机验证时自测 47/47 全绿，但真实拖拽毫无反应。
  诊断日志显示全局钩子里一条 `mousemove` 都没有——本机 uiohook 在**按住左键拖动时不投递**
  `mousemove`，而自测恰好用 `debugShowRadial()` 直接展开环形，绕过了真实拖拽路径。
  这与 ADR-21 里「网页层上报的 `screenX` 会漂移」是同一类问题：
  事件携带的坐标不可信。
- **决策**：`mousedown` 命中球后启动 `setInterval(30ms)`，用
  `screen.getCursorScreenPoint()` 主动读绝对光标；`mouseup` 时也用同一来源判定方向，
  只用 uiohook 事件的 `button` 字段。松开即清定时器，`hide()` / `stop()` / `destroy()` 都兜底清理。
- **代价**：拖拽期间约 33 次/秒的主进程轮询（仅在按住球时开启，空闲零开销）。
  换来的是方向判定与真实光标严格一致，且不会被窗口缩放导致的坐标漂移带偏。
- **教训**：自测如果直接调内部函数绕过手势入口，测不到断链。
  这类交互至少要有一条「模拟完整 mousedown → move → mouseup」的真机用例兜底。

---

### ADR-25 边角拖出用「位置动画」，不用淡入或缩放入场（已被 ADR-27 取代）

- **背景**：用户要求「从屏幕左下角拖拽，直接把对话框拖出来，要有顺滑的拖拽动画」。
- **备选**：①窗口透明度渐变（`setOpacity`）；②窗口缩放（没有原生支持，得靠 CSS 变换容器）；
  ③把窗口位置在「屏幕左缘外 ↔ 左下角」之间插值。
- **决定**：③。拖拽中每 16ms 读一次光标算进度（smoothstep 映射），松手后用
  190ms `easeOutCubic` 收尾。
- **为什么**：透明窗口 + `setOpacity` 在 Windows 上会和 layered window 的
  `WS_EX_LAYERED` 打架，历史上就出现过「透明处变黑」；缩放同理没有原生 API，
  改 `setBounds` 会让网页视图重新布局，正文会跳。位置插值只挪窗口原点，
  布局一次都不重排 —— 这是唯一「看不出破绽」的做法。
- **代价**：拖到一半时面板是真的在屏幕外一部分，网页视图被裁掉一块。
  接受：用户此刻正是在「把它拉出来」，被裁是预期的。

### ADR-26 选区球窗口整窗鼠标穿透（`setIgnoreMouseEvents(true)`）

- **背景**：球体缩到 10px 后，窗口仍有 22px（留白给描边/高光/投影）。
  如果窗口吃鼠标，球周围那圈透明区域会吞掉点击 —— 用户点旁边的文字没反应。
- **备选**：①缩小窗口到球体大小（描边与投影会被裁）；②做 DOM 命中测试，
  透明处 `pointer-events: none`（透明窗口的空白区域本来就不参与命中，但整窗仍会接收事件，
  行为依赖平台）；③整窗穿透，命中判定交给全局钩子。
- **决定**：③。窗口只负责画；`ballContains()` 用「球心 + 半径 + 4px 容错」判定，
  和窗口尺寸解耦。
- **为什么**：交互本来就全在全局钩子上（ADR-23），窗口不需要任何 DOM 事件。
  穿透之后「球周围那圈留白」在系统层面就不存在了，比任何 CSS 技巧都干净。
- **代价**：窗口再也收不到 hover / 右键，将来若要给选区球加「悬停放大」之类的效果，
  得回到主进程轮询光标实现。

### ADR-27 圆点展开用「壳层 clip-path 圆」，不用挪窗口

- **背景**：v1.3 用 ADR-25 的「窗口位置插值」实现拖出。真机看下来，用户的原话是
  「像是被横着拉出来的」—— 他要的是**从一个圆点胀开**。位置插值在原理上就给不出这个效果：
  原生 `WebContentsView` 是窗口里的一整块矩形，它没有形状，窗口挪到哪儿它就是完整的矩形。
- **备选**：①给 `WebContentsView` 做圆角/圆形裁剪（`setBorderRadius` 只有圆角，没有圆）；
  ②用 `win.setShape` 做圆形（阶梯矩形，边缘全是台阶，且会裁掉网页的输入区域）；
  ③窗口一次挪到落点，**壳层**（普通 DOM 页面）用 `clip-path: circle()` 按进度放大，
  展开期间把原生视图 `setVisible(false)`，铺满后再打开。
- **决定**：③。
- **为什么**：圆只能由 DOM 画。`clip-path` 是合成层裁剪，能真正抗锯齿、能每帧改半径；
  原生视图藏起来的这段时间里，用户看到的是壳层那张卡片（和网页同色、同圆角），
  视觉上是「面板正在长出来」，而不是「面板被拽出来」。
- **代价**：
  - 展开期间看不到网页内容（只有工具条和一层从角落散开的冷光）。收尾只 200ms，可接受。
  - 壳层与网页有 1 帧的切换点。处理办法：先把圆铺满（`progress: 1`）再撤裁切、再显示视图，
    顺序反了会闪一下矩形。
  - 展开期间窗口必须 `setIgnoreMouseEvents(true)`：这一下按住的是任务栏/桌面，
    不能让我们的窗口把点击吃掉。

### ADR-28 登录态：先不加载，再兜底回填，最后刷盘

- **背景**：用户反馈「重启电脑后每次都要求重新登录」。取证结论：
  - DeepSeek 不用 Cookie（该分区下只有 `thumbcache` / `smidV2` 两条无关 cookie），
    凭据全在 `localStorage` 的 `userToken` / `settingsJwt`；
  - 扒 leveldb 看到同一条 `userToken` 被写过两次：先是真 token，后来变成
    `{"value":null,"__version":"0"}` —— 是页面自己清的；
  - 触发条件是**开机自启时网络未就绪**：页面一加载就发校验请求，失败即判定登录失效。
- **备选**：①定时把 token 写回（会跟用户主动退出登录打架）；②改 UA / 指纹去骗过校验
  （不可控，随页面改版失效）；③拦截网络请求在本地伪造成功（极脏，且要维护 API 形状）。
- **决定**：三层，从小到大：
  1. **不加载**（治本）：`loadWhenOnline()` 先 `HEAD chat.deepseek.com`，没通就不 `loadURL`，
     面板显示「等待网络…」，每 3 秒重试，最多 10 分钟。页面没跑，就没有误清。
  2. **兜底回填**：备份到 `auth-vault.json`；页面加载时由 **preload** 在页面脚本之前写回
     `localStorage`（isolated world 和页面共享同一份 DOM Storage）。
  3. **刷盘**：退出/关机前 `flushStorageData()` + `cookies.flushStore()`，
     因为原来直接 `app.exit()` 等于掐进程，Chromium 的内存写盘队列全丢。
- **为什么用 preload 而不是主进程 `executeJavaScript`**：主进程注入最早也要等
  `dom-ready`，那时页面的启动逻辑已经跑完、token 已经被判失效。只有 preload 在
  document-start 执行，才能让页面「第一眼就看见自己还登录着」。
- **代价与安全阀**：备份等于把凭据多存了一份在本地（本来也在本地）。
  为避免把人钉在过期登录态上：只在每次加载后的 45 秒内回填、最多 3 次；
  超过窗口期还是空就删备份；`{"value":null}` 这种「已退出」写法不视为登录态。

### ADR-29 多 AI：一个视图 + 按站点分区，不做三家常驻

- **背景**：v1.5 要在对话面板里接豆包与千问，三家都要保持登录，还要能设主力。
- **备选**：
  1. **三家各建一个 `WebContentsView`，切换只改 visible** —— 切站点最快（不重载），
     但每家一个渲染进程，实测单个 DeepSeek 页面就把常驻内存顶到 858MB，
     三份必然越过 NFR-3 的 900MB 线。
  2. **一个视图 + 同分区 loadURL** —— 内存最省，但 Cookie 容器是同一个：
     清缓存、退出登录、站点间互相踩的可能性都在，且 partition 在创建时定死，
     想改只能重建视图，既然要重建，就没必要共用分区。
  3. **一个视图 + 每家独立 partition，切站点时销毁重建** ← 采用。
- **决定**：`sites.js` 是唯一配置源（id / label / home / partition / hosts / loginHosts / accent）。
  `windows.switchSite()` 摘掉旧视图、`webContents.close()`、按新 partition 建新视图、
  重新挂到原来的宿主窗口上。登录态在分区目录里，跟视图生死无关。
- **代价**：切站点要重新加载网页（实测 DeepSeek 4.3s / 豆包 3.1s / 千问 6.3s），
  切回去时页面滚动位置和草稿会丢。可接受 —— 这是「省 1GB 内存」换来的。
- **硬约束**：`persist:deepseek` 这个分区名一个字都不能改。改了等于换浏览器，
  所有老用户升级后集体掉登录，而这正是 v1.4 花了一整版修的问题。
- **两个概念要分开**：`activeSite`（此刻在用谁，记住并作为下次启动默认）
  与 `primarySite`（主力，决定选中文字的「AI 查询 / AI 翻译」投向谁）。
  合成一个字段的话，「临时问豆包一句」就会把主力也改掉。

### ADR-30 登录态保管按站点收敛，退出时刷全部分区

- **背景**：v1.4 的 `auth.js` 写死了 DeepSeek 的键名与域名。接了三家之后，
  如果照旧把 `userToken` 发给任何页面，切到豆包时会把 DS 的 token 写进豆包的 localStorage。
- **决定**：
  1. `createAuthKeeper({ site })`，键名 / 域名 / 文件名全部来自 `sites.js`；
     `authKeys` 为空的站点（豆包 / 千问）直接空转，不挂定时器、不写文件。
  2. 备份文件名：DeepSeek 沿用 `auth-vault.json`（不丢老用户备份），
     其他站点为 `auth-vault-<id>.json`。
  3. `page:auth-vault` 增加一道校验：**只有发送方就是当前 DeepSeek 视图**才返回凭据，
     否则返回 `{}`。
  4. `flushSession()` 遍历三家分区，不只刷当前那个。
- **为什么豆包/千问不需要备份**：它们的登录态是标准 Cookie，Chromium 自己会持久化；
  DeepSeek 那个坑（页面在无网时把自己的 token 清成 null）是特例，不该当成通用方案。
- **风险**：千问登录会跳到 `passport.aliyun.com` / `login.taobao.com`。
  这些域必须进 `loginHosts`，否则 `will-navigate` 会把登录页甩到系统浏览器，
  Cookie 写不进分区 —— 表现就是「点了登录，浏览器打开了，面板里还是没登录」。

### ADR-31 屏幕翻转走 PowerShell + P/Invoke，且绝不写注册表

- **背景**：用户要「一键把屏幕上下翻转」。Electron 的 `screen` 模块只能读，
  Windows 没有给普通应用的转屏 API。
- **备选**：①引入原生模块（`node-gyp` + `ChangeDisplaySettingsEx`）—— 要多维护一套
  编译产物与 ABI；②用户自己按 `Ctrl+Alt+方向键` —— 那是显卡驱动的快捷键，
  很多驱动已经禁了，且不可编程；③**PowerShell + 内联 C#（P/Invoke）** ← 采用。
- **决定**：
  - C# 里 `EnumDisplayDevices` 枚举活动显示器 → `EnumDisplaySettings` 读当前方向 →
    `ChangeDisplaySettingsEx(device, dm, 0, flags = 0)` 写 `DMDO_180`。
  - 脚本用 `-EncodedCommand`（UTF-16LE base64）传，不落盘、不打 .ps1、asar 也不受影响。
  - **flags = 0，不用 `CDS_UPDATEREGISTRY`**：临时生效，重启即恢复正立。
    写注册表的话，用户翻完直接关机，下次开机就是倒着的桌面 —— 那时他连托盘都找不到。
  - **结构守卫**：`Marshal.SizeOf(DEVMODE)` 必须等于 220。对不上立刻返回错误，
    绝不带着错位的结构去调 `ChangeDisplaySettingsEx`（会把分辨率、刷新率一起写坏）。
  - **整体回滚**：任一台改失败，把已改的一起改回原值，不留「一半正一半倒」。
  - **退路**：`Ctrl+Alt+↑` 直接 `restore`（把所有屏强制转正），托盘里也有同名菜单项。
- **代价**：每次操作要起一个 PowerShell（约 0.3–0.6s），翻转不是瞬时手感。
  换来的是零原生依赖、零管理员权限。真机上往返实测：`0 → 2 → 0`，两次 `changed=1`。

## 3. 关键实现要点

### 3.1 球窗口参数

```js
{
  width: 72, height: 72,
  transparent: true, frame: false, resizable: false,
  skipTaskbar: true, hasShadow: false,
  alwaysOnTop: true,        // level: 'floating'，不用 'screen-saver'（会盖住全屏应用）
  webPreferences: { preload: ball.js, contextIsolation: true, nodeIntegration: false }
}
```

### 3.2 面板窗口参数

```js
{
  width: 420, height: 680, show: false,
  transparent: true, frame: false, resizable: false,
  skipTaskbar: true, alwaysOnTop: true,
  webPreferences: { preload: panel.js, contextIsolation: true, nodeIntegration: false }
}
```

### 3.3 子视图布局

面板窗口内容区（420×680）划分。**视图零内缩，左右下三面与窗口边缘严丝合缝**：

```
y=0   ┌──────────────────────┐
      │  工具条 48px（壳自绘）  │
y=48  ├──────────────────────┤
      │  WebContentsView      │  ← x=0，宽=窗宽，三面贴边
      │  420 × 632            │
y=680 └──────────────────────┘
```

旧的 `VIEW_INSET = 8` 是上一版为了「让壳层遮住视图的直角」而加的，
代价是四周出现一圈黑边，而且视图的直角正好从圆角内侧露出来 ——
看起来像圆角，仔细看是尖角。现在改由 `win.setShape()` 把**窗口本身**裁成圆角，
原生子视图会被同一块窗口区域一起裁掉，不需要任何内缩。

主窗口同理：视图 `x=0, y=48, width=窗宽, height=窗高-48`。

WebContentsView 背景色设为 `#17171c`，避免加载瞬间白闪。

### 3.4 面板定位算法

```
if (ballCenterX > screenWidth / 2)  panelX = ballX - panelWidth - GAP
else                                panelX = ballX + ballWidth + GAP
panelY = clamp(ballCenterY - panelHeight / 2, workArea.y + 8, workArea.bottom - panelHeight - 8)
```

### 3.5 拖动与点击的区分

```
mousedown → 记录起点（屏幕坐标）、置 dragged = false
mousemove → 位移 ≥ 5px 则 dragged = true，并节流 16ms 发 IPC 移动窗口
mouseup   → dragged ? 执行吸附 : 触发 togglePanel
```

### 3.6 状态文件

```json
{ "version": 1, "ball": { "x": 1360, "y": 760 } }
```
读取失败 → 返回默认值（主屏 `workArea` 右下角内缩 24px）。写入用「写临时文件后 rename」，
避免断电时留下半个 JSON。

---

## 4. 目录结构

```
deepseek-floatball/
├── package.json
├── specs/001-deepseek-floatball/{spec,design,tasks}.md
├── assets/
│   ├── icon.png            托盘图标 32×32
│   └── icon.ico            可选
├── src/
│   ├── main/
│   │   ├── index.js        入口：单实例、生命周期、selftest 分支
│   │   ├── windows.js      球/面板创建、定位、吸附、切换
│   │   ├── state.js        状态读写
│   │   ├── tray.js         托盘
│   │   └── selftest.js     断言集合
│   ├── preload/
│   │   ├── ball.js         contextBridge: 拖动/点击 上报
│   │   └── panel.js        contextBridge: 工具条命令
│   └── renderer/
│       ├── ball/{index.html,ball.css,ball.js}
│       └── panel/{index.html,panel.css,panel.js}
└── scripts/make-icon.js    纯 Node 生成托盘 PNG
```
