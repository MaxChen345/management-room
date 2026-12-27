// Management Room — 交易策略觀察與紀錄管理室 Frontend (Zero-dependency SPA)

const STORAGE_API_KEY = 'management_room_api_key';
const STORAGE_API_BASE = 'management_room_api_base';

const STATUS_OPTIONS = ['未確認', '採用', '諮詢', '保留', '跳過', '已反映'];
const NOTICE_TYPES = ['功能廢止', '價格變更', '故障', '安全', '調查失敗'];
const FOLLOWUP_STATUSES = ['待追蹤', '有效', '部分有效', '無效', '已撤回', '無法確認'];
const TARGET_LOCATIONS = ['引擎規則', '風控與口數', '進出場執行', '排程與串接'];

const CAP_LABELS = {
  cost_or_permission_ease_cap_5: '需新券商權限／額外費用：執行可行性上限 5 分',
  cost_or_permission_flagged: '需新券商權限／額外費用',
  no_concrete_steps_cap_59: '缺乏明確規則與回測步驟：總分上限 59 分',
  no_concrete_steps_flagged: '缺乏明確規則與步驟',
  spec_unknown_cap_69: '實盤成交／排隊相容性待驗證：總分上限 69 分',
  spec_unknown_flagged: '實盤相容性待驗證',
  manual_flag: '手動建卡 (manual)',
};

const appState = {
  activeTab: 'paper',
  paperViewMode: 'live', // 'live' | 'shadow_30d'
  paper: null,
  cardFilterStatus: '未確認',
  cardFilterTier: 'all',
  cardSearch: '',
  health: null,
  data: null,
  policyEditing: false,
  selectedDecisions: {},
};

// ---------------- Security & Formatting Helpers ----------------

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeExternalUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
  } catch {
    return '';
  }
  return '';
}

function formatDateTime(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return escapeHtml(iso);
    return d.toLocaleString('zh-TW', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return escapeHtml(iso);
  }
}

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function renderSafeMarkdown(mdText) {
  const lines = String(mdText || '').split(/\r?\n/);
  const out = [];
  let inList = false;

  const formatInline = (text) => {
    let s = escapeHtml(text);
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    return s;
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (/^---+$/.test(line.trim())) {
      if (inList) { out.push('</ul>'); inList = false; }
      out.push('<hr />');
      continue;
    }
    const hMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      if (inList) { out.push('</ul>'); inList = false; }
      const level = hMatch[1].length;
      out.push(`<h${level}>${formatInline(hMatch[2])}</h${level}>`);
      continue;
    }
    if (line.startsWith('> ')) {
      if (inList) { out.push('</ul>'); inList = false; }
      out.push(`<blockquote>${formatInline(line.slice(2))}</blockquote>`);
      continue;
    }
    const liMatch = line.match(/^[-*]\s+(.+)$/) || line.match(/^\d+\.\s+(.+)$/);
    if (liMatch) {
      if (!inList) { out.push('<ul>'); inList = true; }
      out.push(`<li>${formatInline(liMatch[1])}</li>`);
      continue;
    }
    if (line.trim() === '') {
      if (inList) { out.push('</ul>'); inList = false; }
      continue;
    }
    if (inList) { out.push('</ul>'); inList = false; }
    out.push(`<p>${formatInline(line)}</p>`);
  }
  if (inList) out.push('</ul>');
  return out.join('\n');
}

function showToast(message, type = 'default') {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

/**
 * Secondary confirmation dialog required before any write/add action on the site.
 * @returns {Promise<boolean>}
 */
function confirmAction({ title = '再次確認寫入', description = '請確認以下預計寫入網站的內容無誤：', rows = [], confirmLabel = '確認送出', danger = false }) {
  return new Promise((resolve) => {
    const root = document.getElementById('confirm-root');
    const titleEl = document.getElementById('confirm-title');
    const bodyEl = document.getElementById('confirm-body');
    const closeBtn = document.getElementById('confirm-close');

    titleEl.textContent = title;
    const rowsHtml = rows
      .filter(([, val]) => val !== undefined && val !== null && String(val).trim() !== '')
      .map(
        ([k, v]) =>
          `<div class="confirm-row"><span>${escapeHtml(k)}</span><span>${escapeHtml(String(v).slice(0, 140))}${String(v).length > 140 ? '…' : ''}</span></div>`
      )
      .join('');

    bodyEl.innerHTML = `
      <p class="panel-desc" style="margin-bottom:4px">${escapeHtml(description)}</p>
      <div class="confirm-summary">${rowsHtml || '<div class="confirm-row"><span>操作</span><span>確認執行此寫入動作</span></div>'}</div>
      <div class="confirm-actions">
        <button id="confirm-cancel-btn" class="btn btn-secondary" type="button">取消返回</button>
        <button id="confirm-ok-btn" class="btn ${danger ? 'btn-warn' : 'btn-primary'}" type="button">${escapeHtml(confirmLabel)}</button>
      </div>
    `;

    const cleanup = (result) => {
      root.classList.add('hidden');
      closeBtn.onclick = null;
      root.onclick = null;
      resolve(result);
    };

    closeBtn.onclick = () => cleanup(false);
    root.onclick = (e) => {
      if (e.target === root) cleanup(false);
    };
    document.getElementById('confirm-cancel-btn').onclick = () => cleanup(false);
    document.getElementById('confirm-ok-btn').onclick = () => cleanup(true);

    root.classList.remove('hidden');
  });
}

// ---------------- API Client ----------------

function getApiBase() {
  return (localStorage.getItem(STORAGE_API_BASE) || '').replace(/\/+$/, '');
}

function getApiKey() {
  return localStorage.getItem(STORAGE_API_KEY) || '';
}

async function apiFetch(path, { method = 'GET', body = null } = {}) {
  const headers = { Accept: 'application/json' };
  const key = getApiKey();
  if (key) headers.Authorization = `Bearer ${key}`;
  if (body !== null) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${getApiBase()}${path}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });

  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || `請求失敗 (${res.status})`);
    err.status = res.status;
    err.code = data.code;
    throw err;
  }
  return data;
}

async function callAction(actionName, payload = {}, method = 'POST') {
  const res = await apiFetch(`/api/actions/${actionName}`, {
    method,
    body: method === 'POST' ? payload : null,
  });
  return res.data;
}

// ---------------- Data Loading ----------------

async function refreshState({ silent = false } = {}) {
  try {
    const [health, state, paper] = await Promise.all([
      apiFetch('/api/health').catch(() => null),
      callAction('getstate', {}, 'GET'),
      callAction('getpaper', {}, 'GET').catch(() => null),
    ]);
    appState.health = health;
    appState.data = state;
    appState.paper = paper;

    if (
      appState.cardFilterStatus === '未確認' &&
      state.cards.length > 0 &&
      state.stats.pending_decision_cards === 0
    ) {
      appState.cardFilterStatus = 'all';
    }

    renderHeader();
    renderSeedBanner();
    renderActiveTab();
  } catch (err) {
    if (err.status === 401) {
      renderHeader();
      document.getElementById('view-root').innerHTML = `
        <div class="panel">
          <h3>需要管理員 API Key 才能存取此策略管理室</h3>
          <p class="panel-desc">請點擊右上角「驗證狀態」輸入您的 <code>ADMIN_API_KEY</code>。</p>
          <button id="btn-open-auth-inline" class="btn btn-primary" type="button">輸入 API Key</button>
        </div>`;
      document.getElementById('btn-open-auth-inline')?.addEventListener('click', openAuthModal);
    } else if (!silent) {
      showToast(err.message, 'error');
    }
  }
}

// ---------------- Header & Seed Banner ----------------

function renderHeader() {
  const d = appState.data;
  const h = appState.health;

  if (d) {
    document.getElementById('room-name').textContent = d.meta.room_name;
    document.getElementById('room-theme').textContent = d.meta.room_theme;
    document.title = `${d.meta.room_name}`;

    const policyBadge = document.getElementById('policy-badge');
    policyBadge.textContent = d.stats.current_policy_version
      ? `方針 ${d.stats.current_policy_version}`
      : '尚未初始化';
    policyBadge.className = `pill ${d.stats.current_policy_version ? 'pill-info' : 'pill-warn'}`;

    document.getElementById('period-value').textContent =
      d.meta.last_completed_period_end || '尚未完成首次觀察';

    document.getElementById('badge-cards').textContent = String(d.stats.pending_decision_cards);
    const paperBadge = document.getElementById('badge-paper');
    if (paperBadge) {
      const ps = d.paper_summary;
      if (ps) {
        const ret = Number(ps.total_return_pct || 0);
        paperBadge.textContent = `${ret >= 0 ? '+' : ''}${ret.toFixed(1)}%`;
      } else {
        paperBadge.textContent = '待同步';
      }
    }
    const noticeBadge = document.getElementById('badge-notices');
    noticeBadge.textContent = String(d.stats.unacked_notices);
    noticeBadge.classList.toggle('alert', d.stats.unacked_notices > 0);
    document.getElementById('badge-investigations').textContent = String(d.stats.total_investigations);
    document.getElementById('badge-review').textContent = String(d.weekly_review.adopted_total);
    document.getElementById('badge-policy').textContent = d.stats.current_policy_version || '—';
  }

  const dot = document.getElementById('auth-dot');
  const label = document.getElementById('auth-label');
  const hasKey = Boolean(getApiKey());
  if (h?.auth_required) {
    dot.className = `status-dot ${hasKey ? 'ok' : 'warn'}`;
    label.textContent = hasKey ? '已設定 API Key' : '需輸入 API Key';
  } else {
    dot.className = 'status-dot ok';
    label.textContent = h?.runtime === 'node-local-sqlite' ? '本機開發模式' : '開放寫入模式';
  }
}

function renderSeedBanner() {
  const banner = document.getElementById('seed-banner');
  const d = appState.data;
  if (!d || d.seeded) {
    banner.classList.add('hidden');
    return;
  }

  banner.classList.remove('hidden');
  banner.innerHTML = `
    <h2>步驟一：初始化交易策略管理室（Seed）</h2>
    <p class="panel-desc">
      依建置原則「先定交易方針與風控界線，再進觀察與驗證」。系統將透過 <code>seedinitialstate</code> 寫入方針 v1.0 與基準觀察紀錄。
    </p>
    <div class="seed-grid">
      <div class="field">
        <label for="seed-room-name">空間名稱</label>
        <input id="seed-room-name" type="text" value="${escapeHtml(d.meta.room_name)}" />
      </div>
      <div class="field">
        <label for="seed-room-theme">追蹤策略主題</label>
        <input id="seed-room-theme" type="text" value="${escapeHtml(d.meta.room_theme)}" />
      </div>
      <div class="field">
        <label for="seed-daily-cap">每日建卡上限</label>
        <input id="seed-daily-cap" type="number" min="1" max="50" value="${d.meta.daily_cap}" />
      </div>
      <div class="field">
        <label for="seed-threshold">策略建卡最低分</label>
        <input id="seed-threshold" type="number" min="0" max="100" value="${d.meta.score_threshold}" />
      </div>
    </div>
    <div class="seed-actions">
      <button id="btn-seed-clean" class="btn btn-primary" type="button">空白初始化（方針 v1.0 ＋ 基準紀錄）</button>
      <button id="btn-seed-demo" class="btn btn-secondary" type="button">匯入 V14 策略資料初始化</button>
    </div>
  `;

  const runSeed = async (includeSamples) => {
    try {
      await callAction('seedinitialstate', {
        room_name: document.getElementById('seed-room-name').value.trim(),
        room_theme: document.getElementById('seed-room-theme').value.trim(),
        daily_cap: Number(document.getElementById('seed-daily-cap').value) || 5,
        score_threshold: Number(document.getElementById('seed-threshold').value) || 60,
        include_demo_samples: includeSamples,
      });
      showToast('交易策略管理室初始化完成', 'success');
      await refreshState();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  document.getElementById('btn-seed-clean').addEventListener('click', () => runSeed(false));
  document.getElementById('btn-seed-demo').addEventListener('click', () => runSeed(true));
}

// ---------------- Tab Router ----------------

function renderActiveTab() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === appState.activeTab);
  });

  const root = document.getElementById('view-root');
  if (!appState.data) return;

  switch (appState.activeTab) {
    case 'paper': renderPaperTab(root); break;
    case 'cards': renderCardsTab(root); break;
    case 'notices': renderNoticesTab(root); break;
    case 'investigations': renderInvestigationsTab(root); break;
    case 'review': renderReviewTab(root); break;
    case 'policy': renderPolicyTab(root); break;
  }
}

// ---------------- Tab 0: 模擬盤實況 (Live Paper Trading) ----------------

function translateExitReason(why) {
  const map = {
    stop: '觸及停損',
    stop_entry_bar: '進場當根打停損',
    breakeven: '推保本出場',
    eod: '美東收盤平倉',
    time: '滿 72 小時平倉',
    tp1: '第一目標全平',
    tp2: '第二目標全平',
    tp1_breakeven: '第一目標平半＋保本',
    tp1_trail: '第一目標平半＋結構追蹤',
    tp1_stop: '第一目標平半＋停損',
    tp1_time: '第一目標平半＋到期',
  };
  return map[why] || why || '—';
}

function translateEngine(eng) {
  return eng === 'E1' ? '第一套（突破回踩）' : '第二套（亞盤順勢）';
}

function biasPill(label) {
  if (label === '偏多') return '<span class="pill pill-priority">偏多</span>';
  if (label === '偏空') return '<span class="pill pill-danger">偏空</span>';
  return '<span class="pill pill-neutral">觀望</span>';
}

function fmtUsd(v, signed = false) {
  const n = Number(v || 0);
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (signed) return `${n >= 0 ? '+' : '-'}$${abs}`;
  return `${n < 0 ? '-' : ''}$${abs}`;
}

function renderEquitySvg(curve, initCapital) {
  if (!Array.isArray(curve) || curve.length < 2) {
    return `<div class="empty-state" style="padding:26px 16px">
      <p style="margin:0"><strong>正式模擬盤剛啟動（起始資金 $${Number(initCapital || 10000).toLocaleString()}）</strong></p>
      <p style="margin:6px 0 0;font-size:12.5px">等本週開盤出現第一筆平倉交易後，這裡會自動繪製即時資金曲線；你也可以點上方切換看「近 30 天實盤報價驗證」。</p>
    </div>`;
  }

  const W = 760;
  const H = 210;
  const padL = 64;
  const padR = 20;
  const padT = 18;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = curve.map((p) => Number(p.equity));
  const minV = Math.min(...vals, initCapital);
  const maxV = Math.max(...vals, initCapital);
  const span = Math.max(maxV - minV, initCapital * 0.02);
  const yLo = minV - span * 0.12;
  const yHi = maxV + span * 0.12;

  const xAt = (i) => padL + (i / (curve.length - 1)) * plotW;
  const yAt = (v) => padT + (1 - (v - yLo) / (yHi - yLo)) * plotH;

  const pts = curve.map((p, i) => `${xAt(i).toFixed(1)},${yAt(Number(p.equity)).toFixed(1)}`).join(' ');
  const areaPts = `${xAt(0).toFixed(1)},${(padT + plotH).toFixed(1)} ${pts} ${xAt(curve.length - 1).toFixed(1)},${(padT + plotH).toFixed(1)}`;
  const lastVal = vals[vals.length - 1];
  const isUp = lastVal >= initCapital;
  const strokeCol = isUp ? '#15803d' : '#b91c1c';
  const fillCol = isUp ? 'rgba(21,128,61,0.12)' : 'rgba(185,28,28,0.10)';
  const baseY = yAt(initCapital).toFixed(1);

  const yTicks = [yHi, (yHi + yLo) / 2, yLo];
  const gridSvg = yTicks
    .map((v) => {
      const y = yAt(v).toFixed(1);
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#e4e1d8" stroke-width="1" />
        <text x="${padL - 8}" y="${Number(y) + 4}" text-anchor="end" font-size="11" fill="#848076">$${Math.round(v).toLocaleString()}</text>`;
    })
    .join('');

  const dotsSvg = curve
    .map((p, i) => {
      const cx = xAt(i).toFixed(1);
      const cy = yAt(Number(p.equity)).toFixed(1);
      return `<circle cx="${cx}" cy="${cy}" r="3" fill="${strokeCol}"><title>${escapeHtml(p.label || '')} → $${Number(p.equity).toLocaleString()}</title></circle>`;
    })
    .join('');

  return `<div class="equity-svg-wrap">
    <svg viewBox="0 0 ${W} ${H}" width="100%" height="210" role="img" aria-label="模擬盤資金曲線">
      ${gridSvg}
      <line x1="${padL}" y1="${baseY}" x2="${W - padR}" y2="${baseY}" stroke="#94a3b8" stroke-dasharray="4 4" stroke-width="1" />
      <polygon points="${areaPts}" fill="${fillCol}" />
      <polyline points="${pts}" fill="none" stroke="${strokeCol}" stroke-width="2.4" stroke-linejoin="round" />
      ${dotsSvg}
      <text x="${padL}" y="${H - 6}" font-size="11" fill="#848076">${escapeHtml(String(curve[0].time || '').slice(0, 10))}</text>
      <text x="${W - padR}" y="${H - 6}" text-anchor="end" font-size="11" fill="#848076">${escapeHtml(String(curve[curve.length - 1].time || '').slice(0, 10))}</text>
    </svg>
  </div>`;
}

function renderPaperTab(root) {
  const paper = appState.paper;
  if (!paper || !paper.initialized || !paper.snapshot) {
    root.innerHTML = `
      <div class="empty-state">
        <p><strong>模擬盤尚未完成首次雲端同步</strong></p>
        <p>GitHub 排程每小時會自動抓取最新 1 小時報價並推送至此頁面。</p>
      </div>`;
    return;
  }

  const snap = paper.snapshot;
  const runs = paper.runs || [];
  const mode = appState.paperViewMode === 'shadow_30d' ? 'shadow_30d' : 'live';
  const view = snap[mode] || snap.live;
  const sum = view.summary;
  const radars = snap.market_radar || [];
  const openPos = view.open_positions || [];
  const pending = view.pending_orders || [];
  const closed = view.closed_trades || [];
  const curve = view.equity_curve || [];

  const retCls = sum.total_pnl_usd >= 0 ? 'num-pos' : 'num-neg';
  const unrCls = sum.unrealized_pnl_usd >= 0 ? 'num-pos' : 'num-neg';

  root.innerHTML = `
    <div class="paper-header-bar">
      <div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong style="font-size:15px">${escapeHtml(snap.strategy_label || 'v14 強化版模擬盤')}</strong>
          <span class="pill pill-info">起始 $${Number(sum.init_capital).toLocaleString()} · 單筆 ${sum.risk_pct}% 風險</span>
          <span class="pill ${radars[0]?.cme_session_open ? 'pill-priority' : 'pill-neutral'}">
            ${radars[0]?.cme_session_open ? '美盤／歐亞盤交易中' : '週末休市中（等待週一亞盤開盤）'}
          </span>
        </div>
        <div style="font-size:12px;color:var(--ink-muted);margin-top:4px">
          報價來源：${escapeHtml(snap.data_source || 'Hyperliquid')} ｜ 最後更新：${escapeHtml(snap.updated_at_tpe || formatDateTime(snap.updated_at))}（台北時間）
        </div>
      </div>
      <div class="paper-mode-switch">
        <button class="paper-mode-btn ${mode === 'live' ? 'active' : ''}" data-paper-mode="live" type="button">
          正式模擬盤（${escapeHtml(snap.config?.start_date || '')} 起）
        </button>
        <button class="paper-mode-btn ${mode === 'shadow_30d' ? 'active' : ''}" data-paper-mode="shadow_30d" type="button">
          近 30 天實盤報價參考
        </button>
      </div>
    </div>

    ${snap.risk_warning ? `<div class="callout warn">${escapeHtml(snap.risk_warning)}</div>` : ''}
    ${mode === 'shadow_30d' ? `<div class="callout info">此視圖為「過去 30 天 Hyperliquid 真實 1 小時 K 線回放參考」，用來驗證雙引擎在即時永續合約上的運作與損益特性，不會混入你的正式模擬盤帳戶餘額。</div>` : ''}

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">帳戶淨值（含浮動損益）</div>
        <div class="kpi-value">${fmtUsd(sum.net_equity)}</div>
        <div class="kpi-sub ${retCls}">總報酬 ${sum.total_return_pct >= 0 ? '+' : ''}${sum.total_return_pct}%</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">累積淨損益</div>
        <div class="kpi-value ${retCls}">${fmtUsd(sum.total_pnl_usd, true)}</div>
        <div class="kpi-sub">累積風險倍數 ${sum.total_r >= 0 ? '+' : ''}${sum.total_r} R</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">持倉 / 待成交掛單</div>
        <div class="kpi-value">${sum.open_positions_count} 倉 / ${sum.pending_orders_count} 單</div>
        <div class="kpi-sub ${unrCls}">未實現 ${fmtUsd(sum.unrealized_pnl_usd, true)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">已平倉筆數 / 勝率</div>
        <div class="kpi-value">${sum.closed_trades} 筆</div>
        <div class="kpi-sub">勝率 ${sum.win_rate}% · 獲利因子 ${sum.profit_factor}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">最大回撤</div>
        <div class="kpi-value num-neg">-${sum.mdd_pct}%</div>
        <div class="kpi-sub">相當於 -${sum.mdd_r} 倍風險</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">目前在途風險敞口</div>
        <div class="kpi-value">${fmtUsd(sum.open_risk_usd)}</div>
        <div class="kpi-sub">兩套引擎獨立風控槽</div>
      </div>
    </div>

    <div class="paper-section">
      <h3>帳戶資金曲線 <span style="font-size:12px;font-weight:500;color:var(--ink-muted)">虛線為起始本金 $${Number(sum.init_capital).toLocaleString()}</span></h3>
      ${renderEquitySvg(curve, sum.init_capital)}
    </div>

    <div class="paper-section">
      <h3>三品種即時盤面雷達 <span style="font-size:12px;font-weight:500;color:var(--ink-muted)">每小時收盤自動重算大方向與亞洲盤區間</span></h3>
      <div class="radar-grid" style="margin-bottom:0">
        ${radars
          .map(
            (r) => `
          <div class="radar-card">
            <div class="radar-head">
              <div>
                <strong style="font-size:15px">${escapeHtml(r.zh_name)}</strong>
                <span style="font-size:12px;color:var(--ink-muted);margin-left:4px">${escapeHtml(r.ticker)}</span>
              </div>
              <div class="radar-price">${escapeHtml(String(r.mark_price))}</div>
            </div>
            <div class="radar-rows">
              <div>第一套大方向：${biasPill(r.e1_bias_label)}</div>
              <div>第二套大方向：${biasPill(r.e2_bias_label)}</div>
              <div>小時平均波幅：<strong>${escapeHtml(String(r.atr_1h))}</strong></div>
              <div>20日均線距離：<strong>${r.d1_ema20_dist_atr >= 0 ? '+' : ''}${r.d1_ema20_dist_atr} 倍日波幅</strong></div>
              <div>近期亞盤區間：<strong>${r.asia_low ?? '—'} ~ ${r.asia_high ?? '—'}</strong></div>
              <div>亞盤日期：<strong>${escapeHtml(r.asia_day || '—')}</strong></div>
              <div>上方流動性：<strong>${r.nearest_liq_above ? `${r.nearest_liq_above.price} (${r.nearest_liq_above.src})` : '無'}</strong></div>
              <div>下方流動性：<strong>${r.nearest_liq_below ? `${r.nearest_liq_below.price} (${r.nearest_liq_below.src})` : '無'}</strong></div>
            </div>
          </div>`
          )
          .join('')}
      </div>
    </div>

    <div class="paper-two-col">
      <div class="paper-section" style="margin-bottom:0">
        <h3>目前持倉（${openPos.length}）</h3>
        ${
          openPos.length === 0
            ? '<p style="color:var(--ink-muted);font-size:13px;margin:0">目前空倉觀望中，等待符合條件的突破或回踩訊號。</p>'
            : `<div class="paper-table-wrap"><table class="paper-table">
                <thead><tr><th>引擎</th><th>商品</th><th>方向</th><th>進場價</th><th>現價</th><th>目前停損</th><th>止盈目標</th><th>浮動損益</th></tr></thead>
                <tbody>${openPos
                  .map(
                    (p) => `<tr>
                    <td>${escapeHtml(translateEngine(p.engine))}</td>
                    <td><strong>${escapeHtml(p.zh_name)}</strong></td>
                    <td><span class="pill ${p.side > 0 ? 'pill-priority' : 'pill-danger'}">${escapeHtml(p.side_label)}</span></td>
                    <td>${p.entry_price}</td>
                    <td>${p.mark_price}</td>
                    <td>${p.current_stop}${p.be_armed ? ' <span class="pill pill-info">已保本</span>' : ''}</td>
                    <td>${p.tp1 ? `T1:${p.tp1}${p.tp2 ? ` / T2:${p.tp2}` : ' / 追蹤'}` : '抱到美東收盤'}</td>
                    <td class="${p.unrealized_usd >= 0 ? 'num-pos' : 'num-neg'}"><strong>${fmtUsd(p.unrealized_usd, true)}</strong> (${p.unrealized_R >= 0 ? '+' : ''}${p.unrealized_R}R)</td>
                  </tr>`
                  )
                  .join('')}</tbody>
              </table></div>`
        }
      </div>

      <div class="paper-section" style="margin-bottom:0">
        <h3>第一套待成交限價掛單（${pending.length}）</h3>
        ${
          pending.length === 0
            ? '<p style="color:var(--ink-muted);font-size:13px;margin:0">目前沒有掛單等待回踩成交。</p>'
            : `<div class="paper-table-wrap"><table class="paper-table">
                <thead><tr><th>商品</th><th>方向</th><th>限價單</th><th>停損價</th><th>第一/二目標</th><th>預計名目</th><th>剩餘有效</th></tr></thead>
                <tbody>${pending
                  .map(
                    (o) => `<tr>
                    <td><strong>${escapeHtml(o.zh_name)}</strong></td>
                    <td><span class="pill ${o.side > 0 ? 'pill-priority' : 'pill-danger'}">${escapeHtml(o.side_label)}</span></td>
                    <td><strong>${o.limit_price}</strong></td>
                    <td>${o.stop_price}</td>
                    <td>${o.tp1 ?? '—'} / ${o.tp2 ?? '追蹤'}</td>
                    <td>${fmtUsd(o.notional_usd)}</td>
                    <td>${o.hours_left} 小時</td>
                  </tr>`
                  )
                  .join('')}</tbody>
              </table></div>`
        }
      </div>
    </div>

    <div class="paper-two-col">
      <div class="paper-section" style="margin-bottom:0">
        <h3>雙引擎績效拆解</h3>
        <div class="paper-table-wrap"><table class="paper-table">
          <thead><tr><th>引擎</th><th>筆數</th><th>勝率</th><th>累積 R</th><th>淨損益</th></tr></thead>
          <tbody>
            ${['E1', 'E2']
              .map((k) => {
                const e = sum.by_engine?.[k] || { trades: 0, win_rate: 0, total_r: 0, pnl_usd: 0 };
                return `<tr>
                  <td><strong>${translateEngine(k)}</strong></td>
                  <td>${e.trades}</td>
                  <td>${e.win_rate}%</td>
                  <td class="${e.total_r >= 0 ? 'num-pos' : 'num-neg'}">${e.total_r >= 0 ? '+' : ''}${e.total_r} R</td>
                  <td class="${e.pnl_usd >= 0 ? 'num-pos' : 'num-neg'}"><strong>${fmtUsd(e.pnl_usd, true)}</strong></td>
                </tr>`;
              })
              .join('')}
          </tbody>
        </table></div>
      </div>

      <div class="paper-section" style="margin-bottom:0">
        <h3>三品種績效拆解</h3>
        <div class="paper-table-wrap"><table class="paper-table">
          <thead><tr><th>商品</th><th>筆數</th><th>勝率</th><th>累積 R</th><th>淨損益</th></tr></thead>
          <tbody>
            ${['Gold', 'Silver', 'Nasdaq']
              .map((k) => {
                const s = sum.by_symbol?.[k] || { zh_name: k, trades: 0, win_rate: 0, total_r: 0, pnl_usd: 0 };
                return `<tr>
                  <td><strong>${escapeHtml(s.zh_name)}</strong> <span style="color:var(--ink-muted)">${escapeHtml(s.ticker || '')}</span></td>
                  <td>${s.trades}</td>
                  <td>${s.win_rate}%</td>
                  <td class="${s.total_r >= 0 ? 'num-pos' : 'num-neg'}">${s.total_r >= 0 ? '+' : ''}${s.total_r} R</td>
                  <td class="${s.pnl_usd >= 0 ? 'num-pos' : 'num-neg'}"><strong>${fmtUsd(s.pnl_usd, true)}</strong></td>
                </tr>`;
              })
              .join('')}
          </tbody>
        </table></div>
      </div>
    </div>

    <div class="paper-section">
      <h3>已平倉交易明細（共 ${closed.length} 筆）</h3>
      ${
        closed.length === 0
          ? '<p style="color:var(--ink-muted);font-size:13px;margin:0">尚未有已平倉紀錄。</p>'
          : `<div class="paper-table-wrap"><table class="paper-table">
              <thead><tr><th>進場時間</th><th>出場時間</th><th>引擎</th><th>商品</th><th>方向</th><th>進場價</th><th>出場價</th><th>出場原因</th><th>風險倍數</th><th>淨損益</th><th>平倉後淨值</th></tr></thead>
              <tbody>${closed
                .slice(0, 60)
                .map(
                  (t) => `<tr>
                  <td>${escapeHtml(formatDateTime(t.entry_time))}</td>
                  <td>${escapeHtml(formatDateTime(t.exit_time))}</td>
                  <td>${t.engine === 'E1' ? '第一套' : '第二套'}</td>
                  <td><strong>${escapeHtml(t.zh_name)}</strong></td>
                  <td><span class="pill ${t.side > 0 ? 'pill-priority' : 'pill-danger'}">${escapeHtml(t.side_label)}</span></td>
                  <td>${t.entry_price}</td>
                  <td>${t.exit_price}</td>
                  <td>${escapeHtml(translateExitReason(t.why))}</td>
                  <td class="${t.R >= 0 ? 'num-pos' : 'num-neg'}">${t.R >= 0 ? '+' : ''}${Number(t.R).toFixed(2)} R</td>
                  <td class="${t.pnl_usd >= 0 ? 'num-pos' : 'num-neg'}"><strong>${fmtUsd(t.pnl_usd, true)}</strong></td>
                  <td>${fmtUsd(t.equity_after)}</td>
                </tr>`
                )
                .join('')}</tbody>
            </table></div>`
      }
    </div>

    <div class="paper-section">
      <h3>雲端每小時自動同步紀錄（最近 ${Math.min(runs.length, 12)} 次）</h3>
      ${
        runs.length === 0
          ? '<p style="color:var(--ink-muted);font-size:13px;margin:0">尚無同步紀錄。</p>'
          : `<div class="paper-table-wrap"><table class="paper-table">
              <thead><tr><th>同步時間</th><th>狀態</th><th>帳戶淨值</th><th>摘要</th></tr></thead>
              <tbody>${runs
                .slice(0, 12)
                .map(
                  (r) => `<tr>
                  <td>${escapeHtml(formatDateTime(r.run_at))}</td>
                  <td><span class="pill ${r.status === 'ok' ? 'pill-priority' : 'pill-warn'}">${r.status === 'ok' ? '正常' : '部分異常'}</span></td>
                  <td>${fmtUsd(r.net_equity)}</td>
                  <td>${escapeHtml(r.notes)}</td>
                </tr>`
                )
                .join('')}</tbody>
            </table></div>`
      }
    </div>
  `;

  root.querySelectorAll('[data-paper-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.paperViewMode = btn.dataset.paperMode;
      renderPaperTab(root);
    });
  });
}

// ---------------- Tab 1: 策略待決策 (Cards) ----------------

function statusPillClass(status) {
  switch (status) {
    case '已反映': return 'pill-priority';
    case '採用': return 'pill-info';
    case '諮詢': return 'pill-candidate';
    case '保留': return 'pill-warn';
    case '跳過': return 'pill-neutral';
    default: return 'pill-warn';
  }
}

function cardBorderClass(status) {
  switch (status) {
    case '已反映': return 'status-reflected';
    case '採用': return 'status-adopted';
    case '保留': return 'status-deferred';
    case '跳過': return 'status-skipped';
    default: return 'status-pending';
  }
}

function renderCardsTab(root) {
  const { cards, meta } = appState.data;
  const counts = { all: cards.length };
  for (const s of STATUS_OPTIONS) counts[s] = 0;
  for (const c of cards) counts[c.status] = (counts[c.status] || 0) + 1;

  const filtered = cards.filter((c) => {
    if (appState.cardFilterStatus !== 'all' && c.status !== appState.cardFilterStatus) return false;
    if (appState.cardFilterTier !== 'all' && c.score_tier !== appState.cardFilterTier) return false;
    if (appState.cardSearch.trim()) {
      const q = appState.cardSearch.trim().toLowerCase();
      const hay = `${c.card_no} ${c.title} ${c.category} ${c.recommendation_basis} ${c.source.author}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const filterButtons = ['未確認', '採用', '諮詢', '保留', '跳過', '已反映', 'all']
    .map((key) => {
      const label = key === 'all' ? '全部' : key;
      const active = appState.cardFilterStatus === key ? 'active' : '';
      return `<button class="filter-pill ${active}" data-filter-status="${key}" type="button">${label} (${counts[key] || 0})</button>`;
    })
    .join('');

  root.innerHTML = `
    <div class="filter-bar">
      <div class="filter-pills">${filterButtons}</div>
      <div class="filter-controls">
        <select id="filter-tier" style="width:auto">
          <option value="all" ${appState.cardFilterTier === 'all' ? 'selected' : ''}>全部評級</option>
          <option value="priority" ${appState.cardFilterTier === 'priority' ? 'selected' : ''}>80–100 優先上線候選</option>
          <option value="candidate" ${appState.cardFilterTier === 'candidate' ? 'selected' : ''}>60–79 討論／觀察候選</option>
          <option value="manual" ${appState.cardFilterTier === 'manual' ? 'selected' : ''}>手動建卡</option>
        </select>
        <input id="filter-search" type="text" placeholder="搜尋策略編號、名稱、商品、版本..." value="${escapeHtml(appState.cardSearch)}" style="width:230px" />
      </div>
    </div>

    ${
      filtered.length === 0
        ? `<div class="empty-state">
            <p><strong>目前篩選條件下沒有策略卡片</strong></p>
            <p>建卡規則：每日上限 ${meta.daily_cap} 張、最低門檻 ${meta.score_threshold} 分，重複策略 ID／連結自動去重。</p>
            <button id="btn-empty-add-card" class="btn btn-primary" type="button">+ 新增策略卡</button>
          </div>`
        : `<div class="cards-stack">${filtered.map(renderCardHtml).join('')}</div>`
    }
  `;

  root.querySelectorAll('[data-filter-status]').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.cardFilterStatus = btn.dataset.filterStatus;
      renderCardsTab(root);
    });
  });

  document.getElementById('filter-tier')?.addEventListener('change', (e) => {
    appState.cardFilterTier = e.target.value;
    renderCardsTab(root);
  });

  document.getElementById('filter-search')?.addEventListener('input', (e) => {
    appState.cardSearch = e.target.value;
    renderCardsTab(root);
  });

  document.getElementById('btn-empty-add-card')?.addEventListener('click', openIngestCardModal);
  for (const card of filtered) bindCardHandlers(card);
}

function renderCardHtml(c) {
  const tierLabel =
    c.score_tier === 'priority' ? '優先策略 (80–100)' : c.score_tier === 'candidate' ? '觀察討論 (60–79)' : '手動建卡';
  const tierClass = c.score_tier === 'priority' ? 'pill-priority' : c.score_tier === 'candidate' ? 'pill-candidate' : 'pill-warn';
  const url = safeExternalUrl(c.source.url);
  const currentChoice = appState.selectedDecisions[c.id] || (c.status === '已反映' ? '採用' : c.status);

  const capPills = (c.cap_flags || [])
    .map((flag) => `<span class="pill pill-warn">${escapeHtml(CAP_LABELS[flag] || flag)}</span>`)
    .join('');

  const locPills = (c.target_locations || [])
    .map((loc) => `<span class="pill pill-neutral">影響層面：${escapeHtml(loc)}</span>`)
    .join('');

  const dims = [
    ['邏輯與統計優勢', c.scores.goal_alignment, 30],
    ['報撤比與風控', c.scores.time_saving, 20],
    ['盲測與壓測穩健', c.scores.quality_gain, 20],
    ['實盤執行可行性', c.scores.adoption_ease, 15],
    ['訊號頻率與分散', c.scores.usage_frequency, 15],
  ];

  const showProgress = c.status === '採用' || c.status === '已反映';

  return `
    <article class="candidate-card ${cardBorderClass(c.status)}" data-card-id="${c.id}">
      <div class="card-head">
        <div class="card-head-left">
          <div class="card-meta-row">
            <span class="card-no">#${String(c.card_no).padStart(3, '0')}</span>
            <span class="pill ${statusPillClass(c.status)}">${escapeHtml(c.status)}</span>
            <span class="pill ${tierClass}">${tierLabel}</span>
            <span class="pill pill-neutral">${escapeHtml(c.category)}</span>
            <span class="pill pill-neutral">紀錄日 ${escapeHtml(c.report_date)}</span>
            ${locPills}
            ${capPills}
          </div>
          <h3 class="card-title">${escapeHtml(c.title)}</h3>
        </div>
        <div class="score-box">
          <div class="score-number ${c.score_tier}">${c.total_score}</div>
          <div class="score-sub">/ 100 分</div>
        </div>
      </div>

      <div class="card-body">
        <div class="score-breakdown">
          ${dims
            .map(
              ([label, val, max]) => `
            <div class="dim-item">
              <div class="dim-label"><span>${label}</span><strong>${val} / ${max}</strong></div>
              <div class="dim-track"><div class="dim-fill" style="width:${Math.round((val / max) * 100)}%"></div></div>
            </div>`
            )
            .join('')}
        </div>

        <div class="detail-grid">
          <div class="detail-block">
            <h4>核心績效與數據依據</h4>
            <p>${escapeHtml(c.recommendation_basis || '—')}</p>
          </div>
          <div class="detail-block">
            <h4>對照基準 / 原版做法</h4>
            <p>${escapeHtml(c.current_practice || '—')}</p>
          </div>
          <div class="detail-block">
            <h4>規則細節與預期變化</h4>
            <p>${escapeHtml(c.expected_change || '—')}</p>
          </div>
          <div class="detail-block">
            <h4>策略優勢 / 風險與盲點</h4>
            <p><strong>優勢：</strong>${escapeHtml(c.pros || '—')}\n<strong>風險：</strong>${escapeHtml(c.cons || '—')}</p>
          </div>
        </div>

        <div class="source-strip">
          <span><strong>版本／來源：</strong>${escapeHtml(c.source.author)}</span>
          <span><strong>回測期間：</strong>${escapeHtml(c.source.published_at)}</span>
          <span><strong>策略代碼：</strong>${escapeHtml(c.source.post_id || '不明')}</span>
          <span><strong>樣本／指標 A：</strong>${escapeHtml(c.source.likes)}</span>
          <span><strong>指標 B：</strong>${escapeHtml(c.source.bookmarks)}</span>
          <span><strong>稽核狀態：</strong>${escapeHtml(c.verification_status)}</span>
          ${c.verification_method ? `<span><strong>驗證方法：</strong>${escapeHtml(c.verification_method)}</span>` : ''}
          ${url ? `<span><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">開啟報告連結 ↗</a></span>` : ''}
          ${c.source.unread_note ? `<span style="color:var(--warn-fg)"><strong>特別風險／未驗證註記：</strong>${escapeHtml(c.source.unread_note)}</span>` : ''}
        </div>

        <!-- Decision Controls -->
        <div class="decision-box">
          <h4>策略決策（decidecard）${c.decided_at ? `<span style="font-weight:400;color:var(--ink-muted);margin-left:8px">上次決策：${formatDateTime(c.decided_at)}</span>` : ''}</h4>
          <div class="decision-buttons">
            ${['採用', '諮詢', '保留', '跳過']
              .map(
                (choice) => `
              <button
                type="button"
                class="decision-choice ${currentChoice === choice ? 'selected' : ''}"
                data-decision-btn="${choice}"
                data-card="${c.id}"
              >${choice}</button>`
              )
              .join('')}
          </div>
          <div class="form-grid">
            <div class="field">
              <label for="reason-${c.id}">決策理由 ${(currentChoice === '保留' || currentChoice === '跳過') ? '<span class="req">（保留／跳過必填）</span>' : '（選填）'}</label>
              <input id="reason-${c.id}" type="text" value="${escapeHtml(c.decision_reason)}" placeholder="記錄進模擬盤條件、保留原因或跳過理由..." />
            </div>
            <div class="field ${currentChoice === '保留' ? '' : 'hidden'}" id="recheck-wrap-${c.id}">
              <label for="recheck-${c.id}">保留的重新確認時機 <span class="req">（保留必填）</span></label>
              <input id="recheck-${c.id}" type="text" value="${escapeHtml(c.recheck_timing)}" placeholder="例：模擬盤跑滿 2 週 / 跑完 50%市價+50%限價對比後" />
            </div>
          </div>
          <div class="card-footer-row">
            <button class="btn btn-primary btn-sm" id="save-decision-${c.id}" type="button">送出決策</button>
            <button class="btn btn-danger-outline btn-sm" id="delete-card-${c.id}" type="button">刪除誤建卡片</button>
          </div>
        </div>

        ${
          showProgress
            ? `
        <!-- Step 7 Post-Adoption Verification & Follow-up -->
        <div class="progress-box">
          <h4>步驟七：模擬盤／實盤落地驗證與第 7／14 天實測追蹤（updatecardprogress）</h4>
          <div class="callout info">
            <strong>上線紀律：</strong>採用前先寫明參數變更與回退步驟；<strong>實際在模擬盤／實盤運行並填寫成交與滑點驗證結果</strong>後，才可標記「已反映」。若無法確認請誠實寫明原因並維持「採用」。
          </div>
          <div class="form-grid">
            <div class="field">
              <label for="mod-plan-${c.id}">預計部署參數與資金／口數設定</label>
              <textarea id="mod-plan-${c.id}" placeholder="例：啟動資金 $50k、單筆風險 0.5%、商品 MGC/SIL/MNQ...">${escapeHtml(c.modification_plan)}</textarea>
            </div>
            <div class="field">
              <label for="rollback-${c.id}">停損熔斷與回退原版步驟</label>
              <textarea id="rollback-${c.id}" placeholder="例：連續回撤達 15R 或實盤滑點超標 2x 即暫停並切回原版...">${escapeHtml(c.rollback_plan)}</textarea>
            </div>
          </div>
          <div class="field" style="margin-top:10px">
            <label for="verify-${c.id}">模擬盤／實盤實際運行驗證結果 <span class="req">（標記「已反映」必填）</span></label>
            <textarea id="verify-${c.id}" placeholder="記錄實際訊號觸發筆數、成交價與回測差異、實際滑點與手續費...">${escapeHtml(c.post_adoption_verification)}</textarea>
          </div>
          <div class="form-grid" style="margin-top:10px">
            <div class="field">
              <label for="f7-status-${c.id}">第 7 天實測追蹤狀態</label>
              <select id="f7-status-${c.id}">
                ${FOLLOWUP_STATUSES.map((s) => `<option value="${s}" ${c.followup_7d_status === s ? 'selected' : ''}>${s}</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label for="f7-note-${c.id}">第 7 天實測紀錄（筆數／R值／滑點）</label>
              <input id="f7-note-${c.id}" type="text" value="${escapeHtml(c.followup_7d_note)}" placeholder="例：觸發 3 筆、淨 +1.8R、平均滑點 1 tick" />
            </div>
            <div class="field">
              <label for="f14-status-${c.id}">第 14 天實測追蹤狀態</label>
              <select id="f14-status-${c.id}">
                ${FOLLOWUP_STATUSES.map((s) => `<option value="${s}" ${c.followup_14d_status === s ? 'selected' : ''}>${s}</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label for="f14-note-${c.id}">第 14 天實測紀錄（穩定度／偏差）</label>
              <input id="f14-note-${c.id}" type="text" value="${escapeHtml(c.followup_14d_note)}" placeholder="例：與回測引擎訊號 100% 一致，準備評估實盤" />
            </div>
          </div>
          <div class="card-footer-row">
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button class="btn btn-secondary btn-sm" id="save-progress-${c.id}" type="button">儲存驗證與追蹤紀錄</button>
              <button class="btn btn-success btn-sm" id="mark-reflected-${c.id}" type="button">
                ${c.status === '已反映' ? '已標記「已反映」（更新紀錄）' : '實測驗證通過 → 標記「已反映」'}
              </button>
            </div>
            ${c.reflected_at ? `<span style="font-size:12px;color:var(--priority-fg)">已於 ${formatDateTime(c.reflected_at)} 標記反映</span>` : ''}
          </div>
        </div>`
            : ''
        }
      </div>
    </article>
  `;
}

function bindCardHandlers(card) {
  const cardEl = document.querySelector(`[data-card-id="${card.id}"]`);
  if (!cardEl) return;

  cardEl.querySelectorAll('[data-decision-btn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const choice = btn.dataset.decisionBtn;
      appState.selectedDecisions[card.id] = choice;
      cardEl.querySelectorAll('[data-decision-btn]').forEach((b) => {
        b.classList.toggle('selected', b.dataset.decisionBtn === choice);
      });
      const recheckWrap = document.getElementById(`recheck-wrap-${card.id}`);
      if (recheckWrap) recheckWrap.classList.toggle('hidden', choice !== '保留');
    });
  });

  document.getElementById(`save-decision-${card.id}`)?.addEventListener('click', async () => {
    const decision = appState.selectedDecisions[card.id] || (card.status === '已反映' ? '採用' : card.status);
    if (!['採用', '諮詢', '保留', '跳過'].includes(decision)) {
      showToast('請先點選一個決策選項（採用／諮詢／保留／跳過）', 'error');
      return;
    }
    const reason = document.getElementById(`reason-${card.id}`)?.value.trim() || '';
    const recheckTiming = document.getElementById(`recheck-${card.id}`)?.value.trim() || '';
    const ok = await confirmAction({
      title: `再次確認策略決策：#${card.card_no}`,
      rows: [
        ['策略名稱', card.title],
        ['決策狀態', decision],
        ['決策理由', reason || '（未填寫）'],
        ['重審時機', decision === '保留' ? recheckTiming || '（必填，未填）' : '—'],
      ],
      confirmLabel: `確認更新為「${decision}」`,
    });
    if (!ok) return;
    try {
      await callAction('decidecard', {
        card_id: card.id,
        decision,
        decision_reason: reason,
        recheck_timing: recheckTiming,
      });
      showToast(`策略 #${card.card_no} 已更新為「${decision}」`, 'success');
      await refreshState();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById(`delete-card-${card.id}`)?.addEventListener('click', async () => {
    const ok = await confirmAction({
      title: `再次確認刪除卡片 #${card.card_no}`,
      description: '此操作將永久移除該策略卡且無法復原，請再次確認：',
      rows: [
        ['卡片編號', `#${card.card_no}`],
        ['策略名稱', card.title],
        ['目前狀態', card.status],
      ],
      confirmLabel: '確認永久刪除',
      danger: true,
    });
    if (!ok) return;
    try {
      await callAction('deletecard', { card_id: card.id });
      showToast(`已刪除卡片 #${card.card_no}`, 'success');
      await refreshState();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  const saveProgress = async (markReflected) => {
    const verifyText = document.getElementById(`verify-${card.id}`)?.value || '';
    const f7 = document.getElementById(`f7-status-${card.id}`)?.value || '待追蹤';
    const f14 = document.getElementById(`f14-status-${card.id}`)?.value || '待追蹤';
    const ok = await confirmAction({
      title: markReflected ? `再次確認標記「已反映」：#${card.card_no}` : `再次確認儲存實測紀錄：#${card.card_no}`,
      rows: [
        ['策略名稱', card.title],
        ['目標狀態', markReflected ? '已反映（實測驗證通過）' : `維持「${card.status}」`],
        ['驗證結果摘要', verifyText.trim() || '（未填寫）'],
        ['第 7 / 14 天追蹤', `${f7} / ${f14}`],
      ],
      confirmLabel: markReflected ? '確認標記「已反映」' : '確認儲存紀錄',
    });
    if (!ok) return;
    try {
      await callAction('updatecardprogress', {
        card_id: card.id,
        mark_reflected: markReflected,
        modification_plan: document.getElementById(`mod-plan-${card.id}`)?.value || '',
        rollback_plan: document.getElementById(`rollback-${card.id}`)?.value || '',
        post_adoption_verification: verifyText,
        followup_7d_status: f7,
        followup_7d_note: document.getElementById(`f7-note-${card.id}`)?.value || '',
        followup_14d_status: f14,
        followup_14d_note: document.getElementById(`f14-note-${card.id}`)?.value || '',
      });
      showToast(
        markReflected ? `策略 #${card.card_no} 驗證完成並標記為「已反映」` : `已儲存策略 #${card.card_no} 驗證與追蹤紀錄`,
        'success'
      );
      await refreshState();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  document.getElementById(`save-progress-${card.id}`)?.addEventListener('click', () => saveProgress(false));
  document.getElementById(`mark-reflected-${card.id}`)?.addEventListener('click', () => saveProgress(true));
}

// ---------------- Tab 2: 風控與通知 (Notices) ----------------

function noticeTypePill(type) {
  if (type === '安全' || type === '故障' || type === '調查失敗') return 'pill-danger';
  if (type === '價格變更' || type === '功能廢止') return 'pill-warn';
  return 'pill-neutral';
}

function renderNoticesTab(root) {
  const { notices } = appState.data;

  root.innerHTML = `
    <div class="panel">
      <div class="panel-header">
        <div>
          <h3 class="panel-title">新增風控與重要通知（addnotice）</h3>
          <p class="panel-desc">記錄策略風險盲點、滑點異常、手續費／保證金變動、資料源故障或排程失敗。未確認警報置頂顯示。</p>
        </div>
      </div>
      <form id="form-add-notice">
        <div class="form-grid">
          <div class="field">
            <label for="notice-type">類型</label>
            <select id="notice-type">
              ${NOTICE_TYPES.map((t) => `<option value="${t}">${t}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label for="notice-title">標題（選填）</label>
            <input id="notice-title" type="text" placeholder="例：SIL 保證金調整 / 滑點超標警報..." />
          </div>
          <div class="field">
            <label for="notice-url">相關連結（選填）</label>
            <input id="notice-url" type="url" placeholder="https://..." />
          </div>
        </div>
        <div class="field" style="margin-top:10px">
          <label for="notice-content">內容 <span class="req">*</span></label>
          <textarea id="notice-content" required placeholder="誠實記錄異常現象、影響商品、風險評估與處理建議..."></textarea>
        </div>
        <div style="margin-top:10px">
          <button class="btn btn-primary btn-sm" type="submit">發布風控通知</button>
        </div>
      </form>
    </div>

    <div style="margin-top:18px;display:flex;flex-direction:column;gap:12px">
      ${
        notices.length === 0
          ? '<div class="empty-state">目前沒有風控警報或重要通知。</div>'
          : notices
              .map((n) => {
                const url = safeExternalUrl(n.related_url);
                return `
              <div class="notice-item ${n.acknowledged ? 'acked' : 'unacked'}">
                <div class="notice-top">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                    <span class="pill ${noticeTypePill(n.type)}">${escapeHtml(n.type)}</span>
                    <span class="pill ${n.acknowledged ? 'pill-priority' : 'pill-danger'}">${n.acknowledged ? '已確認' : '未確認'}</span>
                    <strong>${escapeHtml(n.title || `通知 #${n.id}`)}</strong>
                  </div>
                  <span style="font-size:12px;color:var(--ink-muted)">${formatDateTime(n.created_at)}</span>
                </div>
                <p style="margin:0;white-space:pre-wrap">${escapeHtml(n.content)}</p>
                ${url ? `<div><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">查看相關連結 ↗</a></div>` : ''}
                <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-top:4px">
                  ${
                    n.acknowledged
                      ? `<span style="font-size:12px;color:var(--ink-muted)">確認於 ${formatDateTime(n.acknowledged_at)}${n.ack_note ? `・備註：${escapeHtml(n.ack_note)}` : ''}</span>`
                      : `<div style="display:flex;gap:8px;flex:1;max-width:460px">
                          <input id="ack-note-${n.id}" type="text" placeholder="選填處理決策或備註..." />
                          <button class="btn btn-primary btn-sm" data-ack-id="${n.id}" type="button">標記已確認</button>
                        </div>`
                  }
                </div>
              </div>`;
              })
              .join('')
      }
    </div>
  `;

  document.getElementById('form-add-notice')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const type = document.getElementById('notice-type').value;
    const title = document.getElementById('notice-title').value.trim();
    const related_url = document.getElementById('notice-url').value.trim();
    const content = document.getElementById('notice-content').value.trim();
    const ok = await confirmAction({
      title: '再次確認發布風控通知',
      rows: [
        ['通知類型', type],
        ['標題', title || '（無標題）'],
        ['內容摘要', content],
      ],
      confirmLabel: '確認發布通知',
    });
    if (!ok) return;
    try {
      await callAction('addnotice', { type, title, related_url, content });
      showToast('已新增風控通知', 'success');
      await refreshState();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  root.querySelectorAll('[data-ack-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.ackId);
      const note = document.getElementById(`ack-note-${id}`)?.value.trim() || '';
      const ok = await confirmAction({
        title: `再次確認歸檔通知 #${id}`,
        rows: [
          ['通知編號', `#${id}`],
          ['處理備註', note || '（無）'],
        ],
        confirmLabel: '確認標記已確認',
      });
      if (!ok) return;
      try {
        await callAction('acknotice', { notice_id: id, acknowledged: true, ack_note: note });
        showToast(`通知 #${id} 已確認`, 'success');
        await refreshState();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

// ---------------- Tab 3: 觀察與回測日誌 (Investigations) ----------------

function renderInvestigationsTab(root) {
  const { investigations, meta } = appState.data;
  const today = todayStr();

  root.innerHTML = `
    <div class="callout info">
      <strong>目前觀察期間進度：</strong><code>${escapeHtml(meta.last_completed_period_end || '尚未推進')}</code>
      — 紀律：資料缺漏或抓盤失敗一律照實記錄；<strong>只有狀態為 <code>completed</code> 時觀察期間才會推進</strong>，<code>partial</code> 或 <code>failed</code> 絕不推進。
    </div>

    <div class="panel">
      <div class="panel-header">
        <div>
          <h3 class="panel-title">記錄盤面觀察、回測驗證或週復盤（recordinvestigation）</h3>
        </div>
      </div>
      <form id="form-record-inv">
        <div class="form-grid">
          <div class="field">
            <label for="inv-type">紀錄類型</label>
            <select id="inv-type">
              <option value="daily">daily（每日盤面／模擬盤觀察）</option>
              <option value="weekly">weekly（每週策略復盤）</option>
              <option value="manual">manual（專案回測／因果稽核）</option>
            </select>
          </div>
          <div class="field">
            <label for="inv-start">觀察期間起</label>
            <input id="inv-start" type="date" value="${escapeHtml(meta.last_completed_period_end || today)}" required />
          </div>
          <div class="field">
            <label for="inv-end">觀察期間迄</label>
            <input id="inv-end" type="date" value="${today}" required />
          </div>
          <div class="field">
            <label for="inv-status">完成狀態</label>
            <select id="inv-status">
              <option value="completed">completed（正常完成 → 推進期間）</option>
              <option value="partial">partial（部分完成 → 不推進期間）</option>
              <option value="failed">failed（資料中斷／失敗 → 不推進期間）</option>
            </select>
          </div>
          <div class="field">
            <label for="inv-checked">檢視訊號／交易筆數</label>
            <input id="inv-checked" type="number" min="0" value="0" />
          </div>
          <div class="field">
            <label for="inv-cards">新增策略卡數</label>
            <input id="inv-cards" type="number" min="0" value="0" />
          </div>
          <div class="field">
            <label for="inv-notices">風控通知數</label>
            <input id="inv-notices" type="number" min="0" value="0" />
          </div>
        </div>
        <div class="field" style="margin-top:10px">
          <label for="inv-notes">盤面觀察／回測摘要（MGC / SIL / MNQ 訊號、成交滑點、紀律檢討）</label>
          <textarea id="inv-notes" placeholder="例：今日亞盤區間窄，美東 04:00 後 MNQ 觸發 E2 多單 +2R 保本出場，MGC/SIL 無訊號..."></textarea>
        </div>
        <div style="margin-top:10px">
          <button class="btn btn-primary btn-sm" type="submit">寫入觀察日誌</button>
        </div>
      </form>
    </div>

    <div class="panel" style="margin-top:16px">
      <div class="panel-header">
        <h3 class="panel-title">歷史回測與盤面觀察紀錄</h3>
      </div>
      ${
        investigations.length === 0
          ? '<div class="empty-state">尚無觀察或回測紀錄。</div>'
          : `<div class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>類型</th>
                    <th>期間</th>
                    <th>狀態</th>
                    <th>期間推進</th>
                    <th>檢視筆數</th>
                    <th>建卡數</th>
                    <th>通知數</th>
                    <th>摘要備註</th>
                    <th>記錄時間</th>
                  </tr>
                </thead>
                <tbody>
                  ${investigations
                    .map((inv) => {
                      const stClass =
                        inv.status === 'completed'
                          ? 'pill-priority'
                          : inv.status === 'partial'
                            ? 'pill-warn'
                            : 'pill-danger';
                      return `
                      <tr>
                        <td><span class="pill pill-neutral">${escapeHtml(inv.run_type)}</span></td>
                        <td style="font-family:var(--font-mono);white-space:nowrap">${escapeHtml(inv.period_start)} → ${escapeHtml(inv.period_end)}</td>
                        <td><span class="pill ${stClass}">${escapeHtml(inv.status)}</span></td>
                        <td>${inv.period_advanced ? '<span class="pill pill-priority">已推進</span>' : '<span class="pill pill-neutral">未推進</span>'}</td>
                        <td style="font-family:var(--font-mono)">${inv.checked_count}</td>
                        <td style="font-family:var(--font-mono)">${inv.created_cards_count}</td>
                        <td style="font-family:var(--font-mono)">${inv.created_notices_count}</td>
                        <td>${escapeHtml(inv.notes || '—')}</td>
                        <td style="white-space:nowrap;color:var(--ink-muted)">${formatDateTime(inv.created_at)}</td>
                      </tr>`;
                    })
                    .join('')}
                </tbody>
              </table>
            </div>`
      }
    </div>
  `;

  document.getElementById('form-record-inv')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      run_type: document.getElementById('inv-type').value,
      period_start: document.getElementById('inv-start').value,
      period_end: document.getElementById('inv-end').value,
      status: document.getElementById('inv-status').value,
      checked_count: Number(document.getElementById('inv-checked').value) || 0,
      created_cards_count: Number(document.getElementById('inv-cards').value) || 0,
      created_notices_count: Number(document.getElementById('inv-notices').value) || 0,
      notes: document.getElementById('inv-notes').value.trim(),
    };
    const ok = await confirmAction({
      title: '再次確認寫入觀察／回測日誌',
      rows: [
        ['紀錄類型', payload.run_type],
        ['觀察期間', `${payload.period_start} → ${payload.period_end}`],
        ['完成狀態', `${payload.status}（${payload.status === 'completed' ? '將推進觀察期間' : '不推進期間'}）`],
        ['檢視／建卡／通知', `${payload.checked_count} / ${payload.created_cards_count} / ${payload.created_notices_count}`],
        ['摘要備註', payload.notes || '（無）'],
      ],
      confirmLabel: '確認寫入日誌',
    });
    if (!ok) return;
    try {
      const res = await callAction('recordinvestigation', payload);
      showToast(
        res.investigation.period_advanced
          ? '觀察日誌已記錄，期間已推進'
          : '觀察日誌已記錄（非 completed，期間不推進）',
        'success'
      );
      await refreshState();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

// ---------------- Tab 4: 週復盤與追蹤 (Weekly Review) ----------------

function renderReviewTab(root) {
  const wr = appState.data.weekly_review;
  const inv = wr.investigation_summary;
  const invSuccessRate = inv.total > 0 ? Math.round((inv.completed / inv.total) * 100) : 0;

  root.innerHTML = `
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">總策略卡數</div>
        <div class="kpi-value">${wr.total_cards}</div>
        <div class="kpi-sub">待拍板 ${wr.status_counts['未確認']} 張</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">已採用（含已反映）</div>
        <div class="kpi-value">${wr.adopted_total}</div>
        <div class="kpi-sub">決策採用率 ${wr.adoption_rate}%</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">實測通過並反映</div>
        <div class="kpi-value">${wr.status_counts['已反映']}</div>
        <div class="kpi-sub">落地反映率 ${wr.reflection_rate}%</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">保留 / 跳過</div>
        <div class="kpi-value">${wr.status_counts['保留']} / ${wr.status_counts['跳過']}</div>
        <div class="kpi-sub">討論中 ${wr.status_counts['諮詢']} 張</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">觀察／稽核完成率</div>
        <div class="kpi-value">${invSuccessRate}%</div>
        <div class="kpi-sub">完成 ${inv.completed}・部分 ${inv.partial}・失敗 ${inv.failed}</div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-header">
        <div>
          <h3 class="panel-title">已採用策略：第 7 天／第 14 天模擬盤與實盤追蹤</h3>
          <p class="panel-desc">對照實際執行表現與回測預期，確認策略持續有效、需要降倉或撤回。</p>
        </div>
        <button id="btn-log-weekly" class="btn btn-secondary btn-sm" type="button">寫入本週復盤紀錄</button>
      </div>
      ${
        wr.followups.length === 0
          ? '<div class="empty-state">尚無「採用」或「已反映」的策略進入 7／14 天實測追蹤。請先在「策略待決策」拍板要上模擬盤的版本！</div>'
          : `<div class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>策略卡片</th>
                    <th>狀態</th>
                    <th>上線天數</th>
                    <th>第 7 天實測</th>
                    <th>第 14 天實測</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  ${wr.followups
                    .map(
                      (f) => `
                    <tr>
                      <td><strong>#${String(f.card_no).padStart(3, '0')}</strong> ${escapeHtml(f.title)}</td>
                      <td><span class="pill ${statusPillClass(f.status)}">${escapeHtml(f.status)}</span></td>
                      <td style="font-family:var(--font-mono)">Day ${f.elapsed_days}${f.day14_due ? ' <span class="pill pill-danger">14天到期</span>' : f.day7_due ? ' <span class="pill pill-warn">7天到期</span>' : ''}</td>
                      <td>
                        <select id="wr-f7-st-${f.id}" style="margin-bottom:4px">
                          ${FOLLOWUP_STATUSES.map((s) => `<option value="${s}" ${f.followup_7d_status === s ? 'selected' : ''}>${s}</option>`).join('')}
                        </select>
                        <input id="wr-f7-nt-${f.id}" type="text" value="${escapeHtml(f.followup_7d_note)}" placeholder="第 7 天筆數／R值／滑點..." />
                      </td>
                      <td>
                        <select id="wr-f14-st-${f.id}" style="margin-bottom:4px">
                          ${FOLLOWUP_STATUSES.map((s) => `<option value="${s}" ${f.followup_14d_status === s ? 'selected' : ''}>${s}</option>`).join('')}
                        </select>
                        <input id="wr-f14-nt-${f.id}" type="text" value="${escapeHtml(f.followup_14d_note)}" placeholder="第 14 天穩定度..." />
                      </td>
                      <td>
                        <button class="btn btn-primary btn-sm" data-save-followup="${f.id}" type="button">儲存</button>
                      </td>
                    </tr>`
                    )
                    .join('')}
                </tbody>
              </table>
            </div>`
      }
    </div>

    <div class="detail-grid" style="margin-top:16px">
      <div class="panel">
        <h3 class="panel-title">保留觀察中的策略（待重新確認）</h3>
        <p class="panel-desc" style="margin-bottom:12px">於每週復盤確認是否已達重審條件。</p>
        ${
          wr.deferred_items.length === 0
            ? '<p style="color:var(--ink-muted)">目前無保留項目。</p>'
            : `<ul style="padding-left:18px;margin:0">
                ${wr.deferred_items
                  .map(
                    (d) => `<li style="margin-bottom:8px">
                    <strong>#${String(d.card_no).padStart(3, '0')} ${escapeHtml(d.title)}</strong>（${d.total_score} 分）<br/>
                    <span style="font-size:12.5px;color:var(--warn-fg)">重審時機：${escapeHtml(d.recheck_timing)}</span>・
                    <span style="font-size:12.5px;color:var(--ink-secondary)">理由：${escapeHtml(d.decision_reason)}</span>
                  </li>`
                  )
                  .join('')}
              </ul>`
        }
      </div>

      <div class="panel">
        <h3 class="panel-title">決策理由彙總（用於策略迭代）</h3>
        <p class="panel-desc" style="margin-bottom:12px">任何風控參數、商品清單或執行規則調整須經使用者批准並透過 <code>updatepolicy</code> 升版。</p>
        <h4 style="margin:8px 0 4px;font-size:12.5px;color:var(--priority-fg)">採用理由</h4>
        ${
          wr.adopt_reasons.length === 0
            ? '<p style="font-size:12.5px;color:var(--ink-muted)">尚無紀錄</p>'
            : `<ul style="padding-left:18px;margin:0 0 12px">${wr.adopt_reasons.map((r) => `<li><strong>#${r.card_no}</strong>：${escapeHtml(r.reason)}</li>`).join('')}</ul>`
        }
        <h4 style="margin:8px 0 4px;font-size:12.5px;color:var(--ink-secondary)">跳過理由</h4>
        ${
          wr.skip_reasons.length === 0
            ? '<p style="font-size:12.5px;color:var(--ink-muted)">尚無紀錄</p>'
            : `<ul style="padding-left:18px;margin:0">${wr.skip_reasons.map((r) => `<li><strong>#${r.card_no}</strong>：${escapeHtml(r.reason)}</li>`).join('')}</ul>`
        }
      </div>
    </div>
  `;

  root.querySelectorAll('[data-save-followup]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.saveFollowup);
      const f7s = document.getElementById(`wr-f7-st-${id}`).value;
      const f7n = document.getElementById(`wr-f7-nt-${id}`).value.trim();
      const f14s = document.getElementById(`wr-f14-st-${id}`).value;
      const f14n = document.getElementById(`wr-f14-nt-${id}`).value.trim();
      const ok = await confirmAction({
        title: '再次確認更新第 7／14 天實測追蹤',
        rows: [
          ['第 7 天狀態', `${f7s}${f7n ? `（${f7n}）` : ''}`],
          ['第 14 天狀態', `${f14s}${f14n ? `（${f14n}）` : ''}`],
        ],
        confirmLabel: '確認儲存追蹤',
      });
      if (!ok) return;
      try {
        await callAction('updatecardprogress', {
          card_id: id,
          followup_7d_status: f7s,
          followup_7d_note: f7n,
          followup_14d_status: f14s,
          followup_14d_note: f14n,
        });
        showToast('已更新實測追蹤紀錄', 'success');
        await refreshState();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.getElementById('btn-log-weekly')?.addEventListener('click', async () => {
    const today = todayStr();
    const weekAgo = new Date(Date.now() - 6 * 86400 * 1000).toISOString().slice(0, 10);
    const notes = `每週策略復盤彙總：總策略卡 ${wr.total_cards}、採用(含已反映) ${wr.adopted_total}、保留 ${wr.status_counts['保留']}、跳過 ${wr.status_counts['跳過']}。`;
    const ok = await confirmAction({
      title: '再次確認寫入本週策略復盤紀錄',
      rows: [
        ['復盤期間', `${weekAgo} → ${today}`],
        ['彙總摘要', notes],
      ],
      confirmLabel: '確認寫入復盤',
    });
    if (!ok) return;
    try {
      await callAction('recordinvestigation', {
        run_type: 'weekly',
        period_start: weekAgo,
        period_end: today,
        status: 'completed',
        checked_count: wr.total_cards,
        created_cards_count: 0,
        created_notices_count: 0,
        notes,
      });
      showToast('已將本週復盤寫入觀察日誌', 'success');
      await refreshState();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

// ---------------- Tab 5: 交易方針 (Policy) ----------------

function suggestNextVersion(currentVersion) {
  if (!currentVersion) return 'v1.0';
  const m = String(currentVersion).match(/^v?(\d+)\.(\d+)$/i);
  if (m) return `v${m[1]}.${Number(m[2]) + 1}`;
  return `${currentVersion}.1`;
}

function renderPolicyTab(root) {
  const { current_policy, policy_history, meta } = appState.data;

  if (!current_policy && !appState.policyEditing) {
    root.innerHTML = `
      <div class="empty-state">
        <p><strong>尚未建立交易策略方針</strong></p>
        <p>請先於上方完成初始化，或直接撰寫交易方針。</p>
        <button id="btn-start-policy" class="btn btn-primary" type="button">建立方針 v1.0</button>
      </div>`;
    document.getElementById('btn-start-policy')?.addEventListener('click', () => {
      appState.policyEditing = true;
      renderPolicyTab(root);
    });
    return;
  }

  if (appState.policyEditing) {
    const nextVer = suggestNextVersion(current_policy?.version);
    root.innerHTML = `
      <div class="panel">
        <div class="panel-header">
          <div>
            <h3 class="panel-title">編輯並發布新版本交易方針（updatepolicy）</h3>
            <p class="panel-desc">每次改版都會保留歷代版本紀錄，確保規則演進透明可追溯。</p>
          </div>
          <button id="btn-cancel-policy" class="btn btn-ghost btn-sm" type="button">取消</button>
        </div>
        <form id="form-update-policy">
          <div class="form-grid">
            <div class="field">
              <label for="pol-version">新版本號 <span class="req">*</span></label>
              <input id="pol-version" type="text" value="${escapeHtml(nextVer)}" required />
            </div>
            <div class="field">
              <label for="pol-date">生效日期</label>
              <input id="pol-date" type="date" value="${todayStr()}" required />
            </div>
            <div class="field">
              <label for="pol-daily-cap">每日建卡上限</label>
              <input id="pol-daily-cap" type="number" min="1" max="50" value="${meta.daily_cap}" />
            </div>
            <div class="field">
              <label for="pol-threshold">最低分數門檻</label>
              <input id="pol-threshold" type="number" min="0" max="100" value="${meta.score_threshold}" />
            </div>
            <div class="field">
              <label for="pol-room-name">空間名稱</label>
              <input id="pol-room-name" type="text" value="${escapeHtml(meta.room_name)}" />
            </div>
            <div class="field">
              <label for="pol-room-theme">適用主題</label>
              <input id="pol-room-theme" type="text" value="${escapeHtml(meta.room_theme)}" />
            </div>
          </div>
          <div class="field" style="margin-top:10px">
            <label for="pol-summary">變更摘要（Change Summary）</label>
            <input id="pol-summary" type="text" placeholder="例：拍板 v14 強化版進模擬盤、設定單筆風險 0.5%..." />
          </div>
          <div class="field" style="margin-top:10px">
            <label for="pol-content">交易方針全文（Markdown） <span class="req">*</span></label>
            <textarea id="pol-content" style="min-height:360px;font-family:var(--font-mono);font-size:12.5px" required>${escapeHtml(current_policy?.content || '')}</textarea>
          </div>
          <div style="margin-top:12px;display:flex;gap:8px">
            <button class="btn btn-primary" type="submit">發布新版本方針</button>
            <button id="btn-cancel-policy-2" class="btn btn-secondary" type="button">返回檢視</button>
          </div>
        </form>
      </div>
    `;

    const cancel = () => { appState.policyEditing = false; renderPolicyTab(root); };
    document.getElementById('btn-cancel-policy')?.addEventListener('click', cancel);
    document.getElementById('btn-cancel-policy-2')?.addEventListener('click', cancel);

    document.getElementById('form-update-policy')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const payload = {
        version: document.getElementById('pol-version').value.trim(),
        effective_date: document.getElementById('pol-date').value,
        change_summary: document.getElementById('pol-summary').value.trim(),
        content: document.getElementById('pol-content').value,
        room_name: document.getElementById('pol-room-name').value.trim(),
        room_theme: document.getElementById('pol-room-theme').value.trim(),
        daily_cap: Number(document.getElementById('pol-daily-cap').value) || 5,
        score_threshold: Number(document.getElementById('pol-threshold').value) || 60,
      };
      const ok = await confirmAction({
        title: `再次確認發布交易方針 ${payload.version}`,
        rows: [
          ['新版本號', payload.version],
          ['生效日期', payload.effective_date],
          ['空間名稱', payload.room_name],
          ['每日上限 / 門檻', `${payload.daily_cap} 張 / ${payload.score_threshold} 分`],
          ['變更摘要', payload.change_summary || '（未填寫）'],
        ],
        confirmLabel: `確認發布 ${payload.version}`,
      });
      if (!ok) return;
      try {
        await callAction('updatepolicy', payload);
        appState.policyEditing = false;
        showToast('交易方針新版本已發布', 'success');
        await refreshState();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
    return;
  }

  root.innerHTML = `
    <div class="panel">
      <div class="panel-header">
        <div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <h3 class="panel-title">現行交易方針 ${escapeHtml(current_policy.version)}</h3>
            <span class="pill pill-info">生效日 ${escapeHtml(current_policy.effective_date)}</span>
            <span class="pill pill-neutral">每日上限 ${meta.daily_cap} 張</span>
            <span class="pill pill-neutral">門檻 ${meta.score_threshold} 分</span>
          </div>
          ${current_policy.change_summary ? `<p class="panel-desc">本次變更：${escapeHtml(current_policy.change_summary)}</p>` : ''}
        </div>
        <button id="btn-edit-policy" class="btn btn-primary btn-sm" type="button">編輯並發布新版本</button>
      </div>
      <div class="markdown-body">${renderSafeMarkdown(current_policy.content)}</div>
    </div>

    <div class="panel" style="margin-top:16px">
      <h3 class="panel-title" style="margin-bottom:10px">方針改版紀錄（共 ${policy_history.length} 版）</h3>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>版本</th>
              <th>生效日</th>
              <th>變更摘要</th>
              <th>建立時間</th>
              <th>檢視</th>
            </tr>
          </thead>
          <tbody>
            ${policy_history
              .map(
                (p) => `
              <tr>
                <td><strong>${escapeHtml(p.version)}</strong> ${p.is_current ? '<span class="pill pill-priority">現行</span>' : ''}</td>
                <td style="font-family:var(--font-mono)">${escapeHtml(p.effective_date)}</td>
                <td>${escapeHtml(p.change_summary || '—')}</td>
                <td style="color:var(--ink-muted)">${formatDateTime(p.created_at)}</td>
                <td><button class="btn btn-ghost btn-sm" data-view-policy="${p.id}" type="button">檢視全文</button></td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  document.getElementById('btn-edit-policy')?.addEventListener('click', () => {
    appState.policyEditing = true;
    renderPolicyTab(root);
  });

  root.querySelectorAll('[data-view-policy]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pid = Number(btn.dataset.viewPolicy);
      const target = policy_history.find((p) => p.id === pid);
      if (!target) return;
      openModal(
        `交易方針歷史版本：${target.version}（${target.effective_date}）`,
        `<div class="markdown-body">${renderSafeMarkdown(target.content)}</div>`
      );
    });
  });
}

// ---------------- Modals ----------------

function openModal(title, html) {
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = html;
  document.getElementById('modal-root').classList.remove('hidden');
}

function closeModal() {
  document.getElementById('modal-root').classList.add('hidden');
}

function openAuthModal() {
  const currentKey = getApiKey();
  const currentBase = getApiBase();
  openModal(
    '連線與 API Key 設定',
    `
    <p class="panel-desc" style="margin-bottom:14px">
      請填入您在 Cloudflare 設定的 <code>ADMIN_API_KEY</code> 以解鎖策略決策、新增卡片與紀錄編輯（僅儲存於本機瀏覽器 <code>localStorage</code>）。
    </p>
    <form id="form-auth">
      <div class="field">
        <label for="input-api-key">ADMIN_API_KEY</label>
        <input id="input-api-key" type="password" value="${escapeHtml(currentKey)}" placeholder="輸入管理員 API Key" />
      </div>
      <div class="field" style="margin-top:12px">
        <label for="input-api-base">遠端 API Base URL（選填，預設使用目前同源網域）</label>
        <input id="input-api-base" type="url" value="${escapeHtml(currentBase)}" placeholder="留空表示同源" />
      </div>
      <div style="margin-top:16px;display:flex;gap:8px;justify-content:flex-end">
        <button id="btn-clear-auth" class="btn btn-ghost" type="button">清除設定</button>
        <button class="btn btn-primary" type="submit">儲存並重新連線</button>
      </div>
    </form>
  `
  );

  document.getElementById('btn-clear-auth')?.addEventListener('click', async () => {
    localStorage.removeItem(STORAGE_API_KEY);
    localStorage.removeItem(STORAGE_API_BASE);
    closeModal();
    showToast('已清除 API 設定', 'success');
    await refreshState();
  });

  document.getElementById('form-auth')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const key = document.getElementById('input-api-key').value.trim();
    const base = document.getElementById('input-api-base').value.trim();
    if (key) localStorage.setItem(STORAGE_API_KEY, key);
    else localStorage.removeItem(STORAGE_API_KEY);
    if (base) localStorage.setItem(STORAGE_API_BASE, base);
    else localStorage.removeItem(STORAGE_API_BASE);
    closeModal();
    showToast('API Key 已儲存', 'success');
    await refreshState();
  });
}

function openApiGuideModal() {
  const origin = getApiBase() || window.location.origin;
  const audit = appState.data?.recent_audit || [];
  const sampleBody = JSON.stringify({
    run_type: 'daily',
    period_start: todayStr(),
    period_end: todayStr(),
    status: 'completed',
    checked_count: 3,
    created_cards_count: 0,
    created_notices_count: 0,
    notes: 'MGC/SIL/MNQ 每日盤面巡檢完成',
  });
  const curlInv = `curl -s -X POST "${origin}/api/actions/recordinvestigation" -H "Content-Type: application/json" -H "Authorization: Bearer YOUR_API_KEY" -d ${JSON.stringify(sampleBody)}`;

  openModal(
    'Actions API 與回測／排程整合指南',
    `
    <p class="panel-desc" style="margin-bottom:12px">
      回測腳本、盤面監控或每日排程皆可透過 Actions API 寫入新策略卡、風控通知或每日觀察日誌。
    </p>
    <h4>1. 讀取目前策略清單與觀察進度</h4>
    <pre class="code-block">curl -s "${escapeHtml(origin)}/api/actions/listcardsforagent"</pre>

    <h4>2. 寫入每日盤面觀察日誌（recordinvestigation）</h4>
    <pre class="code-block">${escapeHtml(curlInv)}</pre>

    <h4>最近 Action 稽核紀錄</h4>
    ${
      audit.length === 0
        ? '<p style="color:var(--ink-muted)">尚無紀錄</p>'
        : `<ul style="padding-left:18px;font-size:12.5px">
            ${audit.slice(0, 10).map((a) => `<li><code>${escapeHtml(a.action_name)}</code> — ${escapeHtml(a.summary)} <span style="color:var(--ink-muted)">(${formatDateTime(a.created_at)})</span></li>`).join('')}
          </ul>`
    }
  `
  );
}

function openIngestCardModal() {
  const threshold = appState.data?.meta?.score_threshold ?? 60;
  openModal(
    '新增交易策略／升級提案卡（ingestcards）',
    `
    <form id="form-ingest-card">
      <div class="form-grid">
        <div class="field" style="grid-column:1 / -1">
          <label for="ic-title">策略名稱／升級提案標題 <span class="req">*</span></label>
          <input id="ic-title" type="text" required placeholder="例：v14 折衷進場版（50%市價 + 50%中價限價）" />
        </div>
        <div class="field">
          <label for="ic-category">策略分類</label>
          <input id="ic-category" type="text" value="微期貨雙引擎" />
        </div>
        <div class="field">
          <label for="ic-report-date">紀錄日期</label>
          <input id="ic-report-date" type="date" value="${todayStr()}" required />
        </div>
      </div>

      <h4 style="margin:14px 0 8px">五維策略評分拆解（滿分 100）</h4>
      <div class="form-grid">
        <div class="field">
          <label for="ic-goal">邏輯與統計優勢 (0–30)</label>
          <input id="ic-goal" type="number" min="0" max="30" value="24" class="ic-score-input" />
        </div>
        <div class="field">
          <label for="ic-time">報撤比與風控 (0–20)</label>
          <input id="ic-time" type="number" min="0" max="20" value="16" class="ic-score-input" />
        </div>
        <div class="field">
          <label for="ic-quality">盲測與壓測穩健 (0–20)</label>
          <input id="ic-quality" type="number" min="0" max="20" value="16" class="ic-score-input" />
        </div>
        <div class="field">
          <label for="ic-ease">實盤執行可行性 (0–15)</label>
          <input id="ic-ease" type="number" min="0" max="15" value="12" class="ic-score-input" />
        </div>
        <div class="field">
          <label for="ic-freq">訊號頻率與分散 (0–15)</label>
          <input id="ic-freq" type="number" min="0" max="15" value="12" class="ic-score-input" />
        </div>
      </div>

      <div class="checkbox-row" style="margin-top:12px">
        <label class="checkbox-item"><input id="ic-no-steps" type="checkbox" class="ic-score-input" /> 缺乏明確進出場與回測步驟（上限 59 分）</label>
        <label class="checkbox-item"><input id="ic-spec-unknown" type="checkbox" class="ic-score-input" /> 實盤成交／排隊相容性待驗證（上限 69 分）</label>
        <label class="checkbox-item"><input id="ic-cost-perm" type="checkbox" class="ic-score-input" /> 需新券商 API 權限或額外費用（執行可行性上限 5 分）</label>
        <label class="checkbox-item"><input id="ic-promo" type="checkbox" class="ic-score-input" /> 與現有版本幾乎重複或無依據</label>
      </div>

      <div class="score-preview-bar" id="ic-score-preview"></div>

      <div class="field" style="margin-bottom:10px">
        <label>影響層面</label>
        <div class="checkbox-row">
          ${TARGET_LOCATIONS.map((loc) => `<label class="checkbox-item"><input type="checkbox" name="ic-loc" value="${loc}" /> ${loc}</label>`).join('')}
        </div>
      </div>

      <div class="form-grid">
        <div class="field">
          <label for="ic-basis">核心績效與數據依據</label>
          <textarea id="ic-basis" placeholder="含成本總 R、MDD、報撤比、盲測期與雙倍滑價結果..."></textarea>
        </div>
        <div class="field">
          <label for="ic-current">對照基準 / 原版做法</label>
          <textarea id="ic-current" placeholder="原本策略或參數表現..."></textarea>
        </div>
        <div class="field">
          <label for="ic-change">規則細節與預期變化</label>
          <textarea id="ic-change" placeholder="具體進出場、時間過濾、停損止盈與倉位規則..."></textarea>
        </div>
        <div class="field">
          <label for="ic-pros">策略優勢</label>
          <textarea id="ic-pros"></textarea>
        </div>
        <div class="field">
          <label for="ic-cons">風險與盲點</label>
          <textarea id="ic-cons"></textarea>
        </div>
        <div class="field">
          <label for="ic-unread">特別風險／未驗證註記</label>
          <textarea id="ic-unread"></textarea>
        </div>
      </div>

      <h4 style="margin:14px 0 8px">版本與回測資訊（留空自動標為「不明」）</h4>
      <div class="form-grid">
        <div class="field">
          <label for="ic-author">版本／來源報告</label>
          <input id="ic-author" type="text" placeholder="例：v14 定版報告" />
        </div>
        <div class="field">
          <label for="ic-pub">回測期間</label>
          <input id="ic-pub" type="text" placeholder="例：2016–2026（11年）" />
        </div>
        <div class="field">
          <label for="ic-url">報告／檔案連結（選填）</label>
          <input id="ic-url" type="url" placeholder="https://..." />
        </div>
        <div class="field">
          <label for="ic-post-id">唯一策略代碼（用於去重）</label>
          <input id="ic-post-id" type="text" placeholder="例：v14-hybrid-mid" />
        </div>
        <div class="field">
          <label for="ic-likes">關鍵指標 A（如總 R / 筆數）</label>
          <input id="ic-likes" type="text" placeholder="例：+213.06R / 771筆" />
        </div>
        <div class="field">
          <label for="ic-bookmarks">關鍵指標 B（如 MDD / 報撤比）</label>
          <input id="ic-bookmarks" type="text" placeholder="例：MDD 28.66R / 報撤比 7.43" />
        </div>
        <div class="field">
          <label for="ic-vstatus">稽核狀態</label>
          <input id="ic-vstatus" type="text" value="因果稽核 0 誤差" />
        </div>
        <div class="field">
          <label for="ic-vmethod">驗證方法</label>
          <input id="ic-vmethod" type="text" placeholder="例：IS+OOS 盲測 + 2x 滑價 + 蒙地卡羅" />
        </div>
      </div>

      <div style="margin-top:14px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px">
        <label class="checkbox-item">
          <input id="ic-manual" type="checkbox" class="ic-score-input" />
          <strong>啟用 manual 旗標</strong>（手動加卡，繞過每日上限與門檻）
        </label>
        <button class="btn btn-primary" type="submit">送出建立策略卡</button>
      </div>
    </form>
  `
  );

  const updatePreview = () => {
    const goal = Math.max(0, Math.min(30, Number(document.getElementById('ic-goal').value) || 0));
    const time = Math.max(0, Math.min(20, Number(document.getElementById('ic-time').value) || 0));
    const quality = Math.max(0, Math.min(20, Number(document.getElementById('ic-quality').value) || 0));
    let ease = Math.max(0, Math.min(15, Number(document.getElementById('ic-ease').value) || 0));
    const freq = Math.max(0, Math.min(15, Number(document.getElementById('ic-freq').value) || 0));
    const noSteps = document.getElementById('ic-no-steps').checked;
    const specUnknown = document.getElementById('ic-spec-unknown').checked;
    const costPerm = document.getElementById('ic-cost-perm').checked;
    const promo = document.getElementById('ic-promo').checked;
    const manual = document.getElementById('ic-manual').checked;

    const notes = [];
    if (costPerm && ease > 5) { ease = 5; notes.push('執行可行性上限 5 分'); }
    let total = goal + time + quality + ease + freq;
    if (noSteps && total > 59) { total = 59; notes.push('缺具體步驟上限 59 分'); }
    if (specUnknown && total > 69) { total = 69; notes.push('實盤相容待驗證上限 69 分'); }

    let badge = '';
    if (promo && !manual) badge = '<span class="pill pill-danger">將被拒絕（重複／無依據）</span>';
    else if (total < threshold && !manual) badge = `<span class="pill pill-danger">低於門檻 ${threshold} 分</span>`;
    else if (total >= 80) badge = '<span class="pill pill-priority">80–100 優先策略</span>';
    else if (total >= threshold) badge = '<span class="pill pill-candidate">60–79 觀察討論</span>';
    else badge = '<span class="pill pill-warn">manual 手動建卡</span>';

    document.getElementById('ic-score-preview').innerHTML = `
      <div><strong>試算總分：${total} / 100</strong> ${notes.length ? `<span style="font-size:12px;color:var(--warn-fg);margin-left:6px">(${notes.join('；')})</span>` : ''}</div>
      <div>${badge}</div>
    `;
  };

  document.querySelectorAll('.ic-score-input').forEach((el) => {
    el.addEventListener('input', updatePreview);
    el.addEventListener('change', updatePreview);
  });
  updatePreview();

  document.getElementById('form-ingest-card')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const locs = Array.from(document.querySelectorAll('input[name="ic-loc"]:checked')).map((el) => el.value);
    const manual = document.getElementById('ic-manual').checked;
    const cardPayload = {
      title: document.getElementById('ic-title').value.trim(),
      category: document.getElementById('ic-category').value.trim(),
      report_date: document.getElementById('ic-report-date').value,
      score_goal_alignment: Number(document.getElementById('ic-goal').value) || 0,
      score_time_saving: Number(document.getElementById('ic-time').value) || 0,
      score_quality_gain: Number(document.getElementById('ic-quality').value) || 0,
      score_adoption_ease: Number(document.getElementById('ic-ease').value) || 0,
      score_usage_frequency: Number(document.getElementById('ic-freq').value) || 0,
      has_concrete_steps: !document.getElementById('ic-no-steps').checked,
      spec_compatibility: document.getElementById('ic-spec-unknown').checked ? 'unknown' : 'confirmed',
      requires_cost_or_permission: document.getElementById('ic-cost-perm').checked,
      is_promo_or_duplicate: document.getElementById('ic-promo').checked,
      target_locations: locs,
      recommendation_basis: document.getElementById('ic-basis').value.trim(),
      current_practice: document.getElementById('ic-current').value.trim(),
      expected_change: document.getElementById('ic-change').value.trim(),
      pros: document.getElementById('ic-pros').value.trim(),
      cons: document.getElementById('ic-cons').value.trim(),
      source_unread_note: document.getElementById('ic-unread').value.trim(),
      source_author: document.getElementById('ic-author').value.trim(),
      source_published_at: document.getElementById('ic-pub').value.trim(),
      source_url: document.getElementById('ic-url').value.trim(),
      source_post_id: document.getElementById('ic-post-id').value.trim(),
      source_likes: document.getElementById('ic-likes').value.trim(),
      source_bookmarks: document.getElementById('ic-bookmarks').value.trim(),
      verification_status: document.getElementById('ic-vstatus').value.trim(),
      verification_method: document.getElementById('ic-vmethod').value.trim(),
    };

    const ok = await confirmAction({
      title: '再次確認新增策略卡',
      rows: [
        ['策略標題', cardPayload.title],
        ['分類 / 紀錄日', `${cardPayload.category} / ${cardPayload.report_date}`],
        ['影響層面', locs.length ? locs.join('、') : '（未勾選）'],
        ['策略代碼', cardPayload.source_post_id || '（未填）'],
        ['手動覆寫 (manual)', manual ? '是（繞過每日上限與門檻）' : '否（套用系統強制規則）'],
      ],
      confirmLabel: '確認新增策略卡',
    });
    if (!ok) return;

    try {
      const res = await callAction('ingestcards', { manual, cards: [cardPayload] });
      if (res.inserted.length > 0) {
        closeModal();
        appState.activeTab = 'cards';
        appState.cardFilterStatus = '未確認';
        showToast(`策略卡建立成功：#${res.inserted[0].card_no}（${res.inserted[0].total_score} 分）`, 'success');
        await refreshState();
      } else if (res.rejected.length > 0) {
        showToast(`未建卡：${res.rejected[0].reason}`, 'error');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

// ---------------- Bootstrap ----------------

function init() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.activeTab = btn.dataset.tab;
      appState.policyEditing = false;
      renderActiveTab();
    });
  });

  document.getElementById('btn-auth').addEventListener('click', openAuthModal);
  document.getElementById('btn-api-guide').addEventListener('click', openApiGuideModal);
  document.getElementById('btn-new-card').addEventListener('click', openIngestCardModal);
  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal-root').addEventListener('click', (e) => {
    if (e.target.id === 'modal-root') closeModal();
  });

  refreshState();
}

init();
