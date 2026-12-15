'use strict';

const api = window.stealthStock || null;

const el = {
  cheatPill: document.getElementById('cheat-pill'),
  btnShrink: document.getElementById('btn-shrink'),
  btnRefresh: document.getElementById('btn-refresh'),
  btnSettings: document.getElementById('btn-settings'),
  btnHide: document.getElementById('btn-hide'),
  settingsBox: document.getElementById('settings-box'),
  inputCheat: document.getElementById('input-cheat'),
  btnSaveCheat: document.getElementById('btn-save-cheat'),
  chkProtect: document.getElementById('chk-protect'),
  chkTransparent: document.getElementById('chk-transparent'),
  searchInput: document.getElementById('search-input'),
  searchDrop: document.getElementById('search-drop'),
  watchlist: document.getElementById('watchlist'),
  footStatus: document.getElementById('foot-status'),
  footTime: document.getElementById('foot-time'),
};

let currentState = null;
let searchTimer = null;

function esc(text) {
  return String(text === null || text === undefined ? '' : text).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c]);
}

function formatPrice(val) {
  if (!Number.isFinite(val)) return '--';
  if (val >= 1000) return val.toFixed(2);
  if (val >= 100) return val.toFixed(2);
  return val.toFixed(2);
}

function formatPct(pct, trend) {
  if (!Number.isFinite(pct)) return '--';
  const sign = trend === 'up' && pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(2)}%`;
}

function formatClock(ms) {
  if (!ms) return '--:--:--';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function renderState(state) {
  if (!state) return;
  currentState = state;

  el.cheatPill.textContent = state.cheatCode || 'gupiao';
  if (document.activeElement !== el.inputCheat) {
    el.inputCheat.value = state.cheatCode || 'gupiao';
  }
  el.chkProtect.checked = state.contentProtection !== false;
  el.chkTransparent.checked = Boolean(state.transparentPill);

  el.footTime.textContent = formatClock(state.lastUpdatedAt);
  el.footStatus.textContent = state.lastError
    ? `提示：${state.lastError}`
    : '点击股票设为迷你球显示，双击迷你球展开';

  const list = Array.isArray(state.watchlist) ? state.watchlist : [];
  if (!list.length) {
    el.watchlist.innerHTML = '<div class="empty">还没有自选股票，在上方输入代码或拼音添加</div>';
    return;
  }

  const quotes = state.quotes || {};
  el.watchlist.innerHTML = list
    .map((item) => {
      const q = quotes[item.symbol] || null;
      const trend = (q && q.trend) || 'flat';
      const priceText = q ? formatPrice(q.price) : '--';
      const pctText = q ? formatPct(q.changePct, trend) : '--';
      const isActive = item.symbol === state.activeSymbol;
      return `<div class="stock-row ${isActive ? 'is-active' : ''}" data-symbol="${esc(item.symbol)}">
        <div class="stock-left">
          <div class="stock-name-line">
            <span class="stock-name">${esc((q && q.name) || item.name)}</span>
            ${isActive ? '<span class="pin-tag">悬浮中</span>' : ''}
          </div>
          <span class="stock-sym">${esc(item.symbol.toUpperCase())}</span>
        </div>
        <div class="stock-right">
          <div class="quote-col trend-${trend}">
            <span class="quote-price">${priceText}</span>
            <span class="quote-pct">${pctText}</span>
          </div>
          <button class="del-btn" data-del="${esc(item.symbol)}" title="移除">×</button>
        </div>
      </div>`;
    })
    .join('');
}

function renderSearchResults(results) {
  if (!results || !results.length) {
    el.searchDrop.innerHTML = '';
    el.searchDrop.hidden = true;
    return;
  }
  el.searchDrop.innerHTML = results
    .map(
      (r) => `<button class="drop-item" type="button" data-add-symbol="${esc(r.symbol)}" data-add-name="${esc(r.name)}">
        <span>${esc(r.name)}</span>
        <span class="drop-meta">${esc(r.symbol.toUpperCase())}</span>
      </button>`
    )
    .join('');
  el.searchDrop.hidden = false;
}

async function doSearch(q) {
  if (!api || !q) {
    renderSearchResults([]);
    return;
  }
  try {
    const res = await api.search(q);
    if (el.searchInput.value.trim() !== q) return;
    renderSearchResults((res && res.results) || []);
  } catch (_) {
    renderSearchResults([]);
  }
}

async function addStock(symbol, name) {
  if (!api) return;
  const res = await api.add({ symbol, name });
  if (res && res.ok && res.state) {
    renderState(res.state);
    el.searchInput.value = '';
    renderSearchResults([]);
  }
}

el.btnShrink.addEventListener('click', () => api && api.shrink());
el.btnHide.addEventListener('click', () => api && api.hide());
el.btnRefresh.addEventListener('click', async () => {
  if (!api) return;
  const res = await api.refresh();
  if (res && res.state) renderState(res.state);
});

el.btnSettings.addEventListener('click', () => {
  const next = el.settingsBox.hidden;
  el.settingsBox.hidden = !next;
  el.btnSettings.classList.toggle('is-on', next);
});

el.btnSaveCheat.addEventListener('click', async () => {
  if (!api) return;
  const res = await api.updateConfig({ cheatCode: el.inputCheat.value });
  if (res && res.state) renderState(res.state);
});

el.chkProtect.addEventListener('change', async () => {
  if (!api) return;
  const res = await api.updateConfig({ contentProtection: el.chkProtect.checked });
  if (res && res.state) renderState(res.state);
});

el.chkTransparent.addEventListener('change', async () => {
  if (!api) return;
  const res = await api.updateConfig({ transparentPill: el.chkTransparent.checked });
  if (res && res.state) renderState(res.state);
});

el.searchInput.addEventListener('input', () => {
  const q = el.searchInput.value.trim();
  if (searchTimer) clearTimeout(searchTimer);
  if (!q) {
    renderSearchResults([]);
    return;
  }
  searchTimer = setTimeout(() => doSearch(q), 260);
});

el.searchInput.addEventListener('keydown', async (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const first = el.searchDrop.querySelector('.drop-item');
    if (first) {
      await addStock(first.dataset.addSymbol, first.dataset.addName);
      return;
    }
    const q = el.searchInput.value.trim();
    if (q) await addStock(q, q.toUpperCase());
  } else if (e.key === 'Escape') {
    if (!el.searchDrop.hidden) {
      renderSearchResults([]);
      e.stopPropagation();
    }
  }
});

el.searchDrop.addEventListener('click', async (e) => {
  const btn = e.target.closest('.drop-item');
  if (!btn) return;
  await addStock(btn.dataset.addSymbol, btn.dataset.addName);
});

el.watchlist.addEventListener('click', async (e) => {
  const del = e.target.closest('[data-del]');
  if (del && api) {
    e.stopPropagation();
    const res = await api.remove(del.dataset.del);
    if (res && res.state) renderState(res.state);
    return;
  }
  const row = e.target.closest('.stock-row');
  if (row && api) {
    const res = await api.select(row.dataset.symbol);
    if (res && res.state) renderState(res.state);
  }
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.search-wrap')) renderSearchResults([]);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && api) api.hide();
});

if (api) {
  api.onState(renderState);
  api.getState().then(renderState).catch(() => {});
}
