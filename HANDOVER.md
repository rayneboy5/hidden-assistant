# 交接说明（HANDOVER）

> 给接手的 agent 看。目标是让你在 10 分钟内能改代码、能验证、不踩已经踩过的坑。
> 最后更新：2026-11-22 · 版本 **1.5.0**
> 2026-12-21（2.4.0）补了内置应用：第 2 节探针表、第 3 节代码地图、第 5 节第 5 条红线、第 9 节。
> 2026-12-22（2.4.1）密码本：第 2 节探针表加了 `probe-vault.js`（电脑端 + 手机端 + 模拟 Supabase 端到端）。

---

## 1. 这是个什么东西

一个 Electron 桌面壳：把 **DeepSeek / 豆包 / 千问** 三家网页版装进一个置顶悬浮窗口，外加选区取词、屏幕翻转等桌面小工具。

**不是** API 套壳，**不是**官方客户端。没有后端、没有数据库、没有 API Key。
所有能力都建立在「官方网页已经登录」之上——登录态、模型、历史记录全在网页里。这个前提决定了大部分设计取舍，改任何东西前先记住它。

- 入口：`src/main/index.js`（`package.json` 的 `main`）
- 产物：`dist/DeepSeekFloatball-1.5.0-setup.exe`（NSIS，免管理员）
- 状态文件：`%APPDATA%/DeepSeek悬浮球/state.json`（不在仓库里）

---

## 2. 三条命令

```bash
npm ci                 # 装依赖（不要用 npm install，会动 lock）
npm test               # 纯函数单测，秒级，改完必跑
npm run selftest       # 端到端，会真的开窗口，约 2 分钟
```

打包（注意前置环境变量，见第 4 节；`apps/` 不进仓库，打包前先同步，见第 9 节）：

```bash
npm run sync:apps
CODEBUDDY_SAFE_DELETE_ENABLED=0 npm run build:win
```

真机验证用 `scripts/` 下的探针，每个都是独立 Electron 进程，**不依赖主应用**：

| 探针 | 验什么 |
|---|---|
| `scripts/probe-sites.js` | 三家站点能否在壳里加载（会出截图到 `_shots/`） |
| `scripts/probe-auth.js` | 登录态备份/回填端到端（写入假 token，不碰真账号） |
| `scripts/probe-reveal.js` | 角落圆点展开的六档进度 |
| `scripts/probe-selectball.js` | 选区球五档外观 |
| `scripts/probe-embedded-apps.js` | 内置应用：iframe 加载与存储隔离、外链拦截、Range、导出备份、独立窗口与收回、旧主进程提示重开（截图 `_shots/embedded-*.png`，逐项结果 `_shots/embedded-probe.json`） |
| `scripts/probe-vault.js` | 密码本：电脑端增删改查与上锁、手机端网页（`mobile/www`）登录拉取与解锁、本机模拟 Supabase 双向同步、改主密码后「以云端为准」；全程假数据，复制与打开网址只记录不真做（截图 `_shots/vault-*.png`，逐项结果 `_shots/vault-probe.json`） |

跑法统一为 `node scripts/run.js scripts/<probe>.js`。

---

## 3. 代码地图

```
src/main/
  index.js              主进程装配：IPC、快捷键、托盘回调、状态持久化。函数最多，改动最频繁
  windows.js            窗口与 WebContentsView 的生命周期（球 / 面板 / 主窗 / 展开动画）★最复杂
  workbench.js          工作台：面板左侧的悬浮入口 + 无边框工作台窗口（坐标跟随面板）
  embedded-apps.js      内置应用：saint-app:// 协议、iframe 跳转守卫、独立窗口、IPC（第 9 节）
  embedded-apps-catalog.js  内置应用的纯函数：地址解析与越界防护、Range、模块清单、apps/manifest.json
  data.js               工作台的数据层：MES 缺陷表解析与统计 / 项目体检 / 本地知识库检索
  reminder.js           工作台的提醒数据层：HTTP/收件箱接收、字段归一化、问题清单规则、每日汇总
  sites.js              三家站点配置（域名白名单、分区名、品牌色）。加一家只改这里
  state.js              状态读写与版本迁移（当前 STATE_VERSION = 6）
  auth.js               登录态保管：localStorage 备份 + document-start 回填 + 退出刷盘
  selection.js          全局选词取词（uiohook 钩鼠标）
  selection-geometry.js 选区球的几何/外观/四角判定，纯函数，单测覆盖最厚
  tray.js               托盘菜单（含站点切换、屏幕翻转）
  screen-flip.js        屏幕 180° 翻转，PowerShell 调 ChangeDisplaySettingsEx
  injector.js           往网页里填字（textarea / contenteditable 双路）
  selftest.js           端到端断言集，55 条
src/preload/
  page.js               注入网页，document-start 回填 localStorage
  panel.js              壳层与主进程的 IPC 桥
  workbench.js          工作台窗口的 IPC 桥（对话 / 导入 MES / 项目体检 / 知识库 / 提醒 / 窗口控制）
  sidebar.js            悬浮入口的 IPC 桥（一个动作 + 一个状态订阅）
src/renderer/
  panel/                工具条 + 加载遮罩 + 圆点展开动画
  workbench/            Saint 的工作台（首页 / 提醒 / 质量数据 / 项目详情 / 知识库 / 快捷方式 / 设置）
  sidebar/              面板左侧的竖向胶囊入口（54×108 透明窗）
  selectball/           选区小球（五档外观 + 球→环形变）
  app-host/             内置应用的独立窗口外壳（只放一个 iframe）
test/                   纯函数单测，94 条，无 Electron 依赖
apps/                   内置应用的网页，scripts/sync-apps.js 生成，不进仓库
specs/001-deepseek-floatball/   spec / design / tasks 三件套（改需求先改这里）
```

---

## 4. Windows 环境坑（都真实踩过，别重犯）

1. **`ELECTRON_RUN_AS_NODE=1` 会毒死 electron**。WorkBuddy 等工具会把它预置进环境，Electron 会退化成 Node——表现是「进程 120ms 退出、exit code 0、什么都没做」，极难查。用 `child_process.spawn` 起 exe 前必须 `delete env.ELECTRON_RUN_AS_NODE`。
2. **打包要 `CODEBUDDY_SAFE_DELETE_ENABLED=0`**。安全删除 shim 会劫持 Node 的 fs 删除 API，electron-builder 清理临时目录时被判成批量删除而失败。
3. **写含中文的文件只用 Write/Edit 工具**。这个 shell 的 heredoc 按 GBK 落盘，`cat > f << EOF` 会写出乱码，甚至从文件头覆写。
4. **Edit 工具偶发「报成功但没落盘」**，尤其含中文的行。改完立刻 grep 校验。
5. **`.nsi` 是 UTF-8 BOM + CRLF**。改版本号要用二进制方式回写（`Buffer.from(s,'latin1')`），用 Edit 会丢 BOM/CRLF。
6. **PowerShell 工具可能不回显 stdout**。要拿输出先落盘到 `$env:TEMP\*.txt`，再用 `cat` 读。
7. **`/tmp` 在 Git Bash 下不可写**，临时文件放 `_tmp/`。
8. **`fs.cpSync` 复制大目录会静默死掉**（2026-11-22 实装时踩到）。复制 325MB 的 Electron 运行时，进程中途退出、日志停在半句、`dist` 是空的，退出码还是 0 —— 在装文件安全钩子的环境里必现。`scripts/build-win.js` 已改用系统 `robocopy`（`copyDir()`），退出码 <8 视为成功。
9. **手工组装打包不会自动带依赖**。`scripts/build-win.js` 现在会从 `package.json` 的 `dependencies` 递归收集传递依赖再复制。新增运行时依赖时不用改脚本，但**必须装在 `dependencies` 而不是 `devDependencies`**，否则不会进产物。漏包的典型症状：安装版能启动，一用某个功能才报 `Cannot find module`。
10. **命令行起安装版要清 `ELECTRON_RUN_AS_NODE`**。否则 exe 被当 Node 跑，报 `bad option: --xxx`。`unset ELECTRON_RUN_AS_NODE` 后再执行。

---

## 5. 五条红线（动了会出事的）

1. **分区名不能改。** `persist:deepseek` 是 v1.0 就写进安装包的，Chromium 的 Cookie/localStorage 全挂在目录名下。改名 = 所有老用户升级后集体掉登录。豆包、千问同理。
2. **`auth-vault.json` 的文件名和键名不能改。** 它是登录态的兜底备份。
3. **翻译/查询只填字，绝不自动发送。** 用户明确要求过：脚本替他点「发送」会被 DeepSeek 判定为自动化行为，有封号风险。`selectionToTranslate` 返回 `autoSend: false`，自测 AC-70 会断言这一点。
4. **API Key / 账号密码不进仓库。** 这个项目本来就不该有；提 PR 前扫一遍。
5. **内置应用的 id 不能改。** `quality` / `english` 是 `saint-app://<id>/` 的主机名，也就是浏览器存储的 origin。改名 = 这个应用里的 8D 草稿、学习进度全部「消失」（还在旧 origin 下，读不到）。

---

## 6. 当前验证状态（2026-11-18 实测）

| 项目 | 结果 |
|---|---|
| `npm test` | 94 passed |
| 自测（源码 / win-unpacked / 安装目录） | 各 55 / 55 |
| 三家站点加载 | 3/3（DeepSeek 4.3s / 豆包 3.1s / 千问 6.3s） |
| 登录态备份回填 | 5/5 |
| 屏幕翻转真机往返 | `0 → 2 → 0`，两次 `changed=1` |
| 工作台悬浮入口（2026-11-22） | 侧栏 `x=1328` 贴住面板 `x=1392`（54+10 间隙）；点击开窗成功；面板收起后侧栏自动隐藏 |
| 工作台三块数据（2026-11-22） | MES 样例表 51 行 → 跳标题行/合计行正确，列识别为「发生日期/缺陷类型/产品名称/不良数量/工单号/产线」；项目体检 `49 文件 / 14 408 行 / 3 模块`；知识库扫 9 篇，`工作台` 命中 2 篇 |
| 工作台提醒板块（2026-11-23） | 脱机用例 16/16：归一化、增量合并、4 类规则、完成/已读、收件箱归档、坏 JSON 不中断；真机 HTTP 推 4 条 → 页面渲染 4 行，规则标签与「超期」红标正确 |

**未验证 / 已知短板**（接手时别当成已完成）：

- 豆包、千问**从未真实登录过**。登录态跨重启是否稳，需要人拿手机验证码登一次再重启验证。
- 屏幕翻转只验证了 API 返回成功，**没人工确认观感**。
- 三家**不能同时常驻**：切站点是销毁重建视图。原因是一家 DeepSeek 就 858MB，三份必然破 900MB 内存红线。代价是切过去要重载（3–6s），草稿会丢。
- 「主力 AI」目前只影响选区文字的去向，**不影响启动时打开哪家**（启动打开的是上次用的那家）。这是个待定的产品决策。

---

## 7. 改东西的正确顺序

1. 先改 `specs/001-deepseek-floatball/spec.md` 的 FR/AC，说清「什么算做完了」。
2. 再改 `design.md`（必要时加 ADR，现有 ADR-01 ~ ADR-30）。
3. 写代码，同时补 `test/` 的纯函数用例。
4. `npm test` → `npm run selftest` → 需要看画面就跑探针。
5. 升 `package.json` 与 `build/installer.nsi` 的版本号，`npm run build:win`。
6. 三种形态各跑一次自测（源码 / win-unpacked / 安装后），全绿才算交付。

---

## 8. 还没做、但值得做的

- 把项目纳入 git（当前**没有版本控制**，改坏了只能靠手抄回来）。
- 「主力 AI = 启动默认」这个开关（一行的事，取决于产品判断）。
- 切站点时保留草稿（现在销毁重建会丢）。
- 三家同时预热的懒加载方案，把内存控制在 900MB 内。

---

## 9. 内置应用（2.4.0）

两个本机网页应用嵌进工作台侧栏：质量工程工作站（`D:\AI项目\为了周额度不浪费做的一些事情`，纯静态多页，数据在 localStorage）和语境流利学（`D:\AI项目\外语学习机\app\dist`，React + Vite，数据在 IndexedDB）。

- **同步**：`npm run sync:apps` 把网页复制进 `apps/`，写 `apps/manifest.json`（版本、模块清单、题库规模）；`--check` 只看差异。来源目录挪了位置用 `SAINT_APP_SRC_QUALITY` / `SAINT_APP_SRC_ENGLISH` 覆盖。逐文件比对复制，不做递归删除（第 4 节）；只带网页本体，单文件 ≤5MB、不带办公 / 压缩 / 脚本文件；英语的 `sw.js` 不带（会把旧版本钉在缓存里）。
- **`apps/` 不进仓库**：GitHub 仓库是公开的，质量工作站里有公司与个人信息、内网 IP，英语题库带教材原句和真人音频。本机打包前没同步会直接报错；GitHub Actions（`CI=true`）照常出包，只是不带内置应用。
- **协议**：每个应用一个 origin：`saint-app://quality/`、`saint-app://english/`。ready 之前声明权限（standard / secure / supportFetchAPI / corsEnabled / stream），只注册在默认会话上，AI 网站的 `persist:` 分区里没有这个协议。处理函数自己答 Range（206 / 416），音频才能拖进度条。
- **隔离边界是存储**：应用页拿不到 `saintWorkbench` 桥、碰不到工作台 DOM，读不到工作台和彼此的 localStorage / IndexedDB。Electron 自定义协议不走 CORS，处理函数也看不到请求方，所以两个应用能 fetch 到对方的静态文件 —— 都是随应用带来的网页资源，不含用户数据，已接受。
- **跳转**：iframe 的 sandbox 不给 top-navigation；外链在 `will-frame-navigate` 里取消、交给系统浏览器（只有应用页本身跳外链才开浏览器，应用里再嵌的外部 iframe 直接拦掉）。工作台和独立窗口外壳的 CSP `frame-src` 必须放行 `https: http:`：不放行的话 CSP 先拦，应用页被换成错误页，守卫根本收不到这次跳转。
- **同一时刻只活一份**：「独立窗口」先撤掉工作台里的 iframe 再开窗；「收回」等窗口的 closed 通知再嵌回。独立窗口加载的是 `file://` 外壳页（`src/renderer/app-host/`），iframe 的存储分区和嵌在工作台里时一样，两边读写同一份数据。
- **记位置**：上次停的页面记在工作台 localStorage 的 `saint.workbench.apps.v1`，只记去掉查询串的地址（`02_8d_workbench.html?from=mes` 这种一次性导入参数不能重放）。
- **升级提示**：装了新文件、主进程还是旧版时清单拿不到，页面提示「需要重开一次」（托盘 → 退出再开），不会误报「还没同步」。
- **已知限制**：数据和原来单独打开的网页、手机 APK 不互通，换地方用应用里的「导出 / 导入恢复备份」；英语的发音打分靠在线语音识别，电脑上多半识别不到（页面会提示）。
