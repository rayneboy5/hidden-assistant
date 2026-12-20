'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { test, summary } = require('./harness');

const {
  createProjectGitSync,
  inspectProjectQuickSyncMeta,
  suggestRepoSlug,
  extractHandoffBlock,
} = require('../src/main/project-git-sync');
const projectScanner = require('../src/main/project-scanner');
const { createKanbanStore } = require('../src/main/kanban');

async function runAsync(name, fn) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  test(name, () => {
    if (caught) throw caught;
  });
}

(async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-gitsync-test-'));
  const bareReposDir = path.join(tmpRoot, 'bare-remotes');
  const pc1DataDir = path.join(tmpRoot, 'pc1-userdata');
  const pc1ProjectsRoot = path.join(tmpRoot, 'pc1-projects');
  const pc2DataDir = path.join(tmpRoot, 'pc2-userdata');
  const pc2ProjectsRoot = path.join(tmpRoot, 'pc2-projects');
  fs.mkdirSync(bareReposDir, { recursive: true });
  fs.mkdirSync(pc1ProjectsRoot, { recursive: true });
  fs.mkdirSync(pc2ProjectsRoot, { recursive: true });

  // Mock Gitee OpenAPI v5 服务（创建仓库时强制校验 private === true，并在本地初始化 bare git 仓库模拟远端）
  const mockRepos = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const authHeader = req.headers.authorization || '';
    const token = u.searchParams.get('access_token') || authHeader.replace(/^token\s+/i, '');

    if (token !== 'mock_valid_gitee_pat_999') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: '401 Unauthorized' }));
      return;
    }

    if (req.method === 'GET' && u.pathname === '/api/v5/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ login: 'demo_user', name: 'Saint' }));
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/v5/user/repos') {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        if (body.private !== true) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Repository MUST be private' }));
          return;
        }
        const slug = body.path || 'repo';
        const bareDir = path.join(bareReposDir, `${slug}.git`);
        fs.mkdirSync(bareDir, { recursive: true });
        spawnSync('git', ['init', '--bare', bareDir], { encoding: 'utf8' });
        const htmlUrl = `file://${bareDir}`;
        const rec = {
          id: mockRepos.length + 1,
          name: body.name || slug,
          path: slug,
          full_name: `demo_user/${slug}`,
          private: true,
          description: body.description || '',
          html_url: htmlUrl,
          updated_at: new Date().toISOString(),
        };
        mockRepos.push(rec);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(rec));
      });
      return;
    }

    if (req.method === 'GET' && u.pathname === '/api/v5/user/repos') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(mockRepos));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const mockApiBase = `http://127.0.0.1:${port}/api/v5`;

  try {
    test('suggestRepoSlug 与 extractHandoffBlock 结构化标记解析', () => {
      const slug = suggestRepoSlug('PQE每日回顾工作台', 'P1');
      assert.ok(/^p1-[a-z0-9-]+$/.test(slug), `unexpected slug: ${slug}`);

      const parsed = extractHandoffBlock('前缀废话\n<!-- HANDOFF_START -->\n- 已完成 BOM 对齐\n<!-- HANDOFF_END -->\n后缀');
      assert.strictEqual(parsed.matchedMarker, true);
      assert.strictEqual(parsed.body, '- 已完成 BOM 对齐');

      const plain = extractHandoffBlock('无标记纯文本交接');
      assert.strictEqual(plain.matchedMarker, false);
      assert.strictEqual(plain.body, '无标记纯文本交接');
    });

    let pc1Clipboard = '';
    const syncPc1 = createProjectGitSync({
      userDataDir: pc1DataDir,
      writeClipboard: (txt) => { pc1Clipboard = txt; },
      getProjectsRoot: () => pc1ProjectsRoot,
      giteeApiBase: mockApiBase,
    });

    let pc2Clipboard = '';
    const syncPc2 = createProjectGitSync({
      userDataDir: pc2DataDir,
      writeClipboard: (txt) => { pc2Clipboard = txt; },
      getProjectsRoot: () => pc2ProjectsRoot,
      giteeApiBase: mockApiBase,
    });

    await runAsync('Gitee 令牌加密保存、不回传明文且 OpenAPI 连接验证通过', async () => {
      const saved = syncPc1.saveConfig({
        machineName: 'office-pc',
        defaultAgent: 'WorkBuddy',
        giteeUsername: 'demo_user',
        giteeToken: 'mock_valid_gitee_pat_999',
      });
      assert.strictEqual(saved.ok, true);
      assert.strictEqual(saved.config.hasToken, true);
      assert.ok(!JSON.stringify(saved.config).includes('mock_valid_gitee_pat_999'), 'public config leaked token');

      const rawDisk = fs.readFileSync(path.join(pc1DataDir, 'gitee-sync-config.json'), 'utf8');
      assert.ok(!rawDisk.includes('"giteeToken"'), 'disk config should not store plaintext key name');
      assert.ok(!rawDisk.includes('mock_valid_gitee_pat_999'), 'disk config leaked raw plaintext token');

      const checkOk = await syncPc1.testGiteeToken();
      assert.strictEqual(checkOk.ok, true);
      assert.strictEqual(checkOk.login, 'demo_user');

      const checkBad = await syncPc1.testGiteeToken('wrong_token');
      assert.strictEqual(checkBad.ok, false);
    });

    const pc1ProjDir = path.join(pc1ProjectsRoot, 'PQE每日回顾工作台');
    fs.mkdirSync(path.join(pc1ProjDir, 'local_private'), { recursive: true });
    fs.writeFileSync(path.join(pc1ProjDir, 'app.py'), 'print("hello saint")\n', 'utf8');
    fs.writeFileSync(path.join(pc1ProjDir, 'local_private', '内部原件允许存放.xlsx'), 'allowed-private-xlsx', 'utf8');
    fs.writeFileSync(path.join(pc1ProjDir, '未隔离缺陷表.xlsx'), 'root-xlsx-must-block', 'utf8');

    const projMeta = {
      id: 'P1',
      code: 'P1',
      name: 'PQE每日回顾工作台',
      status: '进行中',
      progress: 70,
      stage: '完成 MES 缺陷统计口径',
      nextStep: '换云电脑联调自动汇总',
      blocker: '',
      subtasks: [{ id: 'st-1', title: '对齐班次交叉表', status: 'done' }],
      reports: [],
    };

    await runAsync('安全门禁：精准拦截硬编码密钥与根目录 Excel，并支持一键隔离办公附件至 local_private/', async () => {
      // 1. 先写入硬编码 GitHub Token，必须拦截且不可用一键隔离绕过
      const secretFile = path.join(pc1ProjDir, 'leak.js');
      const fakeGhToken = `ghp_${'A1b2C3d4E5f6'.repeat(3)}999`;
      fs.writeFileSync(secretFile, `const t = "${fakeGhToken}";\n`, 'utf8');

      const resSecret = await syncPc1.pushProject({
        dirPath: pc1ProjDir,
        projectMeta: projMeta,
        autoCreateRepo: true,
        repoSlug: 'p1-pqe-daily',
      });
      assert.strictEqual(resSecret.ok, false);
      assert.strictEqual(resSecret.blocked, true);
      assert.strictEqual(resSecret.canAutoIsolate, false);
      fs.unlinkSync(secretFile);

      // 2. 移除密钥后，根目录的 .xlsx 仍被拦截，但提示可一键自动隔离
      const resXlsx = await syncPc1.pushProject({
        dirPath: pc1ProjDir,
        projectMeta: projMeta,
        remoteUrl: mockRepos[0].html_url,
      });
      assert.strictEqual(resXlsx.ok, false);
      assert.strictEqual(resXlsx.blocked, true);
      assert.strictEqual(resXlsx.canAutoIsolate, true);

      // 3. 开启 isolateBlockedFiles 一键移入 local_private/ 并成功推送到私有库
      const resIsolatedPush = await syncPc1.pushProject({
        dirPath: pc1ProjDir,
        projectMeta: projMeta,
        remoteUrl: mockRepos[0].html_url,
        isolateBlockedFiles: true,
        summary: '完成办公电脑初版并隔离Excel',
      });
      assert.strictEqual(resIsolatedPush.ok, true, resIsolatedPush.error);
      assert.strictEqual(resIsolatedPush.pushed, true);
      assert.ok(!fs.existsSync(path.join(pc1ProjDir, '未隔离缺陷表.xlsx')));
      assert.ok(fs.existsSync(path.join(pc1ProjDir, 'local_private', '未隔离缺陷表.xlsx')));
      assert.ok(fs.existsSync(path.join(pc1ProjDir, 'workbench-project.json')));
      assert.ok(fs.existsSync(path.join(pc1ProjDir, '.ai-handoff', '03_HANDOFF.md')));
    });

    await runAsync('双电脑四 Agent 端到端闭环：云端列表 -> PC2 一键克隆 -> 网页 AI 打包与导入 -> PC1 拉取接力', async () => {
      syncPc2.saveConfig({
        machineName: 'cloud-pc',
        defaultAgent: 'Antigravity',
        giteeUsername: 'demo_user',
        giteeToken: 'mock_valid_gitee_pat_999',
      });

      const listOnPc2 = await syncPc2.listGiteeRepos();
      assert.strictEqual(listOnPc2.ok, true);
      assert.strictEqual(listOnPc2.repos.length, 1);
      assert.strictEqual(listOnPc2.repos[0].private, true);
      assert.strictEqual(listOnPc2.repos[0].localExists, false);

      // PC2 一键克隆到本机项目目录
      const cloneRes = syncPc2.cloneGiteeProject({
        remoteUrl: listOnPc2.repos[0].cloneUrl,
        folderName: 'PQE每日回顾工作台',
      });
      assert.strictEqual(cloneRes.ok, true, cloneRes.error);
      const pc2ProjDir = cloneRes.dirPath;
      assert.ok(fs.existsSync(path.join(pc2ProjDir, 'workbench-project.json')));
      assert.ok(!fs.existsSync(path.join(pc2ProjDir, 'local_private', '未隔离缺陷表.xlsx')), 'Excel must never enter Git');

      // PC2 打包给豆包工作（web 模式）
      const webPack = syncPc2.packHandoffPrompt({
        dirPath: pc2ProjDir,
        projectMeta: projMeta,
        target: 'web',
        copyToClipboard: true,
      });
      assert.strictEqual(webPack.ok, true);
      assert.ok(pc2Clipboard.includes('HANDOFF_START'));
      assert.ok(pc2Clipboard.includes('完成办公电脑初版并隔离Excel'));

      // PC2 导入豆包工作输出的交接单并推送回云端
      const imp = syncPc2.importHandoffText({
        dirPath: pc2ProjDir,
        projectMeta: projMeta,
        sourceAgent: '豆包工作',
        text: '好的，以下是交接块：\n<!-- HANDOFF_START -->\n- 云电脑已完成自动汇总脚本联调\n- 下一步：回办公电脑用真 MES 数据验收\n<!-- HANDOFF_END -->',
      });
      assert.strictEqual(imp.ok, true);
      assert.strictEqual(imp.matchedMarker, true);

      fs.writeFileSync(path.join(pc2ProjDir, 'summary_job.py'), 'print("cloud-pc job")\n', 'utf8');
      const pc2Push = await syncPc2.pushProject({
        dirPath: pc2ProjDir,
        projectMeta: { ...projMeta, progress: 85, stage: '云电脑联调通过' },
        summary: '云电脑豆包工作接力完成',
      });
      assert.strictEqual(pc2Push.ok, true, pc2Push.error);

      // PC1 一键拉取最新代码并自动将交接词复制到剪贴板
      const pc1Pull = syncPc1.pullProject({
        dirPath: pc1ProjDir,
        projectMeta: projMeta,
        target: 'local',
        copyPrompt: true,
      });
      assert.strictEqual(pc1Pull.ok, true, pc1Pull.error);
      assert.ok(fs.existsSync(path.join(pc1ProjDir, 'summary_job.py')));
      assert.ok(pc1Clipboard.includes('云电脑豆包工作接力完成') || pc1Clipboard.includes('云电脑已完成自动汇总脚本联调'));

      const quickMeta = inspectProjectQuickSyncMeta(pc1ProjDir);
      assert.strictEqual(quickMeta.hasGit, true);
      assert.strictEqual(quickMeta.hasRemote, true);
      assert.strictEqual(quickMeta.hasHandoff, true);
    });

    test('本地 ZIP 快照备份：标准模式排除附件、完整模式包含附件、防套娃且置 UTF-8 (0x800) 标志位', () => {
      const stdBak = syncPc1.createLocalZipBackup({ dirPath: pc1ProjDir, mode: 'standard' });
      assert.strictEqual(stdBak.ok, true);
      assert.ok(fs.existsSync(stdBak.path));

      const fullBak = syncPc1.createLocalZipBackup({ dirPath: pc1ProjDir, mode: 'full' });
      assert.strictEqual(fullBak.ok, true);
      assert.ok(fs.existsSync(fullBak.path));
      assert.ok(fullBak.fileCount > stdBak.fileCount, 'full backup should include local_private files');

      // 校验 ZIP 二进制通用位标志含 0x0800 (UTF-8) 且 Python zipfile CRC 校验零错误、无 backups 套娃
      const buf = fs.readFileSync(fullBak.path);
      assert.strictEqual(buf.readUInt32LE(0), 0x04034b50);
      const gpFlag = buf.readUInt16LE(6);
      assert.strictEqual(gpFlag & 0x0800, 0x0800, 'ZIP local header must set UTF-8 flag 0x0800 for Windows Chinese filenames');

      const pyCheck = spawnSync(
        'python3',
        [
          '-c',
          'import sys, zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; names=z.namelist(); assert "local_private/未隔离缺陷表.xlsx" in names, names; assert not any(n.startswith("local_private/backups/") for n in names), names',
          fullBak.path,
        ],
        { encoding: 'utf8' }
      );
      assert.strictEqual(pyCheck.status, 0, pyCheck.stderr || pyCheck.stdout);
    });

    test('project-scanner 与 kanban 存储自动扫描并持久化 gitRemoteUrl', () => {
      const scanned = projectScanner.scanProjectsDir(pc1ProjectsRoot);
      assert.strictEqual(scanned.ok, true);
      const found = scanned.projects.find((p) => p.name === 'PQE每日回顾工作台');
      assert.ok(found, 'should scan PQE project');
      assert.ok(found.gitRemoteUrl.includes('p1-pqe-daily.git'), `unexpected gitRemoteUrl: ${found.gitRemoteUrl}`);

      const kbStore = createKanbanStore({ userDataDir: pc1DataDir });
      const merged = projectScanner.mergeScannedIntoKanban(kbStore.load(), scanned);
      kbStore.save(merged.nextData);
      const reloaded = kbStore.load();
      const kbProj = reloaded.projects.find((p) => p.name === 'PQE每日回顾工作台');
      assert.ok(kbProj && kbProj.gitRemoteUrl.includes('p1-pqe-daily.git'), 'kanban.json must persist gitRemoteUrl');
    });
  } finally {
    server.close();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }

  summary();
})();
