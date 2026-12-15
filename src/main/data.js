'use strict';

/**
 * 工作台的数据层。
 *
 * 三块内容全在主进程跑（渲染层是 sandbox，碰不到 fs）：
 *   1. MES 缺陷记录导入与统计  —— 表格解析、列自适应、按日期/缺陷/产品聚合
 *   2. 项目自检               —— 版本、源码规模、最近改动、改动记录、跑测试
 *   3. 本地知识库检索          —— 扫 Markdown/TXT，做标题与正文匹配
 *
 * 一条原则：解析结果尽量贴原始数据，不替用户补猜。没有产量列就不算 PPM。
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

let XLSX = null;
try {
  XLSX = require('xlsx');
} catch (_) {
  XLSX = null;
}

/* ============================================================
 * 通用小工具
 * ============================================================ */

function cellText(value) {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return formatDate(value);
  return String(value).replace(/\u00a0/g, ' ').trim();
}

function formatDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 解析日期：Date 对象、Excel 序列号、常见中英文日期串。
 * 解析不出来返回空串 —— 宁可缺，不要乱填。
 */
function parseDate(value) {
  if (value === null || value === undefined || value === '') return '';
  if (value instanceof Date && !Number.isNaN(value.getTime())) return formatDate(value);

  if (typeof value === 'number' && value > 20000 && value < 80000) {
    // Excel 序列号（1900 起算），只接受 1954~2119 这个区间
    const ms = Math.round((value - 25569) * 86400 * 1000);
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return formatDate(d);
    return '';
  }

  const text = String(value).trim();
  if (!text) return '';

  // 2026-11-20 / 2026/11/20 / 2026.11.20 / 20261120
  let m = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) {
    return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  }
  m = text.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;

  // 2026年11月20日
  m = text.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (m) {
    return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  }

  // 11/20/2026（美式）与 20/11/2026 分不清，只在明确 >=13 的月份时兜一下
  m = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a > 12 && b <= 12) return `${m[3]}-${String(b).padStart(2, '0')}-${String(a).padStart(2, '0')}`;
    return `${m[3]}-${String(a).padStart(2, '0')}-${String(b).padStart(2, '0')}`;
  }

  // 11月20日（补当前年）
  m = text.match(/^(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (m) {
    return `${new Date().getFullYear()}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  }

  const fallback = new Date(text);
  if (!Number.isNaN(fallback.getTime())) return formatDate(fallback);
  return '';
}

function parseNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const text = String(value === null || value === undefined ? '' : value).replace(/[,\s]/g, '');
  const m = text.match(/-?\d+(?:\.\d+)?/);
  if (!m) return 0;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : 0;
}

/* ============================================================
 * 1. MES 缺陷记录
 * ============================================================ */

/** 列名识别规则，按优先级排（先匹配到的列胜出） */
const COLUMN_RULES = [
  { key: 'date', priority: 0, test: /(发生日期|日期|时间|date|day|created|occur)/i },
  { key: 'defect', priority: 0, test: /(缺陷类型|缺陷类别|缺陷分类|不良类型|不良类别|问题类别|类型|类别|分类|defect.?type|category|type|code)/i },
  { key: 'defect', priority: 1, test: /(缺陷描述|不良描述|缺陷现象|不良现象|问题描述|故障描述|描述|现象|defect|issue|problem|fault|remark|备注)/i },
  { key: 'product', priority: 0, test: /(产品名称|产品|物料名称|物料|料号|零件|型号|product|part|item|model|material)/i },
  { key: 'qty', priority: 0, test: /(不良数量|缺陷数量|不良数|数量|次数|qty|quantity|count|pcs)/i },
  { key: 'workOrder', priority: 0, test: /(工单|订单|批次|生产单|order|batch|lot)/i },
  { key: 'line', priority: 0, test: /(产线|线体|工序|工位|车间|line|station|process|workshop)/i },
];

/**
 * 在前若干行里找表头行：优先含已知关键词最多的一行，其次非空单元格最多的一行。
 */
function findHeaderRow(rows) {
  let bestIndex = 0;
  let bestScore = -1;
  const limit = Math.min(rows.length, 12);

  for (let i = 0; i < limit; i += 1) {
    const row = rows[i] || [];
    const filled = row.filter((cell) => cellText(cell) !== '').length;
    if (filled < 2) continue;

    let hits = 0;
    for (const cell of row) {
      const text = cellText(cell);
      if (!text) continue;
      if (COLUMN_RULES.some((rule) => rule.test.test(text))) hits += 1;
    }
    // 关键词命中优先；同等命中看填得满不满
    const score = hits * 100 + filled;
    if (score > bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }
  return bestIndex;
}

function mapColumns(headerRow) {
  const headers = headerRow.map((cell) => cellText(cell));
  const mapping = {};
  const used = new Set();

  const ordered = [...COLUMN_RULES].sort((a, b) => a.priority - b.priority);

  for (const rule of ordered) {
    if (mapping[rule.key]) continue;
    for (let i = 0; i < headers.length; i += 1) {
      if (used.has(i)) continue;
      const text = headers[i];
      if (!text) continue;
      if (rule.test.test(text)) {
        mapping[rule.key] = { index: i, name: text };
        used.add(i);
        break;
      }
    }
  }
  return { headers, mapping };
}

function readTable(filePath) {
  const ext = path.extname(filePath).toLowerCase();

  if (ext === '.csv' || ext === '.txt') {
    const buf = fs.readFileSync(filePath);
    // 先按 utf8 解，出现大量替换字符说明多半是 GBK（MES 导出常见）
    const asUtf8 = buf.toString('utf8');
    const bad = (asUtf8.match(/\uFFFD/g) || []).length;
    if (bad > 3) {
      if (!XLSX) throw new Error('缺少表格解析库，无法读取 GBK 编码的 CSV');
      const wb = XLSX.read(buf, { type: 'buffer', codepage: 936, raw: false });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      return { rows: XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false }), sheetName: 'CSV' };
    }
    if (!XLSX) {
      // 没有库也能读最朴素的 CSV
      const rows = asUtf8.split(/\r?\n/).filter((line) => line.trim()).map(splitCsvLine);
      return { rows, sheetName: 'CSV' };
    }
    const wb = XLSX.read(asUtf8, { type: 'string', raw: false });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    return { rows: XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false }), sheetName: 'CSV' };
  }

  if (!XLSX) throw new Error('缺少表格解析库（xlsx），请先安装依赖');
  const wb = XLSX.readFile(filePath, { cellDates: true });
  const sheetName = wb.SheetNames[0];
  const sheet = wb.Sheets[sheetName];
  return {
    rows: XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: true }),
    sheetName,
  };
}

function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function normalizeDefect(text) {
  let value = cellText(text).replace(/\s+/g, ' ');
  value = value.replace(/[。，,；;、.]+$/g, '');
  if (value.length > 40) value = `${value.slice(0, 40)}…`;
  return value || '未填写';
}

function topN(map, n) {
  return Array.from(map.entries())
    .sort((a, b) => b[1].count - a[1].count || b[1].qty - a[1].qty)
    .slice(0, n)
    .map(([name, item]) => ({ name, count: item.count, qty: item.qty }));
}

/**
 * 导入一个 MES 导出文件，返回统计结果（同时落盘缓存，下次打开直接看）。
 * @param {string} filePath
 * @param {{cacheFile?: string}} options
 */
function importMesFile(filePath, options) {
  const opts = options || {};
  const stat = fs.statSync(filePath);
  const { rows, sheetName } = readTable(filePath);

  if (!rows.length) throw new Error('表格是空的');

  const headerIndex = findHeaderRow(rows);
  const headerRow = rows[headerIndex] || [];
  const { headers, mapping } = mapColumns(headerRow);

  if (!mapping.date && !mapping.defect) {
    throw new Error('没认出日期列和缺陷列，请确认这是缺陷记录表，或在设置里手工指定列');
  }

  const records = [];
  for (let i = headerIndex + 1; i < rows.length; i += 1) {
    const row = rows[i] || [];
    if (!row.length) continue;

    const date = mapping.date ? parseDate(row[mapping.date.index]) : '';
    const defect = mapping.defect ? normalizeDefect(row[mapping.defect.index]) : '';
    const product = mapping.product ? cellText(row[mapping.product.index]) || '未填写' : '未填写';
    const qty = mapping.qty ? parseNumber(row[mapping.qty.index]) : 1;

    // 整行都空 / 合计行，跳过
    const blank = row.every((cell) => cellText(cell) === '');
    if (blank) continue;
    if (/^(合计|总计|小计|total)$/i.test(defect)) continue;
    if (!defect && !date) continue;

    records.push({
      date,
      defect: defect || '未填写',
      product,
      qty: Number.isFinite(qty) && qty > 0 ? qty : 1,
      workOrder: mapping.workOrder ? cellText(row[mapping.workOrder.index]) : '',
      line: mapping.line ? cellText(row[mapping.line.index]) : '',
    });
  }

  if (!records.length) throw new Error('表头认出来了，但没解出有效数据行');

  const byDateMap = new Map();
  const byDefectMap = new Map();
  const byProductMap = new Map();
  let qtyTotal = 0;
  let datedCount = 0;
  let minDate = '';
  let maxDate = '';

  for (const rec of records) {
    qtyTotal += rec.qty;

    const dKey = rec.date || '未标注日期';
    const d = byDateMap.get(dKey) || { count: 0, qty: 0 };
    d.count += 1;
    d.qty += rec.qty;
    byDateMap.set(dKey, d);

    const f = byDefectMap.get(rec.defect) || { count: 0, qty: 0 };
    f.count += 1;
    f.qty += rec.qty;
    byDefectMap.set(rec.defect, f);

    const p = byProductMap.get(rec.product) || { count: 0, qty: 0 };
    p.count += 1;
    p.qty += rec.qty;
    byProductMap.set(rec.product, p);

    if (rec.date) {
      datedCount += 1;
      if (!minDate || rec.date < minDate) minDate = rec.date;
      if (!maxDate || rec.date > maxDate) maxDate = rec.date;
    }
  }

  const byDate = Array.from(byDateMap.entries())
    .map(([date, item]) => ({ date, count: item.count, qty: item.qty }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));

  const result = {
    ok: true,
    file: {
      name: path.basename(filePath),
      path: filePath,
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      sheet: sheetName,
      dataRows: records.length,
    },
    columns: {
      headers: headers.filter((h) => h !== ''),
      mapping: Object.fromEntries(
        Object.entries(mapping).map(([key, value]) => [key, value.name])
      ),
      headerRow: headerIndex + 1,
    },
    stats: {
      total: records.length,
      qtyTotal,
      datedCount,
      undatedCount: records.length - datedCount,
      range: minDate ? { from: minDate, to: maxDate } : null,
      dayCount: byDate.filter((d) => d.date !== '未标注日期').length,
      defectKinds: byDefectMap.size,
      productCount: byProductMap.size,
      byDate,
      byDefect: topN(byDefectMap, 12),
      byProduct: topN(byProductMap, 8),
    },
    sample: records.slice(0, 200),
    importedAt: new Date().toISOString(),
  };

  if (opts.cacheFile) writeJson(opts.cacheFile, result);
  return result;
}

/* ============================================================
 * 2. 项目自检
 * ============================================================ */

/** .workbuddy 不跳过：里面的 memory 笔记也要能被知识库搜到 */
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '_tmp', 'out']);
const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.html', '.css', '.json', '.md']);

function walk(dir, onFile, depth = 0) {
  if (depth > 6) return;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.workbuddy') continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, onFile, depth + 1);
    } else if (entry.isFile()) {
      onFile(full, entry.name);
    }
  }
}

/**
 * 项目体检：版本、规模、最近改动、模块分布。
 * @param {{projectRoot:string, appVersion:string, electronVersion:string}} ctx
 */
function inspectProject(ctx) {
  const root = ctx.projectRoot;
  let pkg = {};
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  } catch (_) {
    pkg = {};
  }

  const files = [];
  walk(path.join(root, 'src'), (full, name) => {
    const ext = path.extname(name).toLowerCase();
    if (!CODE_EXT.has(ext)) return;
    let size = 0;
    let mtime = 0;
    let lines = 0;
    try {
      const st = fs.statSync(full);
      size = st.size;
      mtime = st.mtimeMs;
      if (ext !== '.json' && size < 1024 * 1024) {
        const text = fs.readFileSync(full, 'utf8');
        lines = text.split(/\r?\n/).length;
      }
    } catch (_) {
      return;
    }
    files.push({
      path: path.relative(root, full).replace(/\\/g, '/'),
      name,
      ext,
      size,
      lines,
      mtime,
    });
  });

  const byExt = files.reduce((acc, file) => {
    acc[file.ext] = (acc[file.ext] || 0) + 1;
    return acc;
  }, {});

  const recent = [...files].sort((a, b) => b.mtime - a.mtime).slice(0, 8).map((file) => ({
    path: file.path,
    lines: file.lines,
    ago: timeAgo(file.mtime),
  }));

  const byModule = ['main', 'preload', 'renderer'].map((name) => {
    const subset = files.filter((file) => file.path.startsWith(`src/${name}/`));
    return {
      name,
      files: subset.length,
      lines: subset.reduce((sum, file) => sum + file.lines, 0),
    };
  });

  return {
    ok: true,
    app: {
      name: pkg.name || 'unknown',
      productName: (pkg.build && pkg.build.productName) || pkg.name || 'unknown',
      version: pkg.version || '0.0.0',
      electron: ctx.electronVersion || '',
      node: process.versions.node,
      chrome: process.versions.chrome,
      platform: `${process.platform} ${process.arch}`,
      packaged: Boolean(ctx.packaged),
    },
    root,
    code: {
      files: files.length,
      lines: files.reduce((sum, file) => sum + file.lines, 0),
      byExt,
      byModule,
      recent,
    },
    changelog: readChangelog(root),
    scripts: Object.keys(pkg.scripts || {}),
  };
}

function timeAgo(ms) {
  const diff = Date.now() - ms;
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day} 天前`;
  return `${Math.floor(day / 30)} 个月前`;
}

const CHANGELOG_FILE = 'CHANGELOG.workbench.json';

function readChangelog(root) {
  const file = path.join(root, CHANGELOG_FILE);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed)) return parsed.slice(0, 20);
    if (Array.isArray(parsed.entries)) return parsed.entries.slice(0, 20);
    return [];
  } catch (_) {
    return [];
  }
}

/** 只允许跑白名单里的脚本，别让渲染层随便传命令 */
const ALLOWED_SCRIPTS = new Set(['test', 'build:win', 'selftest']);

function runScript(root, name, options) {
  if (!ALLOWED_SCRIPTS.has(name)) {
    return Promise.resolve({ ok: false, error: `不允许执行脚本：${name}` });
  }
  const opts = options || {};
  const timeout = Math.min(opts.timeout || 300000, 600000);

  return new Promise((resolve) => {
    const started = Date.now();
    execFile(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['run', name],
      {
        cwd: root,
        timeout,
        maxBuffer: 6 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, CODEBUDDY_SAFE_DELETE_ENABLED: '0', CI: '1', FORCE_COLOR: '0' },
        shell: process.platform === 'win32',
      },
      (error, stdout, stderr) => {
        const raw = `${stdout || ''}\n${stderr || ''}`.trim();
        const output = raw.length > 12000 ? `${raw.slice(0, 12000)}\n…（已截断）` : raw;
        const code = error && typeof error.code === 'number' ? error.code : error ? 1 : 0;
        resolve({
          ok: !error,
          code,
          script: name,
          ms: Date.now() - started,
          output,
          timedOut: Boolean(error && error.killed),
        });
      }
    );
  });
}

/* ============================================================
 * 3. 本地知识库
 * ============================================================ */

const KB_EXT = new Set(['.md', '.markdown', '.txt']);
const KB_MAX_FILES = 400;
const KB_MAX_BYTES = 300 * 1024;
const kbCache = new Map();

async function walkAsync(dir, onFile, depth = 0) {
  if (depth > 6) return;
  let entries = [];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (_) {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.workbuddy') continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkAsync(full, onFile, depth + 1);
    } else if (entry.isFile()) {
      if (onFile(full, entry.name) === false) return;
    }
  }
}

async function collectDocFiles(root) {
  const out = [];
  await walkAsync(
    root,
    (full, name) => {
      if (out.length >= KB_MAX_FILES) return false;
      const ext = path.extname(name).toLowerCase();
      if (!KB_EXT.has(ext)) return true;
      out.push(full);
      return out.length < KB_MAX_FILES;
    },
    0
  );
  return out;
}

function docTitle(text, fallback) {
  const clean = (value) => value.trim().replace(/\*\*|__|`/g, '').slice(0, 80);
  const m = text.match(/^\s*#\s+(.+)$/m);
  if (m) return clean(m[1]);
  const firstLine = text.split(/\r?\n/).find((line) => line.trim());
  if (firstLine) return clean(firstLine.replace(/^#+\s*/, ''));
  return fallback;
}

function stripMd(text) {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2')
    .replace(/~~([^~\n]+)~~/g, '$1')
    // 表格行去掉竖线，保留单元格文字
    .replace(/^\s*\|(.+)\|\s*$/gm, (_all, inner) => `${inner.replace(/\|/g, ' ')} `)
    .replace(/^\s*[-:]{3,}\s*$/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 异步扫描目录下的 Markdown/TXT，并按 mtime/size 缓存解析结果，避免每次检索阻塞主进程。
 * @param {string} root
 */
async function indexDocs(root) {
  const files = await collectDocFiles(root);
  const docs = [];
  const seen = new Set(files);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;

  for (const key of kbCache.keys()) {
    if ((key === root || key.startsWith(prefix)) && !seen.has(key)) {
      kbCache.delete(key);
    }
  }

  for (const full of files) {
    let stat = null;
    try {
      stat = await fs.promises.stat(full);
    } catch (_) {
      continue;
    }
    if (!stat.isFile() || stat.size > KB_MAX_BYTES * 4) continue;

    const cached = kbCache.get(full);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      docs.push(cached.doc);
      continue;
    }

    let text = '';
    try {
      text = await fs.promises.readFile(full, 'utf8');
    } catch (_) {
      continue;
    }
    if (!text.trim()) continue;

    const flat = stripMd(text);
    const doc = {
      path: path.relative(root, full).replace(/\\/g, '/'),
      title: docTitle(text, path.basename(full)),
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      preview: flat.slice(0, 160),
      _lower: `${docTitle(text, '')} ${flat}`.toLowerCase(),
      _flat: flat,
    };
    kbCache.set(full, { mtimeMs: stat.mtimeMs, size: stat.size, doc });
    docs.push(doc);
  }

  return docs;
}

/**
 * 英文缩写按整词匹配：搜 MES 不该命中 Message。
 * 中文照旧走 includes —— \b 对中文没有意义。
 */
function buildNeedles(query) {
  return String(query)
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const ascii = /^[a-z0-9_-]+$/i.test(word);
      return {
        lower: word.toLowerCase(),
        re: ascii ? new RegExp(`\\b${escaped}\\b`, 'i') : null,
      };
    });
}

function matchNeedle(text, needle) {
  if (needle.re) return needle.re.test(text);
  return String(text).toLowerCase().includes(needle.lower);
}

async function searchDocs(root, query, limit) {
  const q = String(query || '').trim();
  const max = Math.min(limit || 20, 50);
  const docs = await indexDocs(root);

  if (!q) {
    return {
      ok: true,
      total: docs.length,
      results: docs
        .sort((a, b) => (a.mtime < b.mtime ? 1 : -1))
        .slice(0, max)
        .map(({ _lower, _flat, ...rest }) => rest),
    };
  }

  const needles = buildNeedles(q);

  const scored = [];
  for (const doc of docs) {
    let score = 0;
    let hit = '';
    for (const needle of needles) {
      const inTitle = matchNeedle(doc.title, needle);
      const inBody = matchNeedle(doc._lower, needle);
      if (!inTitle && !inBody) {
        score = -1;
        break;
      }
      score += inTitle ? 8 : 1;
      if (!hit) {
        const idx = doc._flat.toLowerCase().indexOf(needle.lower);
        if (idx >= 0) {
          const from = Math.max(0, idx - 50);
          hit = doc._flat.slice(from, idx + needle.lower.length + 70).trim();
        }
      }
    }
    if (score < 0) continue;
    scored.push({
      path: doc.path,
      title: doc.title,
      size: doc.size,
      mtime: doc.mtime,
      preview: doc.preview,
      snippet: hit || doc.preview,
      score,
    });
  }

  scored.sort((a, b) => b.score - a.score || (a.mtime < b.mtime ? 1 : -1));
  return { ok: true, total: scored.length, scanned: docs.length, results: scored.slice(0, max) };
}

/* ============================================================
 * 缓存读写
 * ============================================================ */

function writeJson(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (_) {
    return false;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

module.exports = {
  importMesFile,
  inspectProject,
  runScript,
  searchDocs,
  readJson,
  writeJson,
  parseDate,
  findHeaderRow,
  mapColumns,
  ALLOWED_SCRIPTS,
  CHANGELOG_FILE,
};
