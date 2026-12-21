# 隐藏式个人助手（Hidden Assistant）

> Windows 桌面端（Electron）+ Android 移动端（Capacitor APK / PWA）双端个人工作台：默认隐藏、边角唤出、个人任务看板与项目管理独立解耦、支持账号登录与端到端加密云同步。

---

## 核心特性

1. **Windows 桌面端（根工程 `src/`）**
   - 极简隐藏式悬浮助手：平时完全隐身，支持从屏幕边角拉出或快捷键呼出 DeepSeek / 豆包 / 千问 网页对话，支持选区取词与屏幕上下翻转。
   - **个人工作台**：首页待办 / 便签 / 快捷方式、**任务看板**（Schema v3，与项目解耦，按需勾选联动）、**项目管理**（独立子任务与汇报资料）、**本地知识库**检索、**系统提醒**。
   - **内置应用**：质量工程工作站、语境流利学（英语）直接在工作台里用，也能单开独立窗口（见下文「内置应用」）。
   - **安全云同步**：
     - **Supabase 账号系统**：支持离线模式 / 线上模式切换，邮箱密码注册登录，跨端实时快照同步。
     - **纯净标准 WebDAV 网盘同步**：支持坚果云、百度网盘（Alist WebDAV）、夸克网盘（Alist WebDAV）、自定义 WebDAV。
     - **本机加密与端到端加密**：本机凭据走 Windows DPAPI（`safeStorage`）；云端内容支持 `PBKDF2-SHA256 + AES-256-GCM` 端到端加密（双端互通）。

2. **Android 移动端（`mobile/`，Capacitor APK + PWA）**
   - 原生 Android 安装包（`HiddenAssistant-android.apk`），同时兼容手机浏览器 PWA 添加到桌面。
   - 底部四栏导航：**看板 / 项目 / 工作台 / 云同步**，与 Windows 桌面端共用同一套 Supabase 数据库和端到端加密口令。

---

## 内置应用：质量工程工作站 / 英语学习

工作台侧栏「内置应用」里直接用两个本机网页应用；顶栏「独立窗口」可以把它单独拎出来，「收回」再嵌回工作台。

| 应用 | 来源 | 内容 |
|---|---|---|
| 质量工程工作站 | `D:\AI项目\为了周额度不浪费做的一些事情` | 总控门户 + 14 个模块（MES 周报、8D、PPAP、VDA 6.3 等），顶栏下拉按模块跳转 |
| 语境流利学（英语） | `D:\AI项目\外语学习机\app\dist` | 雅思 100 句跟读（带真人音频）、考研词汇 |

- 网页文件同步在 `apps/` 里，**不进仓库**（仓库是公开的，里面有公司信息和教材音频）。新拉下来、或两个源项目改过之后：
  ```bash
  npm run sync:apps                   # 两个都同步；只同步一个：node scripts/sync-apps.js english
  node scripts/sync-apps.js --check   # 只看差异，不写盘
  ```
  英语应用改过源码要先在 `外语学习机\app` 里 `npm run build`，同步时发现产物比源码旧会提醒。来源目录挪了位置，用环境变量 `SAINT_APP_SRC_QUALITY` / `SAINT_APP_SRC_ENGLISH` 指过去。
- 本机 `npm run build:win` 前没同步会直接报错；GitHub Actions 出的包不带内置应用。
- 数据存在工作台自己的浏览器存储里，和原来单独打开的网页、手机 APK 不互通。搬数据：
  - 质量工作站：总控门户 →「全套件本地数据备份与迁移」→ 导出全部本地数据 / 导入恢复备份
  - 英语：我的 → 导出进度备份 / 导入恢复备份

---

## Supabase 云同步配置（3 分钟）

1. 在 [Supabase](https://supabase.com/) 创建一个免费项目（Free Plan）。
2. 打开 **SQL Editor**，执行项目根目录下的 [`supabase-schema.sql`](./supabase-schema.sql)（创建 `workbench_profiles` 与 `workbench_snapshots` 两张表并启用 RLS 行级安全）。
3. 在 **Project Settings → Data API / API Keys** 复制：
   - **Project URL**（仅保留到 `https://xxxx.supabase.co`）
   - **Anon Key**（`anon public` 或 `Publishable key`，切勿填 `service_role`）
4. （可选）在 **Authentication → Providers → Email** 关闭 `Confirm email` 可免邮箱验证直接注册登录。
5. 在桌面端或手机端「云同步」页填入 URL 与 Anon Key → 测试连接 → 保存 → 注册并登录账号即可进入线上模式。

---

## 本地构建与 GitHub Actions 自动出包

### GitHub Actions 云端自动出包（推荐）
推送带 `v` 前缀的标签（如 `v2.0.0`）或在 GitHub 仓库 **Actions** 页面手动触发 `Build & Release (Windows + Android)`：
- **Windows**：自动生成安装向导 `HiddenAssistant-2.0.0-setup.exe` 与便携包 `HiddenAssistant-portable-windows.zip`。
- **Android**：自动通过 Capacitor + Gradle 编译 `HiddenAssistant-android.apk` 并一并发布到 GitHub Releases。

### Windows 本地构建
```bash
npm install
npm run sync:apps
npm run build:win
```
或直接双击仓库根目录的 `build-windows.bat`。
