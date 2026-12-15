'use strict';

/**
 * 实时行情与股票搜索（A股 / 港股 / 美股）
 *
 * 走 Electron 主进程 net.request：自动继承系统代理，不把网络特征暴露给页面渲染层。
 */

const { net } = require('electron');

function normalizeSymbol(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';

  if (/^(sh|sz|bj)\d{6}$/i.test(s)) {
    return s.slice(0, 2).toLowerCase() + s.slice(2);
  }
  if (/^hk\d{5}$/i.test(s)) {
    return 'hk' + s.slice(2);
  }
  if (/^us[a-z0-9.\-]+$/i.test(s)) {
    return 'us' + s.slice(2).toUpperCase().split('.')[0];
  }
  if (/^\d{6}$/.test(s)) {
    if (s[0] === '6' || s[0] === '5') return `sh${s}`;
    if (s[0] === '0' || s[0] === '3' || s[0] === '1' || s[0] === '2') return `sz${s}`;
    if (s[0] === '4' || s[0] === '8' || s[0] === '9') return `bj${s}`;
  }
  if (/^\d{5}$/.test(s)) {
    return `hk${s}`;
  }
  if (/^[a-zA-Z]{1,6}$/.test(s)) {
    return `us${s.toUpperCase()}`;
  }
  return '';
}

function httpGetBuffer(url, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req = null;
    const finish = (err, buf) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(buf);
    };

    const timer = setTimeout(() => {
      try {
        if (req) req.abort();
      } catch (_) {}
      finish(new Error('REQUEST_TIMEOUT'));
    }, timeoutMs);

    try {
      req = net.request({ method: 'GET', url });
    } catch (err) {
      finish(err);
      return;
    }

    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => finish(null, Buffer.concat(chunks)));
      res.on('error', (err) => finish(err));
    });
    req.on('error', (err) => finish(err));

    try {
      req.end();
    } catch (err) {
      finish(err);
    }
  });
}

function decodeGbk(buf) {
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch (_) {
    return buf.toString('utf8');
  }
}

function unescapeUnicode(text) {
  return String(text || '').replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) =>
    String.fromCharCode(parseInt(hex, 16))
  );
}

function parseQuoteLine(symbol, payload) {
  const parts = String(payload || '').split('~');
  if (parts.length < 5) return null;

  const name = String(parts[1] || '').trim();
  const code = String(parts[2] || '').trim();
  let price = parseFloat(parts[3]);
  const prevClose = parseFloat(parts[4]);

  if (!(price > 0) && prevClose > 0) price = prevClose;
  if (!Number.isFinite(price)) return null;

  const rawChange = parseFloat(parts[31]);
  const rawPct = parseFloat(parts[32]);
  const change = Number.isFinite(rawChange)
    ? rawChange
    : prevClose > 0
      ? price - prevClose
      : 0;
  const changePct = Number.isFinite(rawPct)
    ? rawPct
    : prevClose > 0
      ? ((price - prevClose) / prevClose) * 100
      : 0;

  const trend = change > 0.00001 ? 'up' : change < -0.00001 ? 'down' : 'flat';

  return {
    symbol,
    code: code || symbol.slice(2),
    name: name || symbol.toUpperCase(),
    price,
    prevClose: Number.isFinite(prevClose) ? prevClose : 0,
    change,
    changePct,
    trend,
    updatedAt: Date.now(),
  };
}

async function fetchQuotes(symbols) {
  const list = Array.from(
    new Set((Array.isArray(symbols) ? symbols : []).map(normalizeSymbol).filter(Boolean))
  );
  if (!list.length) return {};

  const url = `https://qt.gtimg.cn/q=${encodeURIComponent(list.join(',')).replace(/%2C/g, ',')}`;
  const buf = await httpGetBuffer(url, 6000);
  const text = decodeGbk(buf);

  const out = {};
  const re = /v_([a-zA-Z0-9_]+)="([^"]*)";/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const sym = normalizeSymbol(m[1]);
    if (!sym) continue;
    const item = parseQuoteLine(sym, m[2]);
    if (item) out[sym] = item;
  }
  return out;
}

async function searchStocks(query) {
  const q = String(query || '').trim();
  if (!q) return [];

  const results = [];
  const seen = new Set();

  try {
    const url = `https://smartbox.gtimg.cn/s3/?v=2&t=all&c=1&q=${encodeURIComponent(q)}`;
    const buf = await httpGetBuffer(url, 5000);
    const text = unescapeUnicode(buf.toString('utf8'));
    const match = text.match(/v_hint="([^"]*)";/);
    if (match && match[1]) {
      const rows = match[1].split('^');
      for (const row of rows) {
        if (results.length >= 10) break;
        const fields = row.split('~');
        if (fields.length < 3) continue;
        const market = String(fields[0] || '').toLowerCase();
        if (!['sh', 'sz', 'bj', 'hk', 'us'].includes(market)) continue;

        let code = String(fields[1] || '').trim();
        const name = String(fields[2] || '').trim();
        const pinyin = String(fields[3] || '').trim();
        if (!code || !name) continue;

        if (market === 'us') {
          code = code.split('.')[0].toUpperCase();
        }
        const symbol = normalizeSymbol(`${market}${code}`);
        if (!symbol || seen.has(symbol)) continue;
        seen.add(symbol);
        results.push({ symbol, code, name, market, pinyin });
      }
    }
  } catch (_) {
    /* 网络搜不到时回退下面的代码直连识别 */
  }

  if (!results.length) {
    const direct = normalizeSymbol(q);
    if (direct) {
      results.push({
        symbol: direct,
        code: direct.slice(2),
        name: direct.toUpperCase(),
        market: direct.slice(0, 2),
        pinyin: '',
      });
    }
  }

  return results;
}

module.exports = {
  normalizeSymbol,
  parseQuoteLine,
  fetchQuotes,
  searchStocks,
};
