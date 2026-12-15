'use strict';

/**
 * 纯净标准 WebDAV 云同步引擎（零外部依赖）。
 *
 * 支持：
 *   - 坚果云官方 WebDAV（https://dav.jianguoyun.com/dav/）
 *   - 百度网盘（通过 Alist / OpenList 标准 WebDAV）
 *   - 夸克网盘（通过 Alist / OpenList 标准 WebDAV）
 *   - 通用标准 WebDAV（Nextcloud / 群晖等）
 *
 * 冲突保护：
 *   - 维护 %APPDATA%/deepseek-floatball/sync-manifest.json
 *   - 两端同时改动且 hash 不一致时，保留一方同时把另一方写入 conflicts/ 备份，绝不静默丢数据。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { encryptData, decryptData } = require('./cloud-vault');

const WEBDAV_PRESETS = {
  jianguoyun: {
    id: 'jianguoyun',
    label: '坚果云（推荐）',
    defaultUrl: 'https://dav.jianguoyun.com/dav/',
    guide:
      '登录坚果云网页版 -> 右上角账户信息 -> 安全选项 -> 第三方应用管理 -> 添加应用密码，填邮箱和刚生成的应用密码即可。',
  },
  baidu_webdav: {
    id: 'baidu_webdav',
    label: '百度网盘 (Alist WebDAV)',
    defaultUrl: 'http://127.0.0.1:5244/dav/百度网盘/',
    guide:
      '本机或内网部署 Alist / OpenList 并挂载百度网盘后，填入其 /dav/百度网盘/ 地址及 Alist 账号密码（纯净标准 WebDAV）。',
  },
  quark_webdav: {
    id: 'quark_webdav',
    label: '夸克网盘 (Alist WebDAV)',
    defaultUrl: 'http://127.0.0.1:5244/dav/夸克网盘/',
    guide:
      '本机或内网部署 Alist / OpenList 并挂载夸克网盘后，填入其 /dav/夸克网盘/ 地址及 Alist 账号密码（纯净标准 WebDAV）。',
  },
  custom_webdav: {
    id: 'custom_webdav',
    label: '自定义 WebDAV',
    defaultUrl: 'https://',
    guide: '支持 Nextcloud、群晖 NAS、自建 WebDAV 服务，填写完整根地址与账号密码。',
  },
};

const KB_EXT_RE = /\.(md|markdown|txt)$/i;
const KB_MAX_FILE_BYTES = 5 * 1024 * 1024;
const KB_MAX_FILES = 400;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function authHeader(cfg) {
  const token = Buffer.from(`${cfg.username || ''}:${cfg.password || ''}`, 'utf8').toString('base64');
  return `Basic ${token}`;
}

function normalizeRel(relPath) {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s && s !== '.' && s !== '..')
    .join('/');
}

function buildDavUrl(baseUrl, relPath = '') {
  const rawBase = String(baseUrl || '').trim();
  if (!rawBase) throw new Error('WebDAV 地址不能为空');
  const u = new URL(/^https?:\/\//i.test(rawBase) ? rawBase : `https://${rawBase}`);
  const baseSegs = u.pathname.split('/').filter(Boolean).map((s) => {
    try {
      return decodeURIComponent(s);
    } catch (_) {
      return s;
    }
  });
  const relSegs = normalizeRel(relPath).split('/').filter(Boolean);
  const allSegs = [...baseSegs, ...relSegs].map((s) => encodeURIComponent(s));
  u.pathname = `/${allSegs.join('/')}`;
  return u.toString();
}

async function davRequest(cfg, method, relPath, options = {}) {
  const url = buildDavUrl(cfg.url, relPath);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 20000);
  const headers = {
    Authorization: authHeader(cfg),
    ...(options.headers || {}),
  };
  try {
    return await fetch(url, {
      method,
      headers,
      body: options.body,
      signal: controller.signal,
    });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('WebDAV 请求超时，请检查网盘地址与网络');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function decodeXmlEntities(text) {
  return String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function parsePropfindXml(xmlText) {
  const items = [];
  const respRe = /<(?:\w+:)?response\b[^>]*>([\s\S]*?)<\/(?:\w+:)?response>/gi;
  let m;
  while ((m = respRe.exec(xmlText)) !== null) {
    const block = m[1];
    const hrefMatch = block.match(/<(?:\w+:)?href\b[^>]*>([\s\S]*?)<\/(?:\w+:)?href>/i);
    const etagMatch = block.match(/<(?:\w+:)?getetag\b[^>]*>([\s\S]*?)<\/(?:\w+:)?getetag>/i);
    const modMatch = block.match(/<(?:\w+:)?getlastmodified\b[^>]*>([\s\S]*?)<\/(?:\w+:)?getlastmodified>/i);
    const lenMatch = block.match(/<(?:\w+:)?getcontentlength\b[^>]*>([\s\S]*?)<\/(?:\w+:)?getcontentlength>/i);
    const isDir = /<(?:\w+:)?collection\b[^>]*\/?>/i.test(block);
    if (!hrefMatch) continue;
    let href = decodeXmlEntities(hrefMatch[1].trim());
    try {
      if (/^https?:\/\//i.test(href)) href = new URL(href).pathname;
      href = decodeURIComponent(href);
    } catch (_) {}
    items.push({
      href,
      etag: etagMatch ? decodeXmlEntities(etagMatch[1].trim()).replace(/^"|"$/g, '') : '',
      lastModified: modMatch ? modMatch[1].trim() : '',
      size: lenMatch ? Number(lenMatch[1].trim()) || 0 : 0,
      isDir,
    });
  }
  return items;
}

async function testConnection(cfg) {
  if (!cfg || !cfg.url || !cfg.username || !cfg.password) {
    return { ok: false, error: '请填写 WebDAV 地址、用户名和应用密码' };
  }
  try {
    const res = await davRequest(cfg, 'PROPFIND', '', {
      headers: {
        Depth: '0',
        'Content-Type': 'application/xml; charset=utf-8',
      },
      body: '<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><displayname/></prop></propfind>',
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: '账号或应用密码认证失败（HTTP ' + res.status + '）' };
    }
    if (res.status === 404) {
      return { ok: false, error: 'WebDAV 路径不存在（404），请核对根目录 URL' };
    }
    if (res.status >= 200 && res.status < 300) {
      return { ok: true, message: 'WebDAV 连接成功（HTTP ' + res.status + '）' };
    }
    return { ok: false, error: 'WebDAV 返回状态 HTTP ' + res.status };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'WebDAV 连接失败' };
  }
}

async function ensureDir(cfg, relDir) {
  const segs = normalizeRel(relDir).split('/').filter(Boolean);
  let cur = '';
  for (const s of segs) {
    cur = cur ? `${cur}/${s}` : s;
    const res = await davRequest(cfg, 'MKCOL', cur);
    // 201 创建成功，405 已存在，200/301/302 部分网盘已存在返回
    if ([200, 201, 204, 301, 302, 405].includes(res.status)) continue;
    if (res.status === 401 || res.status === 403) {
      throw new Error(`无权限创建远端目录 ${cur}（HTTP ${res.status}）`);
    }
  }
}

async function getFile(cfg, relPath) {
  const res = await davRequest(cfg, 'GET', relPath);
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`下载 ${relPath} 失败（HTTP ${res.status}）`);
  }
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

async function putFile(cfg, relPath, buf) {
  const parent = normalizeRel(path.posix.dirname(normalizeRel(relPath)));
  if (parent && parent !== '.') {
    await ensureDir(cfg, parent);
  }
  const res = await davRequest(cfg, 'PUT', relPath, {
    headers: { 'Content-Type': 'application/octet-stream' },
    body: buf,
  });
  if (!res.ok && res.status !== 201 && res.status !== 204) {
    throw new Error(`上传 ${relPath} 失败（HTTP ${res.status}）`);
  }
}

async function listDirRecursive(cfg, relDir, depthGuard = 0) {
  if (depthGuard > 6) return [];
  const res = await davRequest(cfg, 'PROPFIND', relDir, {
    headers: {
      Depth: '1',
      'Content-Type': 'application/xml; charset=utf-8',
    },
    body: '<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><getetag/><getlastmodified/><getcontentlength/><resourcetype/></prop></propfind>',
  });
  if (res.status === 404) return [];
  if (!res.ok && res.status !== 207) {
    throw new Error(`列举远端目录 ${relDir} 失败（HTTP ${res.status}）`);
  }
  const xml = await res.text();
  const entries = parsePropfindXml(xml);
  const reqPath = new URL(buildDavUrl(cfg.url, relDir)).pathname;
  let normReq;
  try {
    normReq = decodeURIComponent(reqPath).replace(/\/+$/, '');
  } catch (_) {
    normReq = reqPath.replace(/\/+$/, '');
  }

  const out = [];
  for (const item of entries) {
    const cleanHref = item.href.replace(/\/+$/, '');
    if (cleanHref === normReq) continue;
    const baseName = cleanHref.split('/').filter(Boolean).pop();
    if (!baseName) continue;
    const childRel = `${normalizeRel(relDir)}/${baseName}`;
    if (item.isDir) {
      const sub = await listDirRecursive(cfg, childRel, depthGuard + 1);
      out.push(...sub);
    } else {
      out.push({ relPath: childRel, etag: item.etag, lastModified: item.lastModified, size: item.size });
    }
  }
  return out;
}

function loadManifest(manifestPath) {
  try {
    if (fs.existsSync(manifestPath)) {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.items) return parsed;
    }
  } catch (_) {}
  return { version: 1, items: {} };
}

function saveManifest(manifestPath, manifest) {
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const tmp = `${manifestPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, manifestPath);
  } catch (_) {
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch (_) {}
  }
}

function writeConflictCopy(conflictsDir, relName, contentBuf) {
  fs.mkdirSync(conflictsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const ext = path.extname(relName);
  const stem = path.basename(relName, ext).replace(/[^\w\u4e00-\u9fa5.-]/g, '_');
  const outName = `${stem}.conflict-${stamp}${ext || '.dat'}`;
  const outPath = path.join(conflictsDir, outName);
  fs.writeFileSync(outPath, contentBuf);
  return outPath;
}

function encodeForCloud(plainBuf, e2ee) {
  if (e2ee && e2ee.enabled) {
    return encryptData(plainBuf, e2ee.passphrase);
  }
  return plainBuf;
}

function decodeFromCloud(rawBuf, e2ee) {
  return decryptData(rawBuf, e2ee ? e2ee.passphrase : '');
}

function collectLocalKbFiles(kbRoot) {
  const out = [];
  if (!kbRoot || !fs.existsSync(kbRoot)) return out;
  function walk(dir) {
    if (out.length >= KB_MAX_FILES) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const ent of entries) {
      if (out.length >= KB_MAX_FILES) break;
      if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && KB_EXT_RE.test(ent.name)) {
        try {
          const st = fs.statSync(full);
          if (st.size <= KB_MAX_FILE_BYTES) {
            const rel = path.relative(kbRoot, full).replace(/\\/g, '/');
            out.push({ rel, full, mtimeMs: st.mtimeMs });
          }
        } catch (_) {}
      }
    }
  }
  walk(kbRoot);
  return out;
}

/**
 * 执行一次 WebDAV 同步。
 * @param {object} params
 */
async function syncWithWebdav(params) {
  const {
    cfg,
    e2ee,
    scopes,
    direction = 'both', // 'both' | 'push' | 'pull'
    userDataDir,
    kbRoot,
    readKanbanPlain,
    applyKanbanPlain,
    readStatePlain,
    applyStatePlain,
  } = params;

  const baseDir = normalizeRel(cfg.remoteDir || '隐藏式个人助手') || '隐藏式个人助手';
  const manifestPath = path.join(userDataDir, 'sync-manifest.json');
  const conflictsDir = path.join(userDataDir, 'conflicts');
  const manifest = loadManifest(manifestPath);
  const details = [];
  let reloadedKanban = false;
  let reloadedState = false;
  let reloadedKb = false;

  await ensureDir(cfg, `${baseDir}/data`);

  async function syncJsonScope(scopeKey, remoteRel, readPlainFn, applyPlainFn) {
    const localBuf = Buffer.from(readPlainFn(), 'utf8');
    const localHash = sha256(localBuf);
    const prev = manifest.items[scopeKey] || { localHash: '', remoteHash: '' };

    const rawRemote = await getFile(cfg, remoteRel);
    const remotePlain = rawRemote ? decodeFromCloud(rawRemote, e2ee) : null;
    const remoteHash = remotePlain ? sha256(remotePlain) : '';

    if (direction === 'push') {
      await putFile(cfg, remoteRel, encodeForCloud(localBuf, e2ee));
      manifest.items[scopeKey] = {
        localHash,
        remoteHash: localHash,
        syncedAt: new Date().toISOString(),
      };
      details.push(`${scopeKey}: 已上传到网盘`);
      return;
    }

    if (direction === 'pull') {
      if (!remotePlain) {
        details.push(`${scopeKey}: 网盘暂无备份`);
        return;
      }
      if (remoteHash !== localHash) {
        if (localHash && prev.localHash && localHash !== prev.localHash) {
          writeConflictCopy(conflictsDir, `${scopeKey}.json`, localBuf);
        }
        applyPlainFn(remotePlain.toString('utf8'));
        details.push(`${scopeKey}: 已从网盘拉取覆盖本地`);
        return true;
      }
      details.push(`${scopeKey}: 已是最新`);
      return;
    }

    // 双向增量
    if (!remotePlain) {
      await putFile(cfg, remoteRel, encodeForCloud(localBuf, e2ee));
      manifest.items[scopeKey] = {
        localHash,
        remoteHash: localHash,
        syncedAt: new Date().toISOString(),
      };
      details.push(`${scopeKey}: 首次上传到网盘`);
      return;
    }

    if (localHash === remoteHash) {
      manifest.items[scopeKey] = { localHash, remoteHash, syncedAt: new Date().toISOString() };
      details.push(`${scopeKey}: 一致`);
      return;
    }

    const localChanged = prev.localHash !== localHash;
    const remoteChanged = prev.remoteHash !== remoteHash;

    if (localChanged && !remoteChanged) {
      await putFile(cfg, remoteRel, encodeForCloud(localBuf, e2ee));
      manifest.items[scopeKey] = { localHash, remoteHash: localHash, syncedAt: new Date().toISOString() };
      details.push(`${scopeKey}: 本地改动已上传`);
      return;
    }

    if (!localChanged && remoteChanged) {
      applyPlainFn(remotePlain.toString('utf8'));
      manifest.items[scopeKey] = { localHash: remoteHash, remoteHash, syncedAt: new Date().toISOString() };
      details.push(`${scopeKey}: 网盘改动已同步到本地`);
      return true;
    }

    // 双端都有改动（或首次无基线且不一致）：比较 updatedAt 时间戳，败方写入 conflicts/
    let localTs = 0;
    let remoteTs = 0;
    try {
      localTs = Date.parse(JSON.parse(localBuf.toString('utf8')).updatedAt || '') || 0;
    } catch (_) {}
    try {
      remoteTs = Date.parse(JSON.parse(remotePlain.toString('utf8')).updatedAt || '') || 0;
    } catch (_) {}

    if (remoteTs > localTs) {
      writeConflictCopy(conflictsDir, `${scopeKey}.local.json`, localBuf);
      applyPlainFn(remotePlain.toString('utf8'));
      manifest.items[scopeKey] = { localHash: remoteHash, remoteHash, syncedAt: new Date().toISOString() };
      details.push(`${scopeKey}: 冲突已保留本地副本并采用较新的网盘数据`);
      return true;
    }

    writeConflictCopy(conflictsDir, `${scopeKey}.remote.json`, remotePlain);
    await putFile(cfg, remoteRel, encodeForCloud(localBuf, e2ee));
    manifest.items[scopeKey] = { localHash, remoteHash: localHash, syncedAt: new Date().toISOString() };
    details.push(`${scopeKey}: 冲突已保留远端副本并上传本地数据`);
  }

  if (scopes.kanban) {
    const changed = await syncJsonScope(
      'kanban',
      `${baseDir}/data/kanban.json`,
      readKanbanPlain,
      applyKanbanPlain
    );
    if (changed) reloadedKanban = true;
  }

  if (scopes.workbenchState) {
    const changed = await syncJsonScope(
      'workbenchState',
      `${baseDir}/data/workbench-state.json`,
      readStatePlain,
      applyStatePlain
    );
    if (changed) reloadedState = true;
  }

  if (scopes.kb && kbRoot) {
    const kbRemoteRoot = `${baseDir}/kb`;
    await ensureDir(cfg, kbRemoteRoot);
    const localFiles = collectLocalKbFiles(kbRoot);
    const localMap = new Map(localFiles.map((f) => [f.rel, f]));
    const remoteFiles = direction === 'push' ? [] : await listDirRecursive(cfg, kbRemoteRoot);
    const remoteMap = new Map();
    for (const rf of remoteFiles) {
      const rel = rf.relPath.slice(kbRemoteRoot.length + 1);
      if (KB_EXT_RE.test(rel)) remoteMap.set(rel, rf);
    }

    let upCnt = 0;
    let downCnt = 0;

    if (direction !== 'pull') {
      for (const [rel, lf] of localMap) {
        const key = `kb:${rel}`;
        const localBuf = fs.readFileSync(lf.full);
        const localHash = sha256(localBuf);
        const prev = manifest.items[key] || { localHash: '', remoteHash: '' };
        const hasRemote = remoteMap.has(rel);
        if (!hasRemote || (direction === 'push' && prev.remoteHash !== localHash) || prev.localHash !== localHash) {
          await putFile(cfg, `${kbRemoteRoot}/${rel}`, encodeForCloud(localBuf, e2ee));
          manifest.items[key] = { localHash, remoteHash: localHash, syncedAt: new Date().toISOString() };
          upCnt += 1;
        }
      }
    }

    if (direction !== 'push') {
      for (const [rel, rf] of remoteMap) {
        const key = `kb:${rel}`;
        const prev = manifest.items[key] || { localHash: '', remoteHash: '' };
        const localEntry = localMap.get(rel);
        const remoteMarker = rf.etag || rf.lastModified || String(rf.size);
        if (!localEntry || direction === 'pull' || prev.remoteMeta !== remoteMarker) {
          const rawRemote = await getFile(cfg, rf.relPath);
          if (!rawRemote) continue;
          const remotePlain = decodeFromCloud(rawRemote, e2ee);
          const remoteHash = sha256(remotePlain);
          const destPath = path.join(kbRoot, ...rel.split('/'));
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          if (localEntry) {
            const localBuf = fs.readFileSync(localEntry.full);
            const localHash = sha256(localBuf);
            if (localHash === remoteHash) {
              manifest.items[key] = { localHash, remoteHash, remoteMeta: remoteMarker, syncedAt: new Date().toISOString() };
              continue;
            }
            if (direction === 'both' && prev.localHash && localHash !== prev.localHash) {
              writeConflictCopy(conflictsDir, rel, localBuf);
            }
          }
          fs.writeFileSync(destPath, remotePlain);
          manifest.items[key] = {
            localHash: remoteHash,
            remoteHash,
            remoteMeta: remoteMarker,
            syncedAt: new Date().toISOString(),
          };
          downCnt += 1;
          reloadedKb = true;
        }
      }
    }
    details.push(`知识库: 上传 ${upCnt} 篇 / 下载 ${downCnt} 篇`);
  }

  saveManifest(manifestPath, manifest);
  return {
    ok: true,
    details,
    reloadedKanban,
    reloadedState,
    reloadedKb,
  };
}

module.exports = {
  WEBDAV_PRESETS,
  testConnection,
  syncWithWebdav,
  buildDavUrl,
};
