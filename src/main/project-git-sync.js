'use strict';

/**
 * 项目级跨电脑 Git（Gitee 私有云）同步、多 Agent 交接大脑（.ai-handoff/）与本地 ZIP 备份模块
 *
 * 设计目标：
 *   1. 零第三方 npm 依赖、零 Python 环境依赖 —— 纯 Node.js 内置模块完成 Git 同步、Gitee API 自动建私有仓、
 *      安全门禁扫描（防密码/Token 与非隔离办公二进制上传）、AI 交接提示词打包与 UTF-8 ZIP 备份。
 *   2. 凭据安全 —— Gitee 私人令牌通过 cloud-vault 的 protectSecret（Windows DPAPI）加密保存在
 *      %APPDATA%/deepseek-floatball/gitee-sync-config.json，绝不写入任何项目仓库或返回给渲染层。
 *   3. 零黑框 —— 所有 Git 调用均开启 windowsHide + GIT_TERMINAL_PROMPT=0 + GCM_INTERACTIVE=never。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const http = require('http');
const https = require('https');
const { spawnSync } = require('child_process');
const { protectSecret, unprotectSecret } = require('./cloud-vault');
const projectScanner = require('./project-scanner');

const CONFIG_FILENAME = 'gitee-sync-config.json';
const EMBEDDED_CRED_URL_RE = /https?:\/\/[^/\s:@]+:[^/\s@]+@/i;

const BLOCKED_EXTENSIONS = new Set([
  '.xlsx', '.xls', '.xlsm', '.xlsb',
  '.pptx', '.ppt',
  '.docx', '.doc',
  '.pdf',
  '.zip', '.rar', '.7z',
  '.db', '.sqlite',
]);

const HARD_BLOCK_RULES = [
  { name: 'Private Key Header', rx: /-----BEGIN\s+(?:RSA|EC|OPENSSH|DSA|PGP)?\s*PRIVATE\s+KEY-----/ },
  { name: 'OpenAI / Anthropic API Key', rx: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: 'GitHub Personal Access Token', rx: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: 'AWS Access Key ID', rx: /\bAKIA[0-9A-Z]{16}\b/ },
  {
    name: 'Hardcoded Credential Assignment',
    rx: /\b(?:password|passwd|pwd|api_key|apikey|secret_key|access_token|private_token|gitee_token)\s*[:=]\s*['"](?!YOUR_|EXAMPLE|REPLACE|PLACEHOLDER|xxx|<)[^'"\r\n]{6,}['"]/i,
  },
  {
    name: 'Git URL With Embedded Token',
    rx: /https?:\/\/[^/\s:@]+:[^/\s@]{8,}@(?:gitee\.com|github\.com)/i,
  },
];

const PLACEHOLDER_ALLOW_RX = /(?:YOUR_|EXAMPLE|PLACEHOLDER|DUMMY|FAKE|TEST_ONLY|REPLACE_ME|xxxxxx)/i;

const WARN_RULES = [
  { name: 'Internal IP (172.16-31.x.x)', rx: /\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/ },
  { name: 'Internal PLM Host', rx: /\bplm\.[a-z0-9-]+\.(?:com|cn|local)\b/i },
];

const SKIP_SCAN_DIRS = new Set([
  '.git',
  'local_private',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '__pycache__',
  '.venv',
  'venv',
  '.workbuddy',
  '.stfolder',
  '.stversions',
  'test',
  'tests',
]);

const SKIP_SCAN_REL = new Set([
  'config/sensitive_patterns.json',
  'config/config.local.json',
  '.ai-handoff/.sync.lock',
  '.ai-handoff/.clipboard_prompt.txt',
  '.ai-handoff/.app_server.json',
  '.ai-handoff/.app_error.log',
]);

const GITIGNORE_REQUIRED_LINES = [
  'local_private/*',
  '!local_private/README_SYNC_ONLY.txt',
  'config/config.local.json',
  '.ai-handoff/.clipboard_prompt.txt',
  '.ai-handoff/.sync.lock',
  '.ai-handoff/.app_server.json',
  '.ai-handoff/.app_error.log',
  '*.sync-conflict-*',
  '.stfolder/',
  '.stversions/',
];

/* ---------------- CRC32 & 纯内置 UTF-8 ZIP 编码器 ---------------- */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = Math.max(1980, d.getFullYear());
  const dosDate = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  return { dosDate, dosTime };
}

/**
 * 构建带 UTF-8 标志位 (0x0800) 的标准 ZIP Buffer
 * @param {Array<{name: string, data: Buffer, mtime?: Date}>} entries
 * @returns {Buffer}
 */
function buildUtf8ZipBuffer(entries) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(String(entry.name).replace(/\\/g, '/'), 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ''), 'utf8');
    const compressed = zlib.deflateRawSync(rawBuf);
    const useDeflate = compressed.length < rawBuf.length;
    const bodyBuf = useDeflate ? compressed : rawBuf;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawBuf);
    const { dosDate, dosTime } = toDosDateTime(entry.mtime || new Date());
    const flags = 0x0800; // Bit 11: UTF-8 filename & comment

    const localHead = Buffer.alloc(30);
    localHead.writeUInt32LE(0x04034b50, 0);
    localHead.writeUInt16LE(20, 4); // version needed
    localHead.writeUInt16LE(flags, 6);
    localHead.writeUInt16LE(method, 8);
    localHead.writeUInt16LE(dosTime, 10);
    localHead.writeUInt16LE(dosDate, 12);
    localHead.writeUInt32LE(crc, 14);
    localHead.writeUInt32LE(bodyBuf.length, 18);
    localHead.writeUInt32LE(rawBuf.length, 22);
    localHead.writeUInt16LE(nameBuf.length, 26);
    localHead.writeUInt16LE(0, 28);

    localChunks.push(localHead, nameBuf, bodyBuf);

    const centralHead = Buffer.alloc(46);
    centralHead.writeUInt32LE(0x02014b50, 0);
    centralHead.writeUInt16LE(20, 4); // version made by
    centralHead.writeUInt16LE(20, 6); // version needed
    centralHead.writeUInt16LE(flags, 8);
    centralHead.writeUInt16LE(method, 10);
    centralHead.writeUInt16LE(dosTime, 12);
    centralHead.writeUInt16LE(dosDate, 14);
    centralHead.writeUInt32LE(crc, 16);
    centralHead.writeUInt32LE(bodyBuf.length, 20);
    centralHead.writeUInt32LE(rawBuf.length, 24);
    centralHead.writeUInt16LE(nameBuf.length, 28);
    centralHead.writeUInt16LE(0, 30); // extra len
    centralHead.writeUInt16LE(0, 32); // comment len
    centralHead.writeUInt16LE(0, 34); // disk start
    centralHead.writeUInt16LE(0, 36); // internal attrs
    centralHead.writeUInt32LE(0, 38); // external attrs
    centralHead.writeUInt32LE(offset, 42); // local header offset

    centralChunks.push(centralHead, nameBuf);
    offset += localHead.length + nameBuf.length + bodyBuf.length;
  }

  const centralSize = centralChunks.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

/* ---------------- 工具函数 ---------------- */

function nowDateTimeStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function nowStampStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function isAuthError(text) {
  const s = String(text || '').toLowerCase();
  const markers = [
    'could not read username',
    'authentication failed',
    'terminal prompts disabled',
    'invalid username or password',
    'incorrect username or password',
    'logon failed',
    'http basic: access denied',
    'returned error: 401',
    'returned error: 403',
    'unauthorized',
  ];
  return markers.some((m) => s.includes(m));
}

/**
 * 极速无进程探测项目 Git 与 .ai-handoff 状态（供目录扫描批量调用，<0.5ms/项目）
 */
function inspectProjectQuickSyncMeta(dirPath) {
  const meta = {
    hasGit: false,
    hasRemote: false,
    remoteUrl: '',
    branch: '',
    hasHandoff: false,
  };
  if (!dirPath) return meta;
  try {
    meta.hasHandoff = fs.existsSync(path.join(dirPath, '.ai-handoff', '03_HANDOFF.md'));
    const gitDir = path.join(dirPath, '.git');
    if (!fs.existsSync(gitDir)) return meta;
    meta.hasGit = true;

    const headFile = path.join(gitDir, 'HEAD');
    if (fs.existsSync(headFile)) {
      const head = fs.readFileSync(headFile, 'utf8').trim();
      const m = head.match(/^ref:\s*refs\/heads\/(.+)$/);
      meta.branch = m ? m[1].trim() : head.slice(0, 7);
    }

    const cfgFile = path.join(gitDir, 'config');
    if (fs.existsSync(cfgFile)) {
      const cfgText = fs.readFileSync(cfgFile, 'utf8');
      const originBlock = cfgText.match(/\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/);
      const anyRemoteBlock = originBlock || cfgText.match(/\[remote\s+"[^"]+"\]([\s\S]*?)(?:\n\[|$)/);
      if (anyRemoteBlock) {
        const urlMatch = anyRemoteBlock[1].match(/^\s*url\s*=\s*(.+)$/m);
        if (urlMatch && urlMatch[1]) {
          meta.remoteUrl = urlMatch[1].trim();
          meta.hasRemote = Boolean(meta.remoteUrl);
        }
      }
    }
  } catch {
    // ignore read failures
  }
  return meta;
}

function findGitExe(customGitExe = '') {
  const cleanCustom = String(customGitExe || '').trim();
  if (cleanCustom && fs.existsSync(cleanCustom)) return cleanCustom;

  if (process.platform === 'win32') {
    const winCandidates = [
      'D:\\AI项目\\多电脑多Agent之间的AI互通\\local_private\\dist\\AI-Handoff-App-Portable\\runtime\\git\\cmd\\git.exe',
      'D:\\Tools\\PortableGit\\cmd\\git.exe',
      'C:\\Tools\\PortableGit\\cmd\\git.exe',
      path.join(process.env.USERPROFILE || '', 'PortableGit', 'cmd', 'git.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'cmd', 'git.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'PortableGit', 'cmd', 'git.exe'),
      'C:\\Program Files\\Git\\cmd\\git.exe',
    ];
    for (const cand of winCandidates) {
      if (cand && fs.existsSync(cand)) return cand;
    }
    try {
      const r = spawnSync('where', ['git'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
      if (r.status === 0 && r.stdout) {
        const first = r.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l && fs.existsSync(l));
        if (first) return first;
      }
    } catch {}
    return '';
  }

  for (const p of ['/usr/bin/git', '/usr/local/bin/git', '/bin/git']) {
    if (fs.existsSync(p)) return p;
  }
  try {
    const r = spawnSync('which', ['git'], { encoding: 'utf8', timeout: 3000 });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim().split('\n')[0];
  } catch {}
  return '';
}

function buildGitEnv(gitExe) {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
  };
  if (gitExe) {
    const gitRoot = path.resolve(gitExe, '..', '..');
    const caCandidates = [
      path.join(gitRoot, 'mingw64', 'etc', 'ssl', 'certs', 'ca-bundle.crt'),
      path.join(gitRoot, 'mingw64', 'ssl', 'certs', 'ca-bundle.crt'),
    ];
    for (const ca of caCandidates) {
      if (fs.existsSync(ca)) {
        if (!env.GIT_SSL_CAINFO) env.GIT_SSL_CAINFO = ca;
        break;
      }
    }
  }
  return env;
}

function readExternalHandoffAppCredential(host = 'gitee.com') {
  const appHome = (process.env.AI_HANDOFF_APP_HOME || '').trim() || path.join(os.homedir(), '.ai-handoff-app');
  const credFile = path.join(appHome, 'git-credentials');
  if (!fs.existsSync(credFile)) return null;
  try {
    const lines = fs.readFileSync(credFile, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      const u = new URL(line);
      if (u.hostname.toLowerCase() === host.toLowerCase() && u.username && u.password) {
        return {
          username: decodeURIComponent(u.username),
          token: decodeURIComponent(u.password),
        };
      }
    }
  } catch {}
  return null;
}

/**
 * 将项目名称转为合法的 Gitee 仓库英文/数字路径 slug
 */
function suggestRepoSlug(projectName, projectCode = '') {
  const raw = String(projectName || '').trim();
  const hasNonAscii = /[^\x00-\x7F]/.test(raw);
  const ascii = raw
    .normalize('NFKD')
    .replace(/[^\x00-\x7F]+/g, '-')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .toLowerCase();

  if (!hasNonAscii && ascii.length >= 3 && /[a-z0-9]/.test(ascii)) {
    return ascii.slice(0, 60);
  }
  const codePart = String(projectCode || '')
    .replace(/[^A-Za-z0-9_-]+/g, '')
    .toLowerCase();
  const hashPart = crypto.createHash('md5').update(raw || 'project').digest('hex').slice(0, 6);
  const parts = [];
  if (codePart && ascii !== codePart && !ascii.startsWith(`${codePart}-`)) {
    parts.push(codePart);
  }
  parts.push(ascii || 'ai-proj');
  parts.push(hashPart);
  return parts.join('-').slice(0, 60);
}

function extractHandoffBlock(rawText) {
  const text = String(rawText || '');
  const m = text.match(/<!--\s*HANDOFF_START\s*-->([\s\S]*?)<!--\s*HANDOFF_END\s*-->/i);
  if (m && m[1].trim()) {
    return { body: m[1].trim(), matchedMarker: true };
  }
  return { body: text.trim(), matchedMarker: false };
}

/* ---------------- Gitee OpenAPI HTTP 请求 ---------------- */

function requestJson(urlStr, { method = 'GET', token = '', body = null, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      reject(err);
      return;
    }
    if (token) {
      parsed.searchParams.set('access_token', token);
    }
    const client = parsed.protocol === 'http:' ? http : https;
    const payloadBuf = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const headers = {
      Accept: 'application/json',
      'User-Agent': 'HiddenAssistant-Workbench/2.2',
    };
    if (payloadBuf) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = String(payloadBuf.length);
    }

    const req = client.request(
      parsed,
      { method, headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = { raw };
          }
          resolve({ status: res.statusCode || 0, data: json, raw });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('连接 Gitee API 超时'));
    });
    req.on('error', (err) => reject(err));
    if (payloadBuf) req.write(payloadBuf);
    req.end();
  });
}

/* ---------------- 安全门禁扫描 ---------------- */

function scanProjectSecurity(dirPath, gitExe = '', maxFileSizeMb = 5) {
  const root = path.resolve(dirPath);
  const maxBytes = Math.round(maxFileSizeMb * 1024 * 1024);
  const candidates = new Set();

  if (fs.existsSync(path.join(root, '.git')) && gitExe) {
    const ls = spawnSync(gitExe, ['-C', root, 'ls-files', '-z'], {
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (ls.status === 0 && ls.stdout) {
      for (const part of ls.stdout.toString('utf8').split('\0')) {
        if (part) {
          const full = path.join(root, part);
          if (fs.existsSync(full) && fs.statSync(full).isFile()) candidates.add(full);
        }
      }
    }
    const st = spawnSync(gitExe, ['-C', root, 'status', '--porcelain', '-z', '-uall'], {
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (st.status === 0 && st.stdout) {
      const parts = st.stdout.toString('utf8').split('\0');
      let idx = 0;
      while (idx < parts.length) {
        const entry = parts[idx++];
        if (!entry || entry.length < 4) continue;
        const code = entry.slice(0, 2);
        const rel = entry.slice(3);
        if ((code[0] === 'R' || code[0] === 'C') && idx < parts.length) idx++;
        const full = path.join(root, rel);
        if (code.includes('D')) {
          candidates.delete(full);
          continue;
        }
        if (fs.existsSync(full) && fs.statSync(full).isFile()) candidates.add(full);
      }
    }
  } else {
    const walk = (cur) => {
      let items = [];
      try {
        items = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        return;
      }
      for (const it of items) {
        if (it.isDirectory()) {
          if (SKIP_SCAN_DIRS.has(it.name)) continue;
          walk(path.join(cur, it.name));
        } else if (it.isFile()) {
          candidates.add(path.join(cur, it.name));
        }
      }
    };
    walk(root);
  }

  const errors = [];
  const warnings = [];
  const isolatableFiles = [];
  let scannedFiles = 0;

  for (const filePath of Array.from(candidates).sort()) {
    const relPosix = path.relative(root, filePath).replace(/\\/g, '/');
    if (!relPosix || relPosix.startsWith('..')) continue;
    if (SKIP_SCAN_REL.has(relPosix)) continue;
    const segs = relPosix.split('/');
    if (segs.slice(0, -1).some((s) => SKIP_SCAN_DIRS.has(s))) continue;

    scannedFiles += 1;
    const ext = path.extname(filePath).toLowerCase();
    if (BLOCKED_EXTENSIONS.has(ext)) {
      errors.push({
        file: relPosix,
        rule: `Blocked Extension (${ext})`,
        isolatable: true,
        detail: `办公/归档二进制文件不允许上传 Gitee，请移入 local_private/ 走 Syncthing：${relPosix}`,
      });
      isolatableFiles.push(relPosix);
      continue;
    }

    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }
    if (stat.size > maxBytes) {
      const mb = (stat.size / (1024 * 1024)).toFixed(2);
      errors.push({
        file: relPosix,
        rule: 'File Size Limit',
        isolatable: true,
        detail: `文件大小 ${mb} MB 超过 ${maxFileSizeMb} MB 限制，请移入 local_private/：${relPosix}`,
      });
      isolatableFiles.push(relPosix);
      continue;
    }

    let buf;
    try {
      const fd = fs.openSync(filePath, 'r');
      const head = Buffer.alloc(Math.min(8192, stat.size));
      fs.readSync(fd, head, 0, head.length, 0);
      fs.closeSync(fd);
      if (head.includes(0)) continue; // skip binary
      buf = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }

    const lines = buf.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const isPlaceholder = PLACEHOLDER_ALLOW_RX.test(line);
      for (const rule of HARD_BLOCK_RULES) {
        const m = line.match(rule.rx);
        if (m && !isPlaceholder && !PLACEHOLDER_ALLOW_RX.test(m[0])) {
          errors.push({
            file: relPosix,
            line: i + 1,
            rule: rule.name,
            isolatable: false,
            detail: `第 ${i + 1} 行命中高危凭证规则 [${rule.name}]，已拦截上传`,
          });
        }
      }
      for (const wRule of WARN_RULES) {
        if (wRule.rx.test(line)) {
          warnings.push({
            file: relPosix,
            line: i + 1,
            rule: wRule.name,
            detail: `第 ${i + 1} 行包含内网特征 [${wRule.name}]，请确认已脱敏`,
          });
        }
      }
    }
  }

  return { scannedFiles, errors, warnings, isolatableFiles };
}

/**
 * 将被安全门禁拦截的办公附件 / 大文件一键移入 local_private/（保留相对子目录结构）
 */
function isolateFilesToLocalPrivate(dirPath, relFiles, gitExe = '') {
  const root = path.resolve(dirPath);
  const moved = [];
  for (const rel of relFiles || []) {
    const cleanRel = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.startsWith('..') || cleanRel.startsWith('local_private/')) continue;
    const src = path.resolve(root, cleanRel);
    if (!src.startsWith(root + path.sep) || !fs.existsSync(src) || !fs.statSync(src).isFile()) continue;

    const dst = path.resolve(root, 'local_private', cleanRel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (fs.existsSync(path.join(root, '.git')) && gitExe) {
      spawnSync(gitExe, ['-C', root, 'rm', '--cached', '-f', '--ignore-unmatch', cleanRel], {
        windowsHide: true,
      });
    }
    fs.renameSync(src, dst);
    moved.push({ from: cleanRel, to: `local_private/${cleanRel}` });
  }
  return moved;
}

/* ---------------- .ai-handoff 交接大脑与 workbench-project.json 自动同步 ---------------- */

function ensureDualTrackIsolationFiles(dirPath) {
  const root = path.resolve(dirPath);
  const gitignorePath = path.join(root, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    fs.writeFileSync(
      gitignorePath,
      ['# === ai-handoff-kit dual-track isolation ===', ...GITIGNORE_REQUIRED_LINES, ''].join('\n'),
      'utf8'
    );
  } else {
    const existing = fs.readFileSync(gitignorePath, 'utf8');
    const existingSet = new Set(
      existing
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
    );
    const missing = GITIGNORE_REQUIRED_LINES.filter((l) => !existingSet.has(l));
    if (missing.length > 0) {
      fs.writeFileSync(
        gitignorePath,
        `${existing.replace(/\s+$/, '')}\n\n# === ai-handoff-kit dual-track isolation ===\n${missing.join('\n')}\n`,
        'utf8'
      );
    }
  }

  const stignorePath = path.join(root, '.stignore');
  if (!fs.existsSync(stignorePath)) {
    fs.writeFileSync(
      stignorePath,
      [
        '// Syncthing 忽略规则：严禁同步 .git 元数据防止损坏索引',
        '.git',
        '.git/**',
        'config/config.local.json',
        '.ai-handoff/.sync.lock',
        '.ai-handoff/.clipboard_prompt.txt',
        'node_modules',
        '__pycache__',
        '*.tmp',
        '',
      ].join('\n'),
      'utf8'
    );
  }

  const lpReadme = path.join(root, 'local_private', 'README_SYNC_ONLY.txt');
  if (!fs.existsSync(lpReadme)) {
    fs.mkdirSync(path.dirname(lpReadme), { recursive: true });
    fs.writeFileSync(
      lpReadme,
      '本目录由 .gitignore 严格排除，专用于存放公司内部原件、Excel/PPT/Word/PDF/压缩包及 >5MB 大文件（走 Syncthing 同步，绝不上传 Gitee）。\n',
      'utf8'
    );
  }
}

function syncHandoffBrain(dirPath, projectMeta, syncCfg, options = {}) {
  const root = path.resolve(dirPath);
  ensureDualTrackIsolationFiles(root);

  const projName = String((projectMeta && projectMeta.name) || path.basename(root)).trim();
  const projCode = String((projectMeta && projectMeta.code) || '').trim();
  const status = String((projectMeta && projectMeta.status) || '进行中').trim();
  const progress = Number((projectMeta && projectMeta.progress) ?? 0) || 0;
  const stage = String((projectMeta && projectMeta.stage) || '持续推进中').trim();
  const nextStep = String((projectMeta && projectMeta.nextStep) || '继续推进下一阶段任务').trim();
  const blocker = String((projectMeta && projectMeta.blocker) || '').trim();
  const subtasks = Array.isArray(projectMeta && projectMeta.subtasks) ? projectMeta.subtasks : [];

  if (projectMeta) {
    try {
      projectScanner.writeBridgeFile(projectMeta, root);
    } catch {}
  }

  const agentsMd = path.join(root, 'AGENTS.md');
  if (!fs.existsSync(agentsMd)) {
    fs.writeFileSync(
      agentsMd,
      [
        '# 项目级多 Agent 协作入口规范（Antigravity / WorkBuddy / 通用本地 Agent）',
        '',
        '## 1. 开工必读（切换电脑或 Agent 后按顺序阅读）',
        '1. `workbench-project.json` —— 个人工作台对接的实时阶段、进度与子任务',
        '2. `.ai-handoff/00_PROJECT.md` —— 项目目标与双轨同步边界',
        '3. `.ai-handoff/01_STATE.md` —— 当前全局进度与子任务清单',
        '4. `.ai-handoff/02_DECISIONS.md` —— 已拍板技术路线与避坑记录',
        '5. `.ai-handoff/03_HANDOFF.md` —— 上一台电脑 / 上一个 Agent 留下的最新交接单',
        '',
        '## 2. 合规与双轨红线',
        '- 代码、配置与 `.ai-handoff/` 走 Gitee 私有 Git；办公原件（Excel/PPT/Word/PDF/压缩包/>5MB）一律放 `local_private/` 走 Syncthing。',
        '- 严禁在任何文件中写入真实密码、Token 或 API Key。',
        '- 推进关键节点后必须同步更新 `workbench-project.json` 与 `.ai-handoff/01_STATE.md`、`03_HANDOFF.md`。',
        '',
      ].join('\n'),
      'utf8'
    );
  }

  const claudeMd = path.join(root, 'CLAUDE.md');
  if (!fs.existsSync(claudeMd)) {
    fs.writeFileSync(
      claudeMd,
      '# Claude Code / WorkBuddy 入口\n\n开工前请先阅读 `AGENTS.md`、`workbench-project.json` 及 `.ai-handoff/00~03` 四份交接文件；内部原件与二进制办公文档一律放入 `local_private/`。\n',
      'utf8'
    );
  }

  const handoffDir = path.join(root, '.ai-handoff');
  const logsDir = path.join(handoffDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const gitkeep = path.join(logsDir, '.gitkeep');
  if (!fs.existsSync(gitkeep)) fs.writeFileSync(gitkeep, '', 'utf8');

  const protocolFile = path.join(handoffDir, 'PROTOCOL.md');
  if (!fs.existsSync(protocolFile)) {
    fs.writeFileSync(
      protocolFile,
      [
        '# 跨电脑多 Agent 交接协议',
        '',
        '- 本地 Agent（Antigravity / WorkBuddy）：开工先读 `.ai-handoff/00~03` 与 `workbench-project.json`，收工同步回写。',
        '- 网页 AI（豆包工作 / DeepSeek / DSH）：通过工作台项目卡片「复制交接词」一键粘贴上下文；结束时输出 `<!-- HANDOFF_START --> ... <!-- HANDOFF_END -->` 粘贴导回工作台。',
        '',
      ].join('\n'),
      'utf8'
    );
  }

  const p00 = path.join(handoffDir, '00_PROJECT.md');
  if (!fs.existsSync(p00)) {
    fs.writeFileSync(
      p00,
      [
        `# 00_PROJECT —— ${projCode ? `${projCode} ` : ''}${projName}`,
        '',
        '## 1. 项目定位',
        `- **项目名称**：${projName}`,
        `- **当前阶段**：${stage}`,
        '',
        '## 2. 双轨同步边界',
        '- **Gitee 私有 Git**：代码、脚本、纯文本配置、`workbench-project.json`、`.ai-handoff/`。',
        '- **Syncthing (`local_private/`)**：公司内部原件、Excel/PPT/Word/PDF/图片/大文件（>5MB）。',
        '',
      ].join('\n'),
      'utf8'
    );
  }

  const p02 = path.join(handoffDir, '02_DECISIONS.md');
  if (!fs.existsSync(p02)) {
    fs.writeFileSync(
      p02,
      [
        `# 02_DECISIONS —— ${projName} 关键决策与避坑`,
        '',
        '| 日期 | 决策主题 | 最终选择 | 原因说明 |',
        '| :--- | :--- | :--- | :--- |',
        `| ${nowDateTimeStr().slice(0, 10)} | 跨电脑多 Agent 协同 | 隐藏式个人助手 + Gitee 私有库 + Syncthing 双轨 | 工作台卡片一键同步进度与 AI 上下文，隔离敏感大文件 |`,
        '',
      ].join('\n'),
      'utf8'
    );
  }

  // 同步刷新 01_STATE.md 中的实时看板进度（保留人工在分隔符下写的附加说明）
  const p01 = path.join(handoffDir, '01_STATE.md');
  let customNotes = '';
  if (fs.existsSync(p01)) {
    const old01 = fs.readFileSync(p01, 'utf8');
    const splitMarker = '<!-- MANUAL_NOTES -->';
    const idx = old01.indexOf(splitMarker);
    if (idx >= 0) customNotes = old01.slice(idx);
  }
  const subtaskLines = subtasks.length
    ? subtasks.map((t) => {
        const done = t.status === 'done' || t.done;
        const doing = t.status === 'doing';
        return `- [${done ? 'x' : ' '}] ${doing ? '【进行中】' : ''}${t.title}`;
      })
    : ['- （可在隐藏式个人助手「管理项目与资料」中添加子任务，自动同步至此）'];

  const next01 = [
    `# 01_STATE —— ${projName} 实时进度状态`,
    '',
    `> 最后同步时间：${nowDateTimeStr()}（与 \`workbench-project.json\` 自动联动）`,
    '',
    '## 1. 当前总体状态',
    `- **状态**：${status}（总进度 \`${progress}%\`）`,
    `- **当前阶段**：${stage || '—'}`,
    `- **下一步动作**：${nextStep || '—'}`,
    `- **阻塞 / 卡点**：${blocker || '无'}`,
    '',
    '## 2. 子任务清单',
    ...subtaskLines,
    '',
    customNotes || '<!-- MANUAL_NOTES -->\n## 3. 补充技术状态备注\n- （可由 Agent 或人工在此补充关键文件路径与验证记录，自动同步时保留本节）\n',
  ].join('\n');
  fs.writeFileSync(p01, next01, 'utf8');

  // 更新 03_HANDOFF.md
  const p03 = path.join(handoffDir, '03_HANDOFF.md');
  const machine = (syncCfg && syncCfg.machineName) || os.hostname();
  const agent = options.sourceAgent || (syncCfg && syncCfg.defaultAgent) || 'WorkBuddy';

  if (options.importText && String(options.importText).trim()) {
    if (fs.existsSync(p03)) {
      const archName = `${nowStampStr()}_${machine.replace(/[^\w.-]+/g, '_')}.md`;
      fs.copyFileSync(p03, path.join(logsDir, archName));
    }
    const { body, matchedMarker } = extractHandoffBlock(options.importText);
    const doc = [
      `# 03_HANDOFF —— ${projName} 当前交接单（下一棒必读）`,
      '',
      `- **交接时间**：${nowDateTimeStr()}`,
      `- **交接来源**：${machine} / ${agent}`,
      `- **解析方式**：${matchedMarker ? '结构化 HANDOFF_START 标记' : '整段交接导入'}`,
      '',
      '---',
      '',
      body,
      '',
    ].join('\n');
    fs.writeFileSync(p03, doc, 'utf8');
  } else if (options.refreshHandoff || !fs.existsSync(p03)) {
    if (options.archivePrevious && fs.existsSync(p03)) {
      const archName = `${nowStampStr()}_${machine.replace(/[^\w.-]+/g, '_')}.md`;
      fs.copyFileSync(p03, path.join(logsDir, archName));
    }
    const summaryLine = String(options.summary || '').trim() || stage || '同步最新项目状态';
    const changedHint = Array.isArray(options.changedFiles) && options.changedFiles.length
      ? options.changedFiles.slice(0, 15).map((f) => `  - \`${f}\``).join('\n')
      : '  - （详见最近一次 Git 提交记录）';

    const doc = [
      `# 03_HANDOFF —— ${projName} 当前交接单（下一棒必读）`,
      '',
      `- **交接时间**：${nowDateTimeStr()}`,
      `- **交接来源**：${machine} / ${agent}`,
      `- **当前进度**：${status}（${progress}%）`,
      '',
      '## 本轮交接摘要',
      `- ${summaryLine}`,
      '',
      '## 当前阶段与卡点',
      `- **当前阶段**：${stage || '—'}`,
      `- **阻塞卡点**：${blocker || '无'}`,
      '',
      '## 下一步首要动作（换电脑 / 换 Agent 后第一件事）',
      `- ${nextStep || '读取 workbench-project.json 与 .ai-handoff/ 继续推进'}`,
      '',
      '## 本轮涉及文件',
      changedHint,
      '',
    ].join('\n');
    fs.writeFileSync(p03, doc, 'utf8');
  }
}

/* ---------------- 工厂主函数 ---------------- */

function createProjectGitSync(options = {}) {
  const userDataDir = options.userDataDir || process.cwd();
  const writeClipboard = typeof options.writeClipboard === 'function' ? options.writeClipboard : null;
  const getProjectsRoot = typeof options.getProjectsRoot === 'function'
    ? options.getProjectsRoot
    : () => projectScanner.defaultProjectsRoot();
  const giteeApiBase = String(options.giteeApiBase || 'https://gitee.com/api/v5').replace(/\/+$/, '');
  const configFile = path.join(userDataDir, CONFIG_FILENAME);

  function loadRawConfig() {
    const defaults = {
      version: 1,
      machineName: os.hostname(),
      defaultAgent: 'WorkBuddy',
      giteeUsername: '',
      giteeEmail: '',
      giteeTokenEnc: '',
      gitExe: '',
    };
    try {
      if (!fs.existsSync(configFile)) return defaults;
      const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      return {
        version: 1,
        machineName: String(parsed.machineName || defaults.machineName).trim() || defaults.machineName,
        defaultAgent: String(parsed.defaultAgent || defaults.defaultAgent).trim() || defaults.defaultAgent,
        giteeUsername: String(parsed.giteeUsername || '').trim(),
        giteeEmail: String(parsed.giteeEmail || '').trim(),
        giteeTokenEnc: String(parsed.giteeTokenEnc || ''),
        gitExe: String(parsed.gitExe || '').trim(),
      };
    } catch {
      return defaults;
    }
  }

  function resolveAuth(rawCfg) {
    const cfg = rawCfg || loadRawConfig();
    const dpapiToken = unprotectSecret(cfg.giteeTokenEnc);
    if (dpapiToken) {
      return {
        username: cfg.giteeUsername,
        token: dpapiToken,
        source: 'dpapi',
      };
    }
    const ext = readExternalHandoffAppCredential('gitee.com');
    if (ext && ext.token) {
      return {
        username: cfg.giteeUsername || ext.username,
        token: ext.token,
        source: 'external',
      };
    }
    return { username: cfg.giteeUsername, token: '', source: 'none' };
  }

  function getPublicConfig() {
    const cfg = loadRawConfig();
    const auth = resolveAuth(cfg);
    const detectedGitExe = findGitExe(cfg.gitExe);
    return {
      machineName: cfg.machineName,
      defaultAgent: cfg.defaultAgent,
      giteeUsername: auth.username || cfg.giteeUsername,
      giteeEmail: cfg.giteeEmail || (auth.username ? `${auth.username}@users.noreply.gitee.com` : ''),
      hasToken: Boolean(auth.token),
      tokenSource: auth.source,
      gitExe: cfg.gitExe,
      detectedGitExe,
      gitAvailable: Boolean(detectedGitExe),
    };
  }

  function saveConfig(patch = {}) {
    const prev = loadRawConfig();
    const next = {
      ...prev,
      machineName: patch.machineName !== undefined ? (String(patch.machineName).trim() || os.hostname()) : prev.machineName,
      defaultAgent: patch.defaultAgent !== undefined ? (String(patch.defaultAgent).trim() || 'WorkBuddy') : prev.defaultAgent,
      giteeUsername: patch.giteeUsername !== undefined ? String(patch.giteeUsername).trim() : prev.giteeUsername,
      giteeEmail: patch.giteeEmail !== undefined ? String(patch.giteeEmail).trim() : prev.giteeEmail,
      gitExe: patch.gitExe !== undefined ? String(patch.gitExe).trim() : prev.gitExe,
    };
    if (patch.clearToken) {
      next.giteeTokenEnc = '';
    } else if (typeof patch.giteeToken === 'string' && patch.giteeToken.trim()) {
      next.giteeTokenEnc = protectSecret(patch.giteeToken.trim());
    }
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    return { ok: true, config: getPublicConfig() };
  }

  /**
   * 带一次性临时凭据文件（用完即焚）与零黑框执行 Git 命令
   */
  function runGitWithAuth(cwd, args, { useAuth = false, timeoutMs = 45000 } = {}) {
    const cfg = loadRawConfig();
    const gitExe = findGitExe(cfg.gitExe);
    if (!gitExe) {
      return { ok: false, status: -1, stdout: '', stderr: '未检测到 Git 可执行文件，请在「Gitee 账号设置」中指定 PortableGit 路径' };
    }

    let tmpCredPath = '';
    let prefix = [];
    try {
      if (useAuth) {
        const auth = resolveAuth(cfg);
        if (auth.username && auth.token) {
          fs.mkdirSync(userDataDir, { recursive: true });
          tmpCredPath = path.join(userDataDir, `.git-cred-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
          const line = `https://${encodeURIComponent(auth.username)}:${encodeURIComponent(auth.token)}@gitee.com\n`;
          fs.writeFileSync(tmpCredPath, line, { encoding: 'utf8', mode: 0o600 });
          const posixCred = tmpCredPath.replace(/\\/g, '/');
          prefix = ['-c', 'credential.helper=', '-c', `credential.helper=store --file="${posixCred}"`];
        }
      }

      const fullArgs = cwd ? ['-C', cwd, ...prefix, ...args] : [...prefix, ...args];
      const proc = spawnSync(gitExe, fullArgs, {
        encoding: 'utf8',
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        env: buildGitEnv(gitExe),
      });
      return {
        ok: proc.status === 0,
        status: proc.status ?? -1,
        stdout: String(proc.stdout || ''),
        stderr: String(proc.stderr || (proc.error ? proc.error.message : '') || ''),
        gitExe,
      };
    } finally {
      if (tmpCredPath) {
        try {
          fs.unlinkSync(tmpCredPath);
        } catch {}
      }
    }
  }

  function inspectProject(dirPath, projectName = '', projectCode = '') {
    const cleanDir = String(dirPath || '').trim();
    if (!cleanDir || !fs.existsSync(cleanDir)) {
      return { ok: false, error: '项目本地目录不存在' };
    }
    const quick = inspectProjectQuickSyncMeta(cleanDir);
    const pubCfg = getPublicConfig();
    const res = {
      ok: true,
      dirPath: cleanDir,
      ...quick,
      dirtyCount: 0,
      aheadCount: 0,
      lastCommit: '',
      handoffText: '',
      suggestedSlug: suggestRepoSlug(projectName || path.basename(cleanDir), projectCode),
      config: pubCfg,
    };

    const p03 = path.join(cleanDir, '.ai-handoff', '03_HANDOFF.md');
    if (fs.existsSync(p03)) {
      try {
        res.handoffText = fs.readFileSync(p03, 'utf8');
      } catch {}
    }

    if (quick.hasGit && pubCfg.gitAvailable) {
      const st = runGitWithAuth(cleanDir, ['status', '--porcelain']);
      if (st.ok) {
        res.dirtyCount = st.stdout.split(/\r?\n/).filter((l) => l.trim()).length;
      }
      const lg = runGitWithAuth(cleanDir, ['log', '-n', '1', '--pretty=format:%h · %cr · %s']);
      if (lg.ok && lg.stdout.trim()) {
        res.lastCommit = lg.stdout.trim();
      }
      const up = runGitWithAuth(cleanDir, ['rev-list', '--count', '@{u}..HEAD']);
      if (up.ok && up.stdout.trim()) {
        res.aheadCount = Number(up.stdout.trim()) || 0;
      }
    }
    return res;
  }

  async function testGiteeToken(overrideToken = '') {
    const cfg = loadRawConfig();
    const auth = resolveAuth(cfg);
    const token = String(overrideToken || auth.token || '').trim();
    if (!token) {
      return { ok: false, error: '请先填写 Gitee 私人令牌' };
    }
    try {
      const res = await requestJson(`${giteeApiBase}/user`, { method: 'GET', token });
      if (res.status === 200 && res.data && res.data.login) {
        if (!cfg.giteeUsername) {
          saveConfig({ giteeUsername: res.data.login });
        }
        return {
          ok: true,
          login: res.data.login,
          name: res.data.name || res.data.login,
          message: `Gitee 连接成功：${res.data.name || res.data.login} (@${res.data.login})`,
          config: getPublicConfig(),
        };
      }
      return {
        ok: false,
        error: (res.data && res.data.message) ? `Gitee 认证失败：${res.data.message}` : `HTTP ${res.status}`,
      };
    } catch (err) {
      return { ok: false, error: (err && err.message) || '无法连接 Gitee API' };
    }
  }

  async function createGiteePrivateRepo({ repoName, repoSlug, description = '' }) {
    const cfg = loadRawConfig();
    const auth = resolveAuth(cfg);
    if (!auth.token) {
      return { ok: false, authRequired: true, error: '未配置 Gitee 私人令牌，请先在「Gitee 账号设置」中保存令牌' };
    }
    const slug = suggestRepoSlug(repoSlug || repoName || 'ai-project');
    const displayName = String(repoName || slug).trim();

    try {
      const userRes = await requestJson(`${giteeApiBase}/user`, { method: 'GET', token: auth.token });
      if (userRes.status !== 200 || !userRes.data || !userRes.data.login) {
        return { ok: false, authRequired: true, error: 'Gitee 私人令牌无效或已过期，请重新配置' };
      }
      const login = userRes.data.login;
      if (cfg.giteeUsername !== login) {
        saveConfig({ giteeUsername: login });
      }

      const createRes = await requestJson(`${giteeApiBase}/user/repos`, {
        method: 'POST',
        token: auth.token,
        body: {
          name: displayName,
          path: slug,
          description: String(description || `${displayName}（多电脑多 Agent 协同项目）`).slice(0, 200),
          private: true,
          has_issues: false,
          has_wiki: false,
          auto_init: false,
        },
      });

      if ((createRes.status === 201 || createRes.status === 200) && createRes.data && createRes.data.html_url) {
        const cloneUrl = createRes.data.html_url.endsWith('.git')
          ? createRes.data.html_url
          : `${createRes.data.html_url}.git`;
        return { ok: true, remoteUrl: cloneUrl, fullName: createRes.data.full_name, created: true };
      }

      // 若同名仓库已存在，直接复用该私有仓库地址
      const checkExist = await requestJson(`${giteeApiBase}/repos/${encodeURIComponent(login)}/${encodeURIComponent(slug)}`, {
        method: 'GET',
        token: auth.token,
      });
      if (checkExist.status === 200 && checkExist.data && checkExist.data.html_url) {
        const cloneUrl = checkExist.data.html_url.endsWith('.git')
          ? checkExist.data.html_url
          : `${checkExist.data.html_url}.git`;
        return { ok: true, remoteUrl: cloneUrl, fullName: checkExist.data.full_name, reused: true };
      }

      const errMsg = (createRes.data && (createRes.data.message || JSON.stringify(createRes.data.errors || ''))) || `HTTP ${createRes.status}`;
      return { ok: false, error: `创建 Gitee 私有仓库失败：${errMsg}` };
    } catch (err) {
      return { ok: false, error: (err && err.message) || '请求 Gitee API 失败' };
    }
  }

  async function listGiteeRepos() {
    const cfg = loadRawConfig();
    const auth = resolveAuth(cfg);
    if (!auth.token) {
      return { ok: false, authRequired: true, error: '请先在「Gitee 账号设置」中配置 Gitee 私人令牌' };
    }
    try {
      const res = await requestJson(
        `${giteeApiBase}/user/repos?sort=updated&direction=desc&per_page=100&affiliation=owner,collaborator`,
        { method: 'GET', token: auth.token }
      );
      if (res.status !== 200 || !Array.isArray(res.data)) {
        return {
          ok: false,
          authRequired: res.status === 401 || res.status === 403,
          error: (res.data && res.data.message) || `获取云端仓库列表失败 (HTTP ${res.status})`,
        };
      }

      const rootDir = getProjectsRoot();
      const localUrlMap = new Map();
      const localDirSet = new Set();
      if (rootDir && fs.existsSync(rootDir)) {
        try {
          for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
            if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
            localDirSet.add(ent.name.toLowerCase());
            const fullDir = path.join(rootDir, ent.name);
            const q = inspectProjectQuickSyncMeta(fullDir);
            if (q.remoteUrl) {
              localUrlMap.set(q.remoteUrl.replace(/\.git$/i, '').toLowerCase(), fullDir);
            }
          }
        } catch {}
      }

      const repos = res.data.map((r) => {
        const htmlUrl = String(r.html_url || '').trim();
        const cloneUrl = htmlUrl.endsWith('.git') ? htmlUrl : `${htmlUrl}.git`;
        const normKey = htmlUrl.replace(/\.git$/i, '').toLowerCase();
        const matchedDir = localUrlMap.get(normKey)
          || (localDirSet.has(String(r.name || '').toLowerCase()) ? path.join(rootDir, r.name) : '')
          || (localDirSet.has(String(r.path || '').toLowerCase()) ? path.join(rootDir, r.path) : '');
        return {
          id: r.id,
          name: r.name || r.path,
          path: r.path || r.name,
          fullName: r.full_name,
          private: Boolean(r.private),
          description: r.description || '',
          cloneUrl,
          updatedAt: r.updated_at || '',
          localExists: Boolean(matchedDir),
          localPath: matchedDir,
        };
      });

      return { ok: true, projectsRoot: rootDir, repos };
    } catch (err) {
      return { ok: false, error: (err && err.message) || '读取云端仓库失败' };
    }
  }

  function cloneGiteeProject({ remoteUrl, folderName = '', targetRoot = '' }) {
    const url = String(remoteUrl || '').trim();
    if (!url) return { ok: false, error: '仓库地址不能为空' };
    if (EMBEDDED_CRED_URL_RE.test(url)) {
      return { ok: false, error: '严禁在仓库 URL 中内嵌账号密码或 Token' };
    }
    const baseRoot = String(targetRoot || getProjectsRoot() || '').trim();
    if (!baseRoot) return { ok: false, error: '未设置本地项目根目录' };

    const inferredName = String(folderName || '').trim()
      || path.basename(url.replace(/\/+$/, '').replace(/\.git$/i, ''))
      || 'cloned-project';
    const safeFolder = inferredName.replace(/[<>:"/\\|?*]+/g, '_').trim();
    const destDir = path.resolve(baseRoot, safeFolder);
    if (fs.existsSync(destDir) && fs.readdirSync(destDir).length > 0) {
      return { ok: false, error: `本地目录已存在且非空：${destDir}` };
    }

    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    const cl = runGitWithAuth('', ['clone', url, destDir], { useAuth: true, timeoutMs: 120000 });
    if (!cl.ok) {
      const detail = (cl.stderr || cl.stdout).trim();
      if (isAuthError(detail)) {
        return { ok: false, authRequired: true, error: 'Gitee 私有仓库认证失败，请配置正确的账号与私人令牌', detail };
      }
      return { ok: false, error: `克隆失败：${detail}` };
    }

    return {
      ok: true,
      dirPath: destDir,
      folderName: safeFolder,
      message: `已成功拉取云端项目到：${destDir}`,
    };
  }

  async function pushProject(payload = {}) {
    const dirPath = String(payload.dirPath || '').trim();
    if (!dirPath || !fs.existsSync(dirPath)) {
      return { ok: false, error: '项目没有关联有效的本地文件夹' };
    }
    const pubCfg = getPublicConfig();
    if (!pubCfg.gitAvailable) {
      return { ok: false, error: '本机未检测到 Git，请在「Gitee 账号设置」中选择便携版 git.exe' };
    }

    let remoteUrl = String(payload.remoteUrl || '').trim();
    if (remoteUrl && EMBEDDED_CRED_URL_RE.test(remoteUrl)) {
      return { ok: false, error: '严禁在仓库 URL 中内嵌密码或 Token' };
    }

    const projectMeta = payload.projectMeta || null;
    const projName = String((projectMeta && projectMeta.name) || path.basename(dirPath)).trim();
    const projCode = String((projectMeta && projectMeta.code) || '').trim();

    // 0. 如请求了一键隔离违规附件，先移入 local_private/
    if (payload.isolateBlockedFiles) {
      const preScan = scanProjectSecurity(dirPath, pubCfg.detectedGitExe);
      if (preScan.isolatableFiles.length > 0) {
        isolateFilesToLocalPrivate(dirPath, preScan.isolatableFiles, pubCfg.detectedGitExe);
      }
    }

    // 1. 若需要自动在 Gitee 创建同名私有仓库
    let createdRepoInfo = null;
    if (payload.autoCreateRepo && !remoteUrl) {
      const createRes = await createGiteePrivateRepo({
        repoName: projName,
        repoSlug: payload.repoSlug || suggestRepoSlug(projName, projCode),
        description: (projectMeta && projectMeta.stage) || '',
      });
      if (!createRes.ok) return createRes;
      remoteUrl = createRes.remoteUrl;
      createdRepoInfo = createRes;
    }

    // 2. 确保 Git 初始化与身份、远程地址就绪
    if (!fs.existsSync(path.join(dirPath, '.git'))) {
      const initRes = runGitWithAuth(dirPath, ['init', '-b', 'master']);
      if (!initRes.ok) {
        const fallbackInit = runGitWithAuth(dirPath, ['init']);
        if (!fallbackInit.ok) return { ok: false, error: `git init 失败：${fallbackInit.stderr}` };
      }
    }

    const curName = runGitWithAuth(dirPath, ['config', 'user.name']).stdout.trim();
    const curEmail = runGitWithAuth(dirPath, ['config', 'user.email']).stdout.trim();
    if (!curName) {
      runGitWithAuth(dirPath, ['config', 'user.name', pubCfg.giteeUsername || pubCfg.machineName || 'saint']);
    }
    if (!curEmail) {
      runGitWithAuth(dirPath, ['config', 'user.email', pubCfg.giteeEmail || 'saint@users.noreply.gitee.com']);
    }

    if (remoteUrl) {
      const remList = runGitWithAuth(dirPath, ['remote']).stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (remList.includes('origin')) {
        runGitWithAuth(dirPath, ['remote', 'set-url', 'origin', remoteUrl]);
      } else {
        runGitWithAuth(dirPath, ['remote', 'add', 'origin', remoteUrl]);
      }
    }

    const quickAfterBind = inspectProjectQuickSyncMeta(dirPath);
    if (!quickAfterBind.hasRemote && !payload.skipPush) {
      return {
        ok: false,
        needRemoteSetup: true,
        suggestedSlug: suggestRepoSlug(projName, projCode),
        error: '该项目尚未绑定 Gitee 私有仓库，可一键自动创建私有库或填入已有仓库地址',
      };
    }

    // 3. 检测当前脏文件列表，同步更新 workbench-project.json 与 .ai-handoff/01 & 03
    const preStatus = runGitWithAuth(dirPath, ['status', '--porcelain']);
    const changedFiles = preStatus.stdout
      .split(/\r?\n/)
      .map((l) => l.slice(3).trim())
      .filter(Boolean);
    const hasImport = Boolean(payload.importText && String(payload.importText).trim());
    const hasChangesBeforeSync = changedFiles.length > 0 || hasImport || !fs.existsSync(path.join(dirPath, '.ai-handoff', '03_HANDOFF.md'));

    syncHandoffBrain(dirPath, projectMeta, pubCfg, {
      summary: payload.summary,
      importText: payload.importText,
      sourceAgent: payload.sourceAgent,
      refreshHandoff: hasChangesBeforeSync || Boolean(payload.summary),
      archivePrevious: hasChangesBeforeSync,
      changedFiles,
    });

    // 4. 强制安全门禁扫描（绝不允许密码/Token 或未隔离办公附件进入 Git）
    const sec = scanProjectSecurity(dirPath, pubCfg.detectedGitExe);
    if (sec.errors.length > 0) {
      return {
        ok: false,
        blocked: true,
        canAutoIsolate: sec.isolatableFiles.length > 0 && sec.isolatableFiles.length === sec.errors.length,
        security: sec,
        error: `安全门禁拦截 ${sec.errors.length} 项问题：${sec.errors[0].detail}`,
      };
    }

    // 5. git add & commit
    const addRes = runGitWithAuth(dirPath, ['add', '-A']);
    if (!addRes.ok) return { ok: false, error: `git add 失败：${addRes.stderr}` };

    let committed = false;
    let commitMsg = '';
    const postStatus = runGitWithAuth(dirPath, ['status', '--porcelain']);
    if (postStatus.stdout.trim()) {
      const summary = String(payload.summary || '').trim() || (projectMeta && projectMeta.stage) || 'sync project state';
      commitMsg = `[handoff] ${pubCfg.machineName}/${pubCfg.defaultAgent}: ${summary.slice(0, 72)}`;
      const cRes = runGitWithAuth(dirPath, ['commit', '-m', commitMsg]);
      if (!cRes.ok) {
        return { ok: false, error: `git commit 失败：${(cRes.stderr || cRes.stdout).trim()}` };
      }
      committed = true;
    }

    if (payload.skipPush) {
      return {
        ok: true,
        committed,
        pushed: false,
        remoteUrl: quickAfterBind.remoteUrl,
        message: committed ? `已完成本地安全提交：${commitMsg}` : '本地工作区无新改动',
      };
    }

    // 6. 检查是否与远端已完全同步，避免重复空推
    const upCheck = runGitWithAuth(dirPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    if (!committed && upCheck.ok) {
      const ahead = runGitWithAuth(dirPath, ['rev-list', '--count', '@{u}..HEAD']);
      if (ahead.ok && Number(ahead.stdout.trim() || '0') === 0) {
        return {
          ok: true,
          committed: false,
          pushed: false,
          upToDate: true,
          remoteUrl: quickAfterBind.remoteUrl,
          message: '当前项目与 Gitee 私有云已是最新状态，无需重复推送',
        };
      }
    }

    const pushArgs = upCheck.ok ? ['push'] : ['push', '-u', 'origin', 'HEAD'];
    const pushRes = runGitWithAuth(dirPath, pushArgs, { useAuth: true, timeoutMs: 90000 });
    if (!pushRes.ok) {
      const detail = (pushRes.stderr || pushRes.stdout).trim();
      if (isAuthError(detail)) {
        return {
          ok: false,
          authRequired: true,
          error: 'Gitee 登录认证失败，请在「Gitee 账号设置」中配置私人令牌后重试',
          detail,
        };
      }
      return { ok: false, error: `git push 失败（如远端有新提交请先点「拉取」）：${detail}` };
    }

    return {
      ok: true,
      committed,
      pushed: true,
      createdRepo: createdRepoInfo,
      remoteUrl: quickAfterBind.remoteUrl,
      message: createdRepoInfo
        ? `已自动创建 Gitee 私有库 (${createdRepoInfo.fullName}) 并完成首次安全上传！`
        : `已安全上传到 Gitee 私有云${commitMsg ? `（${commitMsg}）` : ''}`,
    };
  }

  function packHandoffPrompt({ dirPath, projectMeta = null, target = 'local', mode = 'full', copyToClipboard = true }) {
    const cleanDir = String(dirPath || '').trim();
    if (!cleanDir || !fs.existsSync(cleanDir)) {
      return { ok: false, error: '项目没有关联有效的本地文件夹' };
    }
    const pubCfg = getPublicConfig();
    syncHandoffBrain(cleanDir, projectMeta, pubCfg, { refreshHandoff: false });

    const readSafe = (rel) => {
      const p = path.join(cleanDir, '.ai-handoff', rel);
      return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim() : '';
    };
    const d00 = readSafe('00_PROJECT.md');
    const d01 = readSafe('01_STATE.md');
    const d02 = readSafe('02_DECISIONS.md');
    const d03 = readSafe('03_HANDOFF.md');

    let gitLogs = '（尚未生成 Git 提交记录）';
    if (fs.existsSync(path.join(cleanDir, '.git')) && pubCfg.gitAvailable) {
      const lg = runGitWithAuth(cleanDir, ['log', '-n', '5', '--oneline']);
      if (lg.ok && lg.stdout.trim()) gitLogs = lg.stdout.trim();
    }

    const nowStr = nowDateTimeStr();
    const projName = (projectMeta && projectMeta.name) || path.basename(cleanDir);
    let prompt = '';

    if (target === 'local') {
      prompt = [
        `请按本项目 \`.ai-handoff/\` 协议与 \`workbench-project.json\` 接续任务（当前电脑：${pubCfg.machineName}，时间：${nowStr}）。`,
        `项目目录：\`${cleanDir}\``,
        '',
        '开工前请先顺序读取：',
        '1. `workbench-project.json`',
        '2. `.ai-handoff/00_PROJECT.md`',
        '3. `.ai-handoff/01_STATE.md`',
        '4. `.ai-handoff/02_DECISIONS.md`',
        '5. `.ai-handoff/03_HANDOFF.md`',
        '',
        '【最近 Git 提交】',
        gitLogs,
        '',
        '【最新交接单摘要】',
        d03,
        '',
        '请先用一句话复述当前阶段与下一步目标，然后立即从「下一步首要动作」继续推进；完成后同步回写 `workbench-project.json` 与 `.ai-handoff/01_STATE.md`、`03_HANDOFF.md`。',
      ].join('\n');
    } else {
      const trim = (txt, max) => (mode === 'compact' && txt.length > max ? `${txt.slice(0, max)}\n... [精简模式已截断]` : txt);
      let topEntries = [];
      try {
        topEntries = fs
          .readdirSync(cleanDir, { withFileTypes: true })
          .filter((e) => !SKIP_SCAN_DIRS.has(e.name))
          .slice(0, 25)
          .map((e) => `- ${e.name}${e.isDirectory() ? '/' : ''}`);
      } catch {}

      prompt = [
        `# 【跨电脑 / 跨 Agent 项目接力上下文包：${projName}】`,
        `- 当前接手电脑：${pubCfg.machineName} | 时间：${nowStr}`,
        '- 请完全承接以下项目背景、实时进度与避坑决策，不要重复已排除的死路。',
        '',
        '## 一、项目根目录概览',
        topEntries.join('\n') || '- （空目录）',
        '',
        '## 二、最近 5 条 Git 提交',
        '```text',
        gitLogs,
        '```',
        '',
        '## 三、00_PROJECT（项目宪法）',
        trim(d00, 1600),
        '',
        '## 四、01_STATE（实时进度与子任务）',
        trim(d01, 1800),
        '',
        '## 五、02_DECISIONS（已拍板与避坑）',
        trim(d02, 1600),
        '',
        '## 六、03_HANDOFF（上一棒交接单）',
        d03,
        '',
        '---',
        '## 【收工回写格式要求】',
        '对话结束我要切回工作台或换电脑时，请严格按以下标记输出交接摘要，方便我一键粘贴导回隐藏式个人助手：',
        '```markdown',
        '<!-- HANDOFF_START -->',
        '## 本轮交接摘要',
        `- 交接来源：${pubCfg.machineName} / 豆包工作或DSH`,
        '- 完成事项：...',
        '- 当前阶段变化：...',
        '- 下一步首要动作：...',
        '<!-- HANDOFF_END -->',
        '```',
      ].join('\n');
    }

    try {
      const fallback = path.join(cleanDir, '.ai-handoff', '.clipboard_prompt.txt');
      fs.mkdirSync(path.dirname(fallback), { recursive: true });
      fs.writeFileSync(fallback, prompt, 'utf8');
    } catch {}

    let copied = false;
    if (copyToClipboard && writeClipboard) {
      try {
        writeClipboard(prompt);
        copied = true;
      } catch {}
    }

    return {
      ok: true,
      target,
      copied,
      prompt,
      length: prompt.length,
      message: copied
        ? `已复制${target === 'web' ? '【网页 AI 完整接力包】' : '【本地 Agent 唤醒交接词】'}到剪贴板（${prompt.length} 字），可直接 Ctrl+V`
        : `已生成交接提示词（${prompt.length} 字）`,
    };
  }

  function pullProject({ dirPath, projectMeta = null, target = 'local', copyPrompt = true }) {
    const cleanDir = String(dirPath || '').trim();
    if (!cleanDir || !fs.existsSync(cleanDir)) {
      return { ok: false, error: '项目没有关联有效的本地文件夹' };
    }
    const quick = inspectProjectQuickSyncMeta(cleanDir);
    if (!quick.hasGit || !quick.hasRemote) {
      return { ok: false, error: '该项目尚未绑定远程 Gitee 仓库，无法执行云端拉取' };
    }

    const pullRes = runGitWithAuth(cleanDir, ['pull', '--rebase', '--autostash'], {
      useAuth: true,
      timeoutMs: 90000,
    });
    if (!pullRes.ok) {
      const detail = (pullRes.stderr || pullRes.stdout).trim();
      if (isAuthError(detail)) {
        return {
          ok: false,
          authRequired: true,
          error: 'Gitee 认证失败，请在「Gitee 账号设置」中配置私人令牌后重试',
          detail,
        };
      }
      return { ok: false, error: `拉取冲突或失败：${detail}` };
    }

    const packRes = packHandoffPrompt({
      dirPath: cleanDir,
      projectMeta,
      target,
      copyToClipboard: copyPrompt,
    });

    const pullSummary = pullRes.stdout.trim() || '已是最新';
    return {
      ok: true,
      pullOutput: pullSummary,
      prompt: packRes.prompt || '',
      copied: Boolean(packRes.copied),
      message: `已从 Gitee 拉取最新进度${packRes.copied ? '，并将 AI 交接词复制到剪贴板' : ''}`,
    };
  }

  function importHandoffText({ dirPath, projectMeta = null, text = '', sourceAgent = '豆包工作' }) {
    const cleanDir = String(dirPath || '').trim();
    if (!cleanDir || !fs.existsSync(cleanDir)) {
      return { ok: false, error: '项目本地目录不存在' };
    }
    if (!String(text || '').trim()) {
      return { ok: false, error: '粘贴的交接内容为空' };
    }
    const pubCfg = getPublicConfig();
    const { matchedMarker } = extractHandoffBlock(text);
    syncHandoffBrain(cleanDir, projectMeta, pubCfg, {
      importText: text,
      sourceAgent,
    });
    const handoffText = fs.readFileSync(path.join(cleanDir, '.ai-handoff', '03_HANDOFF.md'), 'utf8');
    return {
      ok: true,
      matchedMarker,
      handoffText,
      message: `已导入 ${sourceAgent} 交接单到 .ai-handoff/03_HANDOFF.md`,
    };
  }

  function createLocalZipBackup({ dirPath, mode = 'standard', note = '' }) {
    const cleanDir = String(dirPath || '').trim();
    if (!cleanDir || !fs.existsSync(cleanDir)) {
      return { ok: false, error: '项目本地目录不存在' };
    }
    const root = path.resolve(cleanDir);
    const backupDir = path.join(root, 'local_private', 'backups');
    fs.mkdirSync(backupDir, { recursive: true });

    const pubCfg = getPublicConfig();
    const entries = [];
    const hashes = {};

    const walk = (cur) => {
      let items = [];
      try {
        items = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        return;
      }
      for (const it of items) {
        const full = path.join(cur, it.name);
        const relPosix = path.relative(root, full).replace(/\\/g, '/');
        if (it.isDirectory()) {
          if (['.git', 'node_modules', 'dist', 'build', 'out', '.next', '__pycache__', '.venv', 'venv', '.stfolder', '.stversions'].includes(it.name)) {
            continue;
          }
          if (relPosix === 'local_private/backups' || relPosix.startsWith('local_private/backups/')) {
            continue; // 严防套娃打包
          }
          if (mode === 'standard' && (relPosix === 'local_private' || relPosix.startsWith('local_private/'))) {
            continue;
          }
          walk(full);
        } else if (it.isFile()) {
          if (SKIP_SCAN_REL.has(relPosix) && relPosix !== 'config/sensitive_patterns.json') continue;
          if (it.name.includes('.sync-conflict-') || it.name.endsWith('.tmp') || it.name.endsWith('.pyc')) continue;
          let st;
          let data;
          try {
            st = fs.statSync(full);
            data = fs.readFileSync(full);
          } catch {
            continue;
          }
          hashes[relPosix] = crypto.createHash('sha256').update(data).digest('hex');
          entries.push({ name: relPosix, data, mtime: st.mtime });
        }
      }
    };
    walk(root);

    const createdAt = nowDateTimeStr();
    const manifest = {
      created_at: createdAt,
      mode,
      machine_name: pubCfg.machineName,
      note: String(note || '').trim(),
      file_count: entries.length,
      files: hashes,
    };
    entries.push({
      name: '_backup_manifest.json',
      data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
      mtime: new Date(),
    });

    const stamp = nowStampStr();
    let filename = `backup_${mode}_${stamp}.zip`;
    let outPath = path.join(backupDir, filename);
    let idx = 1;
    while (fs.existsSync(outPath)) {
      filename = `backup_${mode}_${stamp}_${idx++}.zip`;
      outPath = path.join(backupDir, filename);
    }

    const zipBuf = buildUtf8ZipBuffer(entries);
    fs.writeFileSync(outPath, zipBuf);

    return {
      ok: true,
      filename,
      path: outPath,
      backupDir,
      mode,
      fileCount: entries.length - 1,
      sizeBytes: zipBuf.length,
      createdAt,
      message: `已创建本地 ZIP 备份：${filename}（${entries.length - 1} 个文件，存于 local_private/backups/）`,
    };
  }

  return {
    getPublicConfig,
    saveConfig,
    inspectProject,
    testGiteeToken,
    createGiteePrivateRepo,
    listGiteeRepos,
    cloneGiteeProject,
    pushProject,
    pullProject,
    packHandoffPrompt,
    importHandoffText,
    createLocalZipBackup,
    scanProjectSecurity,
    isolateFilesToLocalPrivate,
  };
}

module.exports = {
  createProjectGitSync,
  inspectProjectQuickSyncMeta,
  suggestRepoSlug,
  extractHandoffBlock,
  buildUtf8ZipBuffer,
  scanProjectSecurity,
};
