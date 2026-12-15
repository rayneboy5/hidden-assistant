'use strict';

/**
 * 提醒模块（工作台「提醒」板块的数据层）
 *
 * 数据流：
 *   定时任务推送（本地 HTTP 或 收件箱文件）
 *        ↓  归一化（字段自适应，不需要你改推送格式）
 *   提醒库 reminders.json
 *        ↓  规则引擎（问题清单的「需要管理」判定）
 *   提醒列表 + 每日汇总 + 桌面通知
 *
 * 两条原则：
 *   1. 规则命中不落库 —— 每次实时算。否则同一件事会有两份记录，改一条另一条不动。
 *   2. 同一来源同一 id 重复推送只更新，不新增。定时任务重跑不会刷出一堆重复项。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const MAX_ITEMS = 800;
const MAX_BODY = 2 * 1024 * 1024;

/** 标题与编号的别名表：增量更新按编号找回原条目时也要用同一套 */
const TITLE_KEYS = ['title', 'name', 'subject', 'summary', '标题', '名称', '问题', '事项', 'task'];
const ID_KEYS = ['id', 'key', 'code', 'no', 'number', '编号', '单号', '问题编号'];
/** 收件箱轮询间隔：fs.watch 在网络盘和某些杀软下会丢事件，轮询更可靠 */
const INBOX_POLL_MS = 15000;

const DEFAULT_RULES = [
  {
    id: 'rule-overdue',
    name: '超期未关闭',
    type: 'overdue',
    days: 0,
    level: '',
    keyword: '',
    source: '',
    enabled: true,
    note: '过了截止日期还没关闭的问题',
  },
  {
    id: 'rule-high',
    name: '高优先级未处理',
    type: 'severity',
    days: 0,
    level: 'high',
    keyword: '',
    source: '',
    enabled: true,
    note: '标记为高/紧急的问题，只要没关闭就一直提醒',
  },
  {
    id: 'rule-stale',
    name: '挂起超过 7 天',
    type: 'stale',
    days: 7,
    level: '',
    keyword: '',
    source: '',
    enabled: true,
    note: '登记后一周还没关闭，容易被忘掉',
  },
];

/* ============================================================
 * 1. 归一化
 * ============================================================ */

function str(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

/** 从一堆可能的字段名里取第一个有值的 */
function pick(raw, keys) {
  for (const key of keys) {
    const v = raw[key];
    if (v !== undefined && v !== null && str(v) !== '') return v;
  }
  return '';
}

function parseDay(value) {
  if (!value) return '';
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  const text = str(value);
  if (!text) return '';
  // 2026-11-20 / 2026/11/20 / 2026年11月20日 / 2026-11-20T08:00:00
  const m = text.match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
  if (m) {
    const y = m[1];
    const mo = String(m[2]).padStart(2, '0');
    const d = String(m[3]).padStart(2, '0');
    return `${y}-${mo}-${d}`;
  }
  return '';
}

function dayDiff(fromDay, toDay) {
  const a = Date.parse(`${fromDay}T00:00:00`);
  const b = Date.parse(`${toDay}T00:00:00`);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / 86400000);
}

function todayStr(now) {
  const d = now ? new Date(now) : new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function normSeverity(value) {
  const s = str(value).toLowerCase();
  if (!s) return 'normal';
  if (/(high|高|严重|紧急|critical|urgent|p0|p1|blocker)/.test(s)) return 'high';
  if (/(low|低|minor|p3|p4)/.test(s)) return 'low';
  return 'normal';
}

function isClosed(value) {
  const s = str(value).toLowerCase();
  if (!s) return false;
  return /(closed|close|done|已完成|关闭|已关闭|结案|resolved|fixed|cancel)/.test(s);
}

function normKind(raw, item) {
  const s = str(pick(raw, ['kind', 'type', 'category', '类型', '类别'])).toLowerCase();
  if (s) {
    if (/(overdue|超期|逾期)/.test(s)) return 'overdue';
    if (/(task|任务|待办|todo|approval|审批)/.test(s)) return 'task';
    if (/(issue|问题|缺陷|defect|qrap|异常)/.test(s)) return 'issue';
    if (/(info|通知|公告|news)/.test(s)) return 'info';
  }
  if (item.due && dayDiff(item.due, todayStr()) > 0 && !item.closed) return 'overdue';
  if (item.createdAt || item.status) return 'issue';
  return 'task';
}

function shortHash(text) {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 10);
}

/**
 * 单条归一化。字段名兼容中英文与常见驼峰/下划线写法，
 * 定时任务那边不用为了迁就工作台改字段。
 */
function normalizeItem(raw, sourceDefault, now) {
  if (!raw || typeof raw !== 'object') return null;

  const title = str(
    pick(raw, ['title', 'name', 'subject', 'summary', '标题', '名称', '问题', '事项', 'task'])
  );
  if (!title) return null;

  const source = str(pick(raw, ['source', 'system', '来源', '系统'])) || sourceDefault || '系统';
  const detail = str(
    pick(raw, ['detail', 'desc', 'description', 'content', 'remark', '详情', '描述', '说明'])
  );
  const owner = str(pick(raw, ['owner', 'assignee', 'user', '责任人', '处理人', '负责人']));
  const due = parseDay(pick(raw, ['due', 'dueDate', 'deadline', 'expectDate', '截止日期', '要求完成日期', '到期日']));
  const createdAt = parseDay(
    pick(raw, ['createdAt', 'created', 'foundDate', 'startDate', 'date', '创建日期', '发生日期', '登记日期'])
  );
  const statusRaw = str(pick(raw, ['status', 'state', '状态']));
  // 没带状态 ≠ 已打开：null 表示「这次推送没说」，合并时保留旧值
  const closed = statusRaw ? isClosed(statusRaw) : null;
  const url = str(pick(raw, ['url', 'link', 'href', '地址', '链接']));
  const externalId = str(pick(raw, ['id', 'key', 'code', 'no', 'number', '编号', '单号', '问题编号']));

  const item = {
    source,
    title: title.slice(0, 160),
    detail: detail.slice(0, 600),
    owner,
    due,
    createdAt,
    status: statusRaw,
    closed,
    url: /^https?:\/\//i.test(url) ? url : '',
  };

  // kind / severity 同样：归一化后有默认值，但「没提供」不能当成「提供成了默认值」，
  // 否则一次只带 title 的增量推送就会把原来的高优先级冲成普通。
  const kindRaw = str(pick(raw, ['kind', 'type', 'category', '类型', '类别']));
  const sevRaw = str(pick(raw, ['severity', 'level', 'priority', 'priorityLevel', '严重度', '优先级']));
  item.kind = kindRaw ? normKind(raw, item) : '';
  item.severity = sevRaw ? normSeverity(sevRaw) : '';
  item.id = externalId ? `${source}::${externalId}` : `${source}::${shortHash(title + due)}`;
  item.firstSeenAt = now;
  item.lastSeenAt = now;
  item.pushedAt = now;
  return item;
}

/** 推送体可能是数组、单对象、或 {items|list|records|rows|data} 包一层 */
/**
 * 只带编号、不带标题的条目：这类是「状态回传」，不能新建，只能合并到已有条目。
 * 定时任务常见的第二段推送就长这样（{"id":"Q-1001","status":"已关闭"}）。
 */
function pickPartialItems(payload) {
  const list = [];
  const pushAll = (arr) => {
    if (Array.isArray(arr)) list.push(...arr);
  };
  if (Array.isArray(payload)) pushAll(payload);
  else if (payload && typeof payload === 'object') {
    for (const key of ['items', 'list', 'records', 'rows']) pushAll(payload[key]);
    pushAll(payload.data);
    if (payload.data && typeof payload.data === 'object') {
      for (const key of ['items', 'list', 'records', 'rows']) pushAll(payload.data[key]);
    }
  }
  return list.filter(
    (raw) =>
      raw &&
      typeof raw === 'object' &&
      !str(pick(raw, TITLE_KEYS)) &&
      str(pick(raw, ID_KEYS))
  );
}

function normalizePayload(payload, opts, now) {
  const at = now || new Date().toISOString();
  const options = opts || {};
  let source = options.source || '';
  let list = [];

  if (Array.isArray(payload)) {
    list = payload;
  } else if (payload && typeof payload === 'object') {
    source = source || str(pick(payload, ['source', 'system', '来源']));
    const bucket = payload.items || payload.list || payload.records || payload.rows || payload.data;
    if (Array.isArray(bucket)) list = bucket;
    else if (bucket && typeof bucket === 'object') {
      const inner = bucket.items || bucket.list || bucket.records || bucket.rows;
      if (Array.isArray(inner)) list = inner;
    }
    if (!list.length && (payload.title || payload.name || payload.subject)) list = [payload];
  }

  const items = list.map((raw) => normalizeItem(raw, source, at)).filter(Boolean);
  return { source: source || (items[0] && items[0].source) || '系统', items, pushedAt: at };
}

/* ============================================================
 * 2. 存储
 * ============================================================ */

function readJsonSafe(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch (_) {
    return fallback;
  }
}

function writeJsonSafe(file, data) {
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

function createStore(options) {
  const opts = options || {};
  const userDataDir = opts.userDataDir || process.cwd();
  const onNotify = opts.onNotify || (() => {});
  let onOpen = opts.onOpen || (() => {});

  const files = {
    items: path.join(userDataDir, 'reminders.json'),
    rules: path.join(userDataDir, 'reminder-rules.json'),
    state: path.join(userDataDir, 'reminder-state.json'),
  };
  const inboxDir = path.join(userDataDir, 'reminder-inbox');
  const archiveDir = path.join(inboxDir, '已接收');

  let items = [];
  let rules = [];
  let state = {};
  let receiver = null;
  let inboxTimer = null;
  let digestTimer = null;
  let listener = () => {};
  let listenPort = 0;
  /** 端口没起来的原因。界面上要如实显示，而不是假装接收端在跑 */
  let receiverError = '';

  /* ---------- 读写 ---------- */

  function load() {
    const store = readJsonSafe(files.items, { items: [] });
    items = Array.isArray(store.items) ? store.items : [];
    const ruleStore = readJsonSafe(files.rules, { rules: [] });
    rules = Array.isArray(ruleStore.rules) && ruleStore.rules.length
      ? ruleStore.rules
      : DEFAULT_RULES.map((r) => ({ ...r }));
    state = readJsonSafe(files.state, {}) || {};
    if (!state.read) state.read = {};
    if (!state.sources) state.sources = {};
  }

  function persistItems() {
    // 只留最新的 MAX_ITEMS 条，防止定时任务长期推送把文件撑大
    if (items.length > MAX_ITEMS) {
      items.sort((a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)));
      items = items.slice(0, MAX_ITEMS);
      const alive = new Set(items.map((it) => it.id));
      let pruned = false;
      for (const id of Object.keys(state.read || {})) {
        if (!alive.has(id)) {
          delete state.read[id];
          pruned = true;
        }
      }
      if (pruned) persistState();
    }
    writeJsonSafe(files.items, { items, updatedAt: new Date().toISOString() });
  }

  function persistRules() {
    writeJsonSafe(files.rules, { rules });
  }

  function persistState() {
    writeJsonSafe(files.state, state);
  }

  function emit() {
    try {
      listener(snapshot());
    } catch (_) {
      /* 渲染层崩了不该影响主进程 */
    }
  }

  /* ---------- 摄入 ---------- */

  function ingest(payload, meta) {
    const info = meta || {};
    const now = new Date().toISOString();
    const result = normalizePayload(payload, { source: info.source }, now);

    let added = 0;
    let updated = 0;
    let touchedSource = result.source || '';

    /**
     * 先处理「只报变化」的增量：按编号找回原条目，把非空字段合进去。
     * 这类没标题建不了新条，但能更新；整包都这样时 normalizePayload 会返回空，
     * 只靠下面那段会直接报「没有可识别的提醒项」。
     */
    const explicitSource = Boolean(
      info.source ||
      (payload && typeof payload === 'object' && !Array.isArray(payload) && str(pick(payload, ['source', 'system', '来源'])))
    );

    for (const raw of pickPartialItems(payload)) {
      const externalId = str(pick(raw, ID_KEYS));
      let old = items.find((it) => it.id === `${result.source}::${externalId}`);
      if (!old && !explicitSource) {
        const matches = items.filter((it) => it.id.endsWith(`::${externalId}`));
        if (matches.length === 1) old = matches[0];
      }
      if (!old) continue;

      const norm = normalizeItem({ ...raw, title: old.title, source: old.source }, old.source, now);
      if (!norm) continue;

      const merged = { ...old };
      for (const [key, value] of Object.entries(norm)) {
        if (value === '' || value === null || value === undefined) continue;
        merged[key] = value;
      }
      merged.id = old.id;
      merged.firstSeenAt = old.firstSeenAt || now;
      merged.doneAt = old.doneAt || '';
      merged.lastSeenAt = now;
      merged.pushedAt = now;
      items[items.indexOf(old)] = merged;
      touchedSource = touchedSource || old.source;
      updated += 1;
    }

    if (!result.items.length && updated === 0) {
      return { ok: false, error: '没有可识别的提醒项（至少要有一个 title/name/subject 字段）' };
    }

    for (const incoming of result.items) {
      const idx = items.findIndex((it) => it.id === incoming.id);
      if (idx >= 0) {
        const old = items[idx];
        /**
         * 增量合并：定时任务常常只推「变化的字段」（比如只更新状态）。
         * 空值一律跳过，否则一次只带 title 的推送会把 due、责任人、详情全冲掉 ——
         * 这条踩过：超期规则因此不再命中。
         */
        const merged = { ...old };
        for (const [key, value] of Object.entries(incoming)) {
          if (value === '' || value === null || value === undefined) continue;
          merged[key] = value;
        }
        merged.firstSeenAt = old.firstSeenAt || incoming.firstSeenAt;
        // 用户手动标记的完成状态不能被一次重推冲掉
        merged.doneAt = old.doneAt || '';
        items[idx] = merged;
        updated += 1;
      } else {
        items.unshift(incoming);
        added += 1;
      }
    }

    state.lastPushAt = now;
    state.sources = state.sources || {};
    const sourceName = result.source || touchedSource || '系统';
    state.sources[sourceName] = { at: now, count: result.items.length || updated };

    persistItems();
    persistState();
    emit();

    // 有新增才弹通知，重复推送不打扰
    if (added > 0 && info.notify !== false) {
      const high = result.items.filter((it) => it.severity === 'high').length;
      onNotify({
        title: `收到 ${added} 条新提醒`,
        body: `${result.source}${high ? ` · 其中 ${high} 条高优先级` : ''}`,
        kind: 'push',
      });
    }

    return { ok: true, source: result.source || touchedSource || '系统', added, updated, total: items.length };
  }

  /* ---------- 规则 ---------- */

  function evaluate(item, nowDay) {
    if (item.closed) return [];
    const hits = [];
    for (const rule of rules) {
      if (!rule.enabled) continue;
      if (rule.source && rule.source !== item.source) continue;

      if (rule.type === 'overdue') {
        if (!item.due) continue;
        const diff = dayDiff(item.due, nowDay);
        if (diff !== null && diff >= (Number(rule.days) || 0)) hits.push(rule.name);
      } else if (rule.type === 'stale') {
        if (!item.createdAt) continue;
        const diff = dayDiff(item.createdAt, nowDay);
        if (diff !== null && diff >= (Number(rule.days) || 7)) hits.push(rule.name);
      } else if (rule.type === 'severity') {
        if (item.severity === (rule.level || 'high')) hits.push(rule.name);
      } else if (rule.type === 'keyword') {
        const needle = str(rule.keyword).toLowerCase();
        if (!needle) continue;
        if (`${item.title} ${item.detail}`.toLowerCase().includes(needle)) hits.push(rule.name);
      }
    }
    return hits;
  }

  /* ---------- 对外快照 ---------- */

  function decorate(nowDay) {
    return items.map((item) => {
      const hits = evaluate(item, nowDay);
      // 推送里没写的字段在这里补默认值，库里保持「未提供」的原始状态
      const severity = item.severity || 'normal';
      const kind =
        item.kind ||
        (item.due && dayDiff(item.due, nowDay) > 0 && !item.closed
          ? 'overdue'
          : item.createdAt || item.status
            ? 'issue'
            : 'task');
      return {
        ...item,
        kind,
        severity,
        closed: item.closed === true,
        hits,
        needManage: hits.length > 0,
        done: Boolean(item.doneAt),
        read: Boolean(state.read[item.id]),
      };
    });
  }

  function snapshot() {
    const nowDay = todayStr();
    const all = decorate(nowDay).sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      if (a.needManage !== b.needManage) return a.needManage ? -1 : 1;
      if (a.severity !== b.severity) {
        const rank = { high: 0, normal: 1, low: 2 };
        return rank[a.severity] - rank[b.severity];
      }
      if (a.due && b.due && a.due !== b.due) return a.due.localeCompare(b.due);
      return String(b.lastSeenAt).localeCompare(String(a.lastSeenAt));
    });

    const base = all.filter((it) => !it.done);
    const counts = {
      open: base.length,
      high: base.filter((it) => it.severity === 'high').length,
      manage: base.filter((it) => it.needManage).length,
      unread: base.filter((it) => !it.read).length,
      today: base.filter((it) => String(it.lastSeenAt || '').slice(0, 10) === nowDay || String(it.firstSeenAt || '').slice(0, 10) === nowDay).length,
      done: all.filter((it) => it.done).length,
      bySource: {},
    };
    for (const it of base) {
      counts.bySource[it.source] = (counts.bySource[it.source] || 0) + 1;
    }

    const sources = Object.entries(state.sources || {}).map(([name, info]) => ({
      name,
      at: info.at,
      count: info.count,
      open: counts.bySource[name] || 0,
    }));

    return {
      ok: true,
      items: all,
      counts,
      sources,
      rules: rules.map((r) => ({ ...r })),
      status: {
        port: listenPort,
        portError: receiverError,
        inbox: inboxDir,
        lastPushAt: state.lastPushAt || '',
        lastDigestDate: state.lastDigestDate || '',
      },
    };
  }

  function list(options) {
    const opt = options || {};
    const snap = snapshot();
    let list = snap.items;
    if (opt.view === 'all') list = snap.items;
    else if (opt.view === 'manage') list = list.filter((it) => it.needManage && !it.done);
    else if (opt.view === 'done') list = list.filter((it) => it.done);
    else if (opt.view === 'unread') list = list.filter((it) => !it.done && !it.read);
    else list = list.filter((it) => !it.done);

    if (opt.source) list = list.filter((it) => it.source === opt.source);
    if (opt.query) {
      const q = String(opt.query).toLowerCase();
      list = list.filter((it) => `${it.title} ${it.detail} ${it.owner}`.toLowerCase().includes(q));
    }
    return { ...snap, items: list };
  }

  function markDone(id, done) {
    const target = items.find((it) => it.id === id);
    if (!target) return { ok: false, error: '找不到这条提醒' };
    target.doneAt = done === false ? '' : new Date().toISOString();
    persistItems();
    emit();
    return { ok: true };
  }

  function markAllRead() {
    const nowDay = todayStr();
    for (const item of decorate(nowDay)) {
      if (!item.done) state.read[item.id] = new Date().toISOString();
    }
    persistState();
    emit();
    return { ok: true };
  }

  function saveRules(next) {
    if (!Array.isArray(next)) return { ok: false, error: '规则格式不对' };
    rules = next
      .filter((r) => r && typeof r === 'object')
      .map((r, i) => ({
        id: str(r.id) || `rule-${Date.now().toString(36)}-${i}`,
        name: str(r.name) || '未命名规则',
        type: ['overdue', 'stale', 'severity', 'keyword'].includes(r.type) ? r.type : 'overdue',
        days: Number(r.days) || 0,
        level: str(r.level) || 'high',
        keyword: str(r.keyword),
        source: str(r.source),
        enabled: r.enabled !== false,
        note: str(r.note),
      }))
      .slice(0, 30);
    persistRules();
    emit();
    return { ok: true, rules };
  }

  /* ---------- 每日汇总 ---------- */

  function digest() {
    const nowDay = todayStr();
    const snap = snapshot();
    const pending = snap.items.filter((it) => !it.done);
    return {
      date: nowDay,
      total: pending.length,
      high: pending.filter((it) => it.severity === 'high').length,
      manage: pending.filter((it) => it.needManage).length,
      items: pending.slice(0, 5).map((it) => ({ title: it.title, source: it.source, severity: it.severity })),
    };
  }

  /** 到点（默认 08:30）每天只推一次；工作台没开也会推，因为跑在主进程 */
  function maybeDailyNotify(now) {
    const d = now ? new Date(now) : new Date();
    const day = todayStr(d);
    if (state.lastDigestDate === day) return null;
    const hhmm = Number(`${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`);
    const target = Number(opts.digestTime || 830);
    if (hhmm < target) return null;

    const info = digest();
    state.lastDigestDate = day;
    persistState();
    if (info.total > 0) {
      onNotify({
        title: `今日提醒 ${info.total} 条${info.high ? ` · ${info.high} 条高优先级` : ''}`,
        body: info.items.map((it) => `· ${it.title}`).join('\n').slice(0, 220),
        kind: 'digest',
        clickToOpen: true,
      });
    }
    emit();
    return info;
  }

  /* ---------- 收件箱（文件投递） ---------- */

  function scanInbox() {
    let names = [];
    try {
      fs.mkdirSync(inboxDir, { recursive: true });
      names = fs.readdirSync(inboxDir).filter((n) => /\.json$/i.test(n));
    } catch (_) {
      return;
    }

    for (const name of names) {
      const file = path.join(inboxDir, name);
      try {
        const raw = fs.readFileSync(file, 'utf8');
        const payload = JSON.parse(raw);
        ingest(payload, { via: 'inbox' });
        try {
          fs.mkdirSync(archiveDir, { recursive: true });
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          fs.renameSync(file, path.join(archiveDir, `${stamp}-${name}`));
        } catch (_) {
          fs.unlinkSync(file);
        }
      } catch (err) {
        // 坏文件别反复重试：改名成 .bad，留给人看
        try {
          fs.renameSync(file, `${file}.bad`);
        } catch (_) {}
      }
    }
  }

  function startInboxWatch() {
    scanInbox();
    if (inboxTimer) return;
    inboxTimer = setInterval(scanInbox, INBOX_POLL_MS);
    if (inboxTimer.unref) inboxTimer.unref();
  }

  function stopInboxWatch() {
    if (inboxTimer) clearInterval(inboxTimer);
    inboxTimer = null;
  }

  /* ---------- 本地 HTTP 接收端 ---------- */

  function expectedToken() {
    try {
      const tokenFile = path.join(userDataDir, 'reminder-token.txt');
      if (!fs.existsSync(tokenFile)) return '';
      return fs.readFileSync(tokenFile, 'utf8').trim();
    } catch (_) {
      return '';
    }
  }

  function startReceiver(port) {
    if (receiver) return { ok: true, port: listenPort, already: true };

    const desired = Number(port) || Number(opts.port) || 17321;

    const server = http.createServer((req, res) => {
      const send = (code, body) => {
        res.writeHead(code, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(body));
      };

      // 拒绝任何浏览器跨域请求（不放行 Origin，避免网页静默向本机推假提醒）
      if (req.headers && req.headers.origin) {
        return send(403, { ok: false, error: '拒绝浏览器跨域请求' });
      }

      if (req.method === 'OPTIONS') return send(403, { ok: false, error: '不支持跨域预检' });

      if (req.method === 'GET') {
        return send(200, {
          ok: true,
          app: 'saint-workbench',
          endpoint: '/reminder',
          lastPushAt: state.lastPushAt || '',
        });
      }

      if (req.method !== 'POST') return send(405, { ok: false, error: '只接受 POST' });

      const token = expectedToken();
      if (token && req.headers['x-workbench-token'] !== token) {
        return send(401, { ok: false, error: '缺少或无效的提醒令牌' });
      }

      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.includes('application/json')) {
        return send(415, { ok: false, error: 'Content-Type 必须为 application/json' });
      }

      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY) {
          send(413, { ok: false, error: '内容太大（上限 2MB）' });
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (size > MAX_BODY) return;
        let payload = null;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch (_) {
          return send(400, { ok: false, error: '不是合法 JSON' });
        }
        try {
          const result = ingest(payload, { via: 'http' });
          send(result.ok ? 200 : 400, result);
        } catch (err) {
          send(500, { ok: false, error: (err && err.message) || '写入失败' });
        }
      });
    });

    server.on('error', (err) => {
      // 端口被占：只影响「自动接收」，收件箱文件与手工录入照常工作。
      // 这里不弹通知 —— 每次开机弹一次「端口被占」会变成噪音，界面里说明即可。
      listenPort = 0;
      receiver = null;
      receiverError = `${err.code || 'ERROR'}${err.message ? ` · ${err.message}` : ''}`;
      emit();
    });

    server.listen(desired, '127.0.0.1', () => {
      listenPort = desired;
      receiverError = '';
      receiver = server;
      emit();
    });

    receiver = server;
    return { ok: true, port: desired };
  }

  function stopReceiver() {
    if (receiver) {
      try {
        receiver.close();
      } catch (_) {}
      receiver = null;
      listenPort = 0;
    }
  }

  /* ---------- 生命周期 ---------- */

  function start() {
    load();
    persistRules();
    startReceiver(opts.port);
    startInboxWatch();
    maybeDailyNotify();
    if (!digestTimer) {
      digestTimer = setInterval(() => {
        maybeDailyNotify();
        scanInbox();
      }, 10 * 60 * 1000);
      if (digestTimer.unref) digestTimer.unref();
    }
    emit();
    return snapshot();
  }

  function stop() {
    stopReceiver();
    stopInboxWatch();
    if (digestTimer) clearInterval(digestTimer);
    digestTimer = null;
  }

  function onChange(fn) {
    listener = typeof fn === 'function' ? fn : () => {};
  }

  function markOpenHandler(fn) {
    onOpen = typeof fn === 'function' ? fn : onOpen;
  }

  return {
    start,
    stop,
    onChange,
    setOpenHandler: markOpenHandler,
    snapshot,
    list,
    ingest,
    markDone,
    markAllRead,
    saveRules,
    digest,
    maybeDailyNotify,
    scanInbox,
    getStatus: () => ({ port: listenPort, portError: receiverError, inbox: inboxDir, lastPushAt: state.lastPushAt || '' }),
    getInboxDir: () => inboxDir,
  };
}

module.exports = {
  createStore,
  normalizePayload,
  normalizeItem,
  DEFAULT_RULES,
  todayStr,
  dayDiff,
};
