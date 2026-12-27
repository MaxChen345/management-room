// Management Room Frontend — Zero-dependency SPA talking strictly to Actions API.

const STORAGE_API_KEY = 'management_room_api_key';
const STORAGE_API_BASE = 'management_room_api_base';

const STATUS_OPTIONS = ['未確認', '採用', '諮詢', '保留', '跳過', '已反映'];
const NOTICE_TYPES = ['功能廢止', '價格變更', '故障', '安全', '調查失敗'];
const FOLLOWUP_STATUSES = ['待追蹤', '有效', '部分有效', '無效', '已撤回', '無法確認'];
const TARGET_LOCATIONS = ['記憶', '技能', '排程', '操作流程'];

const CAP_LABELS = {
  cost_or_permission_ease_cap_5: '需費用/新權限：導入難易度上限 5 分',
  cost_or_permission_flagged: '需費用/新權限',
  no_concrete_steps_cap_59: '無具體步驟：總分上限 59 分',
  no_concrete_steps_flagged: '無具體步驟',
  spec_unknown_cap_69: '規格相容不明：總分上限 69 分',
  spec_unknown_flagged: '規格相容不明',
  manual_flag: '手動建卡 (manual)',
};

const appState = {
  activeTab: 'cards',
  cardFilterStatus: '未確認',
  cardFilterTier: 'all',
  cardSearch: '',
  health: null,
  data: null,
  policyEditing: false,
  selectedDecisions: {}, // card_id -> decision choice in UI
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

/**
 * Minimal XSS-safe Markdown renderer for Policy view.
 */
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
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
      out.push('<hr />');
      continue;
    }

    const hMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
      const level = hMatch[1].length;
      out.push(`<h${level}>${formatInline(hMatch[2])}</h${level}>`);
      continue;
    }

    if (line.startsWith('> ')) {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
      out.push(`<blockquote>${formatInline(line.slice(2))}</blockquote>`);
      continue;
    }

    const liMatch = line.match(/^[-*]\s+(.+)$/) || line.match(/^\d+\.\s+(.+)$/);
    if (liMatch) {
      if (!inList) {
        out.push('<ul>');
        inList = true;
      }
      out.push(`<li>${formatInline(liMatch[1])}</li>`);
      continue;
    }

    if (line.trim() === '') {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
      continue;
    }

    if (inList) {
      out.push('</ul>');
      inList = false;
    }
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
  setTimeout(() => {
    el.remove();
  }, 4200);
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
    const [health, state] = await Promise.all([
      apiFetch('/api/health').catch(() => null),
      callAction('getstate', {}, 'GET'),
    ]);
    appState.health = health;
    appState.data = state;

    // Default to showing all cards if there are no pending cards yet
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
          <h3>需要管理員 API Key 才能存取此空間</h3>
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
      d.meta.last_completed_period_end || '尚未完成首次調查';

    document.getElementById('badge-cards').textContent = String(d.stats.pending_decision_cards);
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
    <h2>步驟一：初始化您的管理空間（Seed）</h2>
    <p class="panel-desc">
      依建置流程原則「先定方針，再建空間與排程」。請先設定此空間的主題名稱與評分上限規則，系統將透過 <code>seedinitialstate</code> 寫入方針 v1.0 與基準調查紀錄。
    </p>
    <div class="seed-grid">
      <div class="field">
        <label for="seed-room-name">空間名稱</label>
        <input id="seed-room-name" type="text" value="${escapeHtml(d.meta.room_name)}" />
      </div>
      <div class="field">
        <label for="seed-room-theme">適用主題</label>
        <input id="seed-room-theme" type="text" value="${escapeHtml(d.meta.room_theme)}" placeholder="例：AI 工作流更新、市場數據、內容手法庫" />
      </div>
      <div class="field">
        <label for="seed-daily-cap">每日建卡上限</label>
        <input id="seed-daily-cap" type="number" min="1" max="50" value="${d.meta.daily_cap}" />
      </div>
      <div class="field">
        <label for="seed-threshold">建卡最低分數門檻</label>
        <input id="seed-threshold" type="number" min="0" max="100" value="${d.meta.score_threshold}" />
      </div>
    </div>
    <div class="seed-actions">
      <button id="btn-seed-clean" class="btn btn-primary" type="button">
        空白模板初始化（方針 v1.0 ＋ 首筆紀錄）
      </button>
      <button id="btn-seed-demo" class="btn btn-secondary" type="button">
        含示範資料初始化（附範例候選卡與通知，方便體驗）
      </button>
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
      showToast(includeSamples ? '初始化完成（已寫入方針 v1.0 與示範資料）' : '空白模板初始化完成（方針 v1.0 已建立）', 'success');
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
    case 'cards':
      renderCardsTab(root);
      break;
    case 'notices':
      renderNoticesTab(root);
      break;
    case 'investigations':
      renderInvestigationsTab(root);
      break;
    case 'review':
      renderReviewTab(root);
      break;
    case 'policy':
      renderPolicyTab(root);
      break;
  }
}

// ---------------- Tab 1: 待決策 (Cards) ----------------

function statusPillClass(status) {
  switch (status) {
    case '已反映':
      return 'pill-priority';
    case '採用':
      return 'pill-info';
    case '諮詢':
      return 'pill-candidate';
    case '保留':
      return 'pill-warn';
    case '跳過':
      return 'pill-neutral';
    default:
      return 'pill-warn';
  }
}

function cardBorderClass(status) {
  switch (status) {
    case '已反映':
      return 'status-reflected';
    case '採用':
      return 'status-adopted';
    case '保留':
      return 'status-deferred';
    case '跳過':
      return 'status-skipped';
    default:
      return 'status-pending';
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
          <option value="all" ${appState.cardFilterTier === 'all' ? 'selected' : ''}>全部分級</option>
          <option value="priority" ${appState.cardFilterTier === 'priority' ? 'selected' : ''}>80–100 優先提案</option>
          <option value="candidate" ${appState.cardFilterTier === 'candidate' ? 'selected' : ''}>60–79 討論候選</option>
          <option value="manual" ${appState.cardFilterTier === 'manual' ? 'selected' : ''}>手動補卡</option>
        </select>
        <input id="filter-search" type="text" placeholder="搜尋編號、標題、分類、作者..." value="${escapeHtml(appState.cardSearch)}" style="width:220px" />
      </div>
    </div>

    ${
      filtered.length === 0
        ? `<div class="empty-state">
            <p><strong>目前篩選條件下沒有候選卡</strong></p>
            <p>規則：每日上限 ${meta.daily_cap} 張、最低門檻 ${meta.score_threshold} 分，重複貼文會自動拒絕。</p>
            <button id="btn-empty-add-card" class="btn btn-primary" type="button">+ 手動新增候選卡</button>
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

  // Bind card actions
  for (const card of filtered) {
    bindCardHandlers(card);
  }
}

function renderCardHtml(c) {
  const tierLabel =
    c.score_tier === 'priority' ? '優先提案 (80–100)' : c.score_tier === 'candidate' ? '討論候選 (60–79)' : '手動建卡';
  const tierClass = c.score_tier === 'priority' ? 'pill-priority' : c.score_tier === 'candidate' ? 'pill-candidate' : 'pill-warn';
  const url = safeExternalUrl(c.source.url);
  const currentChoice = appState.selectedDecisions[c.id] || (c.status === '已反映' ? '採用' : c.status);

  const capPills = (c.cap_flags || [])
    .map((flag) => `<span class="pill pill-warn">${escapeHtml(CAP_LABELS[flag] || flag)}</span>`)
    .join('');

  const locPills = (c.target_locations || [])
    .map((loc) => `<span class="pill pill-neutral">修改：${escapeHtml(loc)}</span>`)
    .join('');

  const dims = [
    ['目標一致', c.scores.goal_alignment, 30],
    ['縮短時間', c.scores.time_saving, 20],
    ['提高品質', c.scores.quality_gain, 20],
    ['導入難易度', c.scores.adoption_ease, 15],
    ['使用頻率', c.scores.usage_frequency, 15],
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
            <span class="pill pill-neutral">報告日 ${escapeHtml(c.report_date)}</span>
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
            <h4>推薦依據</h4>
            <p>${escapeHtml(c.recommendation_basis || '—')}</p>
          </div>
          <div class="detail-block">
            <h4>目前做法</h4>
            <p>${escapeHtml(c.current_practice || '—')}</p>
          </div>
          <div class="detail-block">
            <h4>採用後變化</h4>
            <p>${escapeHtml(c.expected_change || '—')}</p>
          </div>
          <div class="detail-block">
            <h4>好處 / 缺點</h4>
            <p><strong>好處：</strong>${escapeHtml(c.pros || '—')}\n<strong>缺點：</strong>${escapeHtml(c.cons || '—')}</p>
          </div>
        </div>

        <div class="source-strip">
          <span><strong>作者：</strong>${escapeHtml(c.source.author)}</span>
          <span><strong>發布時間：</strong>${escapeHtml(c.source.published_at)}</span>
          <span><strong>貼文 ID：</strong>${escapeHtml(c.source.post_id || '不明')}</span>
          <span><strong>按讚：</strong>${escapeHtml(c.source.likes)}</span>
          <span><strong>書籤：</strong>${escapeHtml(c.source.bookmarks)}</span>
          <span><strong>驗證狀態：</strong>${escapeHtml(c.verification_status)}</span>
          ${c.verification_method ? `<span><strong>確認方法：</strong>${escapeHtml(c.verification_method)}</span>` : ''}
          ${url ? `<span><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">開啟原帖連結 ↗</a></span>` : ''}
          ${c.source.unread_note ? `<span style="color:var(--warn-fg)"><strong>未讀／補充註記：</strong>${escapeHtml(c.source.unread_note)}</span>` : ''}
        </div>

        <!-- Decision Controls -->
        <div class="decision-box">
          <h4>使用者決策（decidecard）${c.decided_at ? `<span style="font-weight:400;color:var(--ink-muted);margin-left:8px">上次決策：${formatDateTime(c.decided_at)}</span>` : ''}</h4>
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
              <input id="reason-${c.id}" type="text" value="${escapeHtml(c.decision_reason)}" placeholder="說明為何採用、保留或跳過..." />
            </div>
            <div class="field ${currentChoice === '保留' ? '' : 'hidden'}" id="recheck-wrap-${c.id}">
              <label for="recheck-${c.id}">保留的重新確認時機 <span class="req">（保留必填）</span></label>
              <input id="recheck-${c.id}" type="text" value="${escapeHtml(c.recheck_timing)}" placeholder="例：下週回顧 / 2027-01-15 / 等新版本釋出" />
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
          <h4>步驟七：採用後流程、驗證與第 7／14 天追蹤（updatecardprogress）</h4>
          <div class="callout info">
            <strong>反映規則：</strong>修改前先說明差異與復原步驟；修改後<strong>必須實際運行一次並填寫驗證結果</strong>，系統才會允許標記「已反映」。若無法確認請寫明原因並維持「採用」。
          </div>
          <div class="form-grid">
            <div class="field">
              <label for="mod-plan-${c.id}">修改位置與前後差異</label>
              <textarea id="mod-plan-${c.id}" placeholder="記錄實際改動檔案／技能／排程與前後差異...">${escapeHtml(c.modification_plan)}</textarea>
            </div>
            <div class="field">
              <label for="rollback-${c.id}">修改前狀態與復原步驟</label>
              <textarea id="rollback-${c.id}" placeholder="保存修改前狀態與回退指令／步驟...">${escapeHtml(c.rollback_plan)}</textarea>
            </div>
          </div>
          <div class="field" style="margin-top:10px">
            <label for="verify-${c.id}">採用後實際運行驗證結果 <span class="req">（標記「已反映」必填）</span></label>
            <textarea id="verify-${c.id}" placeholder="描述實際執行後的觀察與驗證結果；若無法確認請誠實寫明原因...">${escapeHtml(c.post_adoption_verification)}</textarea>
          </div>
          <div class="form-grid" style="margin-top:10px">
            <div class="field">
              <label for="f7-status-${c.id}">採用後第 7 天追蹤狀態</label>
              <select id="f7-status-${c.id}">
                ${FOLLOWUP_STATUSES.map((s) => `<option value="${s}" ${c.followup_7d_status === s ? 'selected' : ''}>${s}</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label for="f7-note-${c.id}">第 7 天追蹤備註</label>
              <input id="f7-note-${c.id}" type="text" value="${escapeHtml(c.followup_7d_note)}" placeholder="記錄第 7 天實際成效..." />
            </div>
            <div class="field">
              <label for="f14-status-${c.id}">採用後第 14 天追蹤狀態</label>
              <select id="f14-status-${c.id}">
                ${FOLLOWUP_STATUSES.map((s) => `<option value="${s}" ${c.followup_14d_status === s ? 'selected' : ''}>${s}</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label for="f14-note-${c.id}">第 14 天追蹤備註</label>
              <input id="f14-note-${c.id}" type="text" value="${escapeHtml(c.followup_14d_note)}" placeholder="記錄第 14 天穩定度..." />
            </div>
          </div>
          <div class="card-footer-row">
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button class="btn btn-secondary btn-sm" id="save-progress-${c.id}" type="button">儲存驗證與追蹤紀錄</button>
              <button class="btn btn-success btn-sm" id="mark-reflected-${c.id}" type="button">
                ${c.status === '已反映' ? '已標記「已反映」（更新紀錄）' : '驗證通過 → 標記「已反映」'}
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
    try {
      await callAction('decidecard', {
        card_id: card.id,
        decision,
        decision_reason: reason,
        recheck_timing: recheckTiming,
      });
      showToast(`卡片 #${card.card_no} 已更新為「${decision}」`, 'success');
      await refreshState();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById(`delete-card-${card.id}`)?.addEventListener('click', async () => {
    if (!confirm(`確定要刪除誤建卡片 #${card.card_no}「${card.title}」嗎？此動作無法復原。`)) return;
    try {
      await callAction('deletecard', { card_id: card.id });
      showToast(`已刪除卡片 #${card.card_no}`, 'success');
      await refreshState();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  const saveProgress = async (markReflected) => {
    try {
      await callAction('updatecardprogress', {
        card_id: card.id,
        mark_reflected: markReflected,
        modification_plan: document.getElementById(`mod-plan-${card.id}`)?.value || '',
        rollback_plan: document.getElementById(`rollback-${card.id}`)?.value || '',
        post_adoption_verification: document.getElementById(`verify-${card.id}`)?.value || '',
        followup_7d_status: document.getElementById(`f7-status-${card.id}`)?.value || '待追蹤',
        followup_7d_note: document.getElementById(`f7-note-${card.id}`)?.value || '',
        followup_14d_status: document.getElementById(`f14-status-${card.id}`)?.value || '待追蹤',
        followup_14d_note: document.getElementById(`f14-note-${card.id}`)?.value || '',
      });
      showToast(
        markReflected ? `卡片 #${card.card_no} 驗證完成並標記為「已反映」` : `已儲存卡片 #${card.card_no} 驗證與追蹤紀錄`,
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

// ---------------- Tab 2: 重要通知 (Notices) ----------------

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
          <h3 class="panel-title">新增重要通知（addnotice）</h3>
          <p class="panel-desc">僅記錄影響運作的關鍵事件：功能廢止、價格變更、故障、安全、調查失敗。未確認通知將置頂顯示。</p>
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
            <input id="notice-title" type="text" placeholder="簡短摘要事件..." />
          </div>
          <div class="field">
            <label for="notice-url">相關連結（選填）</label>
            <input id="notice-url" type="url" placeholder="https://..." />
          </div>
        </div>
        <div class="field" style="margin-top:10px">
          <label for="notice-content">內容 <span class="req">*</span></label>
          <textarea id="notice-content" required placeholder="誠實記錄事件經過、影響範圍或錯誤代碼（例如 HTTP 403）..."></textarea>
        </div>
        <div style="margin-top:10px">
          <button class="btn btn-primary btn-sm" type="submit">發布重要通知</button>
        </div>
      </form>
    </div>

    <div style="margin-top:18px;display:flex;flex-direction:column;gap:12px">
      ${
        notices.length === 0
          ? '<div class="empty-state">目前沒有任何重要通知。無異常時不打擾使用者。</div>'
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
                          <input id="ack-note-${n.id}" type="text" placeholder="選填處理備註..." />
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
    try {
      await callAction('addnotice', {
        type: document.getElementById('notice-type').value,
        title: document.getElementById('notice-title').value.trim(),
        related_url: document.getElementById('notice-url').value.trim(),
        content: document.getElementById('notice-content').value.trim(),
      });
      showToast('已新增重要通知', 'success');
      await refreshState();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  root.querySelectorAll('[data-ack-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.ackId);
      const note = document.getElementById(`ack-note-${id}`)?.value.trim() || '';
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

// ---------------- Tab 3: 調查日誌 (Investigations) ----------------

function renderInvestigationsTab(root) {
  const { investigations, meta } = appState.data;
  const today = todayStr();

  root.innerHTML = `
    <div class="callout info">
      <strong>目前對象期間進度：</strong><code>${escapeHtml(meta.last_completed_period_end || '尚未推進')}</code>
      — 核心原則：失敗照實記錄，不假裝查過；<strong>只有狀態為 <code>completed</code> 時對象期間才會推進</strong>，<code>partial</code> 或 <code>failed</code> 絕不推進期間。
    </div>

    <div class="panel">
      <div class="panel-header">
        <div>
          <h3 class="panel-title">記錄調查或週回顧（recordinvestigation）</h3>
        </div>
      </div>
      <form id="form-record-inv">
        <div class="form-grid">
          <div class="field">
            <label for="inv-type">執行類型</label>
            <select id="inv-type">
              <option value="daily">daily（每日調查）</option>
              <option value="weekly">weekly（每週回顧）</option>
              <option value="manual">manual（手動補查）</option>
            </select>
          </div>
          <div class="field">
            <label for="inv-start">對象期間起</label>
            <input id="inv-start" type="date" value="${escapeHtml(meta.last_completed_period_end || today)}" required />
          </div>
          <div class="field">
            <label for="inv-end">對象期間迄</label>
            <input id="inv-end" type="date" value="${today}" required />
          </div>
          <div class="field">
            <label for="inv-status">調查狀態</label>
            <select id="inv-status">
              <option value="completed">completed（正常完成 → 推進期間）</option>
              <option value="partial">partial（部分完成 → 不推進期間）</option>
              <option value="failed">failed（失敗／風控擋住 → 不推進期間）</option>
            </select>
          </div>
          <div class="field">
            <label for="inv-checked">實際確認數</label>
            <input id="inv-checked" type="number" min="0" value="0" />
          </div>
          <div class="field">
            <label for="inv-cards">建卡數</label>
            <input id="inv-cards" type="number" min="0" value="0" />
          </div>
          <div class="field">
            <label for="inv-notices">通知數</label>
            <input id="inv-notices" type="number" min="0" value="0" />
          </div>
        </div>
        <div class="field" style="margin-top:10px">
          <label for="inv-notes">備註（遇到 HTTP 403、登入牆或截斷請照實記錄）</label>
          <textarea id="inv-notes" placeholder="記錄本次搜尋詞、來源狀態或失敗原因..."></textarea>
        </div>
        <div style="margin-top:10px">
          <button class="btn btn-primary btn-sm" type="submit">寫入調查日誌</button>
        </div>
      </form>
    </div>

    <div class="panel" style="margin-top:16px">
      <div class="panel-header">
        <h3 class="panel-title">歷史調查紀錄</h3>
      </div>
      ${
        investigations.length === 0
          ? '<div class="empty-state">尚無調查紀錄。</div>'
          : `<div class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>類型</th>
                    <th>對象期間</th>
                    <th>狀態</th>
                    <th>期間推進</th>
                    <th>確認數</th>
                    <th>建卡數</th>
                    <th>通知數</th>
                    <th>備註</th>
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
    try {
      const res = await callAction('recordinvestigation', {
        run_type: document.getElementById('inv-type').value,
        period_start: document.getElementById('inv-start').value,
        period_end: document.getElementById('inv-end').value,
        status: document.getElementById('inv-status').value,
        checked_count: Number(document.getElementById('inv-checked').value) || 0,
        created_cards_count: Number(document.getElementById('inv-cards').value) || 0,
        created_notices_count: Number(document.getElementById('inv-notices').value) || 0,
        notes: document.getElementById('inv-notes').value.trim(),
      });
      showToast(
        res.investigation.period_advanced
          ? '調查日誌已記錄，對象期間已推進'
          : '調查日誌已記錄（非 completed，對象期間保持不推進）',
        'success'
      );
      await refreshState();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

// ---------------- Tab 4: 週回顧 (Weekly Review) ----------------

function renderReviewTab(root) {
  const wr = appState.data.weekly_review;
  const inv = wr.investigation_summary;
  const invSuccessRate = inv.total > 0 ? Math.round((inv.completed / inv.total) * 100) : 0;

  root.innerHTML = `
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">總候選卡數</div>
        <div class="kpi-value">${wr.total_cards}</div>
        <div class="kpi-sub">未確認 ${wr.status_counts['未確認']} 張</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">採用（含已反映）</div>
        <div class="kpi-value">${wr.adopted_total}</div>
        <div class="kpi-sub">已決策採用率 ${wr.adoption_rate}%</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">已驗證並反映</div>
        <div class="kpi-value">${wr.status_counts['已反映']}</div>
        <div class="kpi-sub">反映完成率 ${wr.reflection_rate}%</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">保留 / 跳過</div>
        <div class="kpi-value">${wr.status_counts['保留']} / ${wr.status_counts['跳過']}</div>
        <div class="kpi-sub">諮詢中 ${wr.status_counts['諮詢']} 張</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">調查完成率</div>
        <div class="kpi-value">${invSuccessRate}%</div>
        <div class="kpi-sub">完成 ${inv.completed}・部分 ${inv.partial}・失敗 ${inv.failed}</div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-header">
        <div>
          <h3 class="panel-title">採用後第 7 天／第 14 天成效追蹤</h3>
          <p class="panel-desc">檢視已採用與已反映項目的實際效果，確認是否持續有效或需要調整／撤回。</p>
        </div>
        <button id="btn-log-weekly" class="btn btn-secondary btn-sm" type="button">寫入本週回顧紀錄</button>
      </div>
      ${
        wr.followups.length === 0
          ? '<div class="empty-state">尚無「採用」或「已反映」的卡片進入追蹤清單。</div>'
          : `<div class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>卡片</th>
                    <th>狀態</th>
                    <th>採用天數</th>
                    <th>第 7 天追蹤</th>
                    <th>第 14 天追蹤</th>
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
                        <input id="wr-f7-nt-${f.id}" type="text" value="${escapeHtml(f.followup_7d_note)}" placeholder="第 7 天觀察..." />
                      </td>
                      <td>
                        <select id="wr-f14-st-${f.id}" style="margin-bottom:4px">
                          ${FOLLOWUP_STATUSES.map((s) => `<option value="${s}" ${f.followup_14d_status === s ? 'selected' : ''}>${s}</option>`).join('')}
                        </select>
                        <input id="wr-f14-nt-${f.id}" type="text" value="${escapeHtml(f.followup_14d_note)}" placeholder="第 14 天觀察..." />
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
        <h3 class="panel-title">保留未動項目（待重新確認）</h3>
        <p class="panel-desc" style="margin-bottom:12px">於每週回顧檢查是否已到重新確認時機。</p>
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
        <h3 class="panel-title">決策理由彙總（用於調整搜尋詞與評分權重）</h3>
        <p class="panel-desc" style="margin-bottom:12px">搜尋詞、權重或每日上限的調整提案須經使用者批准並透過 <code>updatepolicy</code> 升版生效。</p>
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
      try {
        await callAction('updatecardprogress', {
          card_id: id,
          followup_7d_status: document.getElementById(`wr-f7-st-${id}`).value,
          followup_7d_note: document.getElementById(`wr-f7-nt-${id}`).value.trim(),
          followup_14d_status: document.getElementById(`wr-f14-st-${id}`).value,
          followup_14d_note: document.getElementById(`wr-f14-nt-${id}`).value.trim(),
        });
        showToast('已更新追蹤紀錄', 'success');
        await refreshState();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.getElementById('btn-log-weekly')?.addEventListener('click', async () => {
    const today = todayStr();
    const weekAgo = new Date(Date.now() - 6 * 86400 * 1000).toISOString().slice(0, 10);
    try {
      await callAction('recordinvestigation', {
        run_type: 'weekly',
        period_start: weekAgo,
        period_end: today,
        status: 'completed',
        checked_count: wr.total_cards,
        created_cards_count: 0,
        created_notices_count: 0,
        notes: `每週回顧彙總：總卡 ${wr.total_cards}、採用(含已反映) ${wr.adopted_total}、保留 ${wr.status_counts['保留']}、跳過 ${wr.status_counts['跳過']}。`,
      });
      showToast('已將本週回顧寫入調查日誌', 'success');
      await refreshState();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

// ---------------- Tab 5: 方針 (Policy) ----------------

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
        <p><strong>尚未建立使用方針</strong></p>
        <p>請先於上方完成「初始化（Seed）」，或直接撰寫 v1.0 方針。</p>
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
            <h3 class="panel-title">編輯並發布新版本方針（updatepolicy）</h3>
            <p class="panel-desc">每次改版都會保留歷史版本紀錄。改版後請確保方針檔、空間內 policy 與排程指令三處同步。</p>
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
            <input id="pol-summary" type="text" placeholder="例：擴大搜尋詞語境、調整每日上限或補充不納入範圍..." />
          </div>
          <div class="field" style="margin-top:10px">
            <label for="pol-content">方針全文（Markdown） <span class="req">*</span></label>
            <textarea id="pol-content" style="min-height:360px;font-family:var(--font-mono);font-size:12.5px" required>${escapeHtml(current_policy?.content || '')}</textarea>
          </div>
          <div style="margin-top:12px;display:flex;gap:8px">
            <button class="btn btn-primary" type="submit">發布新版本方針</button>
            <button id="btn-cancel-policy-2" class="btn btn-secondary" type="button">返回檢視</button>
          </div>
        </form>
      </div>
    `;

    const cancel = () => {
      appState.policyEditing = false;
      renderPolicyTab(root);
    };
    document.getElementById('btn-cancel-policy')?.addEventListener('click', cancel);
    document.getElementById('btn-cancel-policy-2')?.addEventListener('click', cancel);

    document.getElementById('form-update-policy')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await callAction('updatepolicy', {
          version: document.getElementById('pol-version').value.trim(),
          effective_date: document.getElementById('pol-date').value,
          change_summary: document.getElementById('pol-summary').value.trim(),
          content: document.getElementById('pol-content').value,
          room_name: document.getElementById('pol-room-name').value.trim(),
          room_theme: document.getElementById('pol-room-theme').value.trim(),
          daily_cap: Number(document.getElementById('pol-daily-cap').value) || 5,
          score_threshold: Number(document.getElementById('pol-threshold').value) || 60,
        });
        appState.policyEditing = false;
        showToast('方針新版本已發布', 'success');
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
            <h3 class="panel-title">現行使用方針 ${escapeHtml(current_policy.version)}</h3>
            <span class="pill pill-info">生效日 ${escapeHtml(current_policy.effective_date)}</span>
            <span class="pill pill-neutral">每日上限 ${meta.daily_cap} 張</span>
            <span class="pill pill-neutral">分數門檻 ${meta.score_threshold} 分</span>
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
        `方針歷史版本：${target.version}（${target.effective_date}）`,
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
      若後端 Cloudflare Worker 已設定 <code>ADMIN_API_KEY</code> Secret，請在此填入相同金鑰以解鎖寫入動作（僅儲存於本瀏覽器 <code>localStorage</code>）。
    </p>
    <form id="form-auth">
      <div class="field">
        <label for="input-api-key">ADMIN_API_KEY</label>
        <input id="input-api-key" type="password" value="${escapeHtml(currentKey)}" placeholder="輸入管理員 API Key（本機開發可留空）" />
      </div>
      <div class="field" style="margin-top:12px">
        <label for="input-api-base">遠端 API Base URL（選填，預設使用目前同源網域）</label>
        <input id="input-api-base" type="url" value="${escapeHtml(currentBase)}" placeholder="留空表示同源（例：https://management-room.your-name.workers.dev）" />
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
    showToast('設定已更新', 'success');
    await refreshState();
  });
}

function openApiGuideModal() {
  const origin = getApiBase() || window.location.origin;
  const audit = appState.data?.recent_audit || [];
  openModal(
    'Actions API 與排程 Agent 整合指南',
    `
    <p class="panel-desc" style="margin-bottom:12px">
      所有寫入一律走 Actions API，不直接改資料庫。排程腳本可先呼叫 <code>listcardsforagent</code> 去重，再呼叫 <code>ingestcards</code> 與 <code>recordinvestigation</code>。
    </p>
    <h4>1. 讀取現況與去重清單（Agent 專用）</h4>
    <pre class="code-block">curl -s "${escapeHtml(origin)}/api/actions/listcardsforagent"</pre>

    <h4>2. 批次建卡（內建去重、門檻、上限規則與每日上限）</h4>
    <pre class="code-block">curl -s -X POST "${escapeHtml(origin)}/api/actions/ingestcards" \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer YOUR_ADMIN_API_KEY" \\
  -d '{
    "cards": [{
      "title": "候選方法標題",
      "category": "工作流",
      "score_goal_alignment": 25,
      "score_time_saving": 16,
      "score_quality_gain": 16,
      "score_adoption_ease": 12,
      "score_usage_frequency": 12,
      "has_concrete_steps": true,
      "spec_compatibility": "confirmed",
      "requires_cost_or_permission": false,
      "source_url": "https://example.com/post/123",
      "source_post_id": "post-123",
      "report_date": "${todayStr()}"
    }]
  }'</pre>

    <h4>3. 記錄調查日誌（失敗時期間不推進）</h4>
    <pre class="code-block">curl -s -X POST "${escapeHtml(origin)}/api/actions/recordinvestigation" \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer YOUR_ADMIN_API_KEY" \\
  -d '{
    "run_type": "daily",
    "period_start": "${todayStr()}",
    "period_end": "${todayStr()}",
    "status": "completed",
    "checked_count": 12,
    "created_cards_count": 1,
    "created_notices_count": 0,
    "notes": "每日例行調查完成"
  }'</pre>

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
    '新增候選卡（ingestcards）',
    `
    <form id="form-ingest-card">
      <div class="form-grid">
        <div class="field" style="grid-column:1 / -1">
          <label for="ic-title">候選標題 <span class="req">*</span></label>
          <input id="ic-title" type="text" required placeholder="具體描述新方法或改進提案..." />
        </div>
        <div class="field">
          <label for="ic-category">分類</label>
          <input id="ic-category" type="text" value="工作流優化" />
        </div>
        <div class="field">
          <label for="ic-report-date">報告日期</label>
          <input id="ic-report-date" type="date" value="${todayStr()}" required />
        </div>
      </div>

      <h4 style="margin:14px 0 8px">五維評分拆解（滿分 100）</h4>
      <div class="form-grid">
        <div class="field">
          <label for="ic-goal">目標一致 (0–30)</label>
          <input id="ic-goal" type="number" min="0" max="30" value="22" class="ic-score-input" />
        </div>
        <div class="field">
          <label for="ic-time">縮短時間 (0–20)</label>
          <input id="ic-time" type="number" min="0" max="20" value="14" class="ic-score-input" />
        </div>
        <div class="field">
          <label for="ic-quality">提高品質 (0–20)</label>
          <input id="ic-quality" type="number" min="0" max="20" value="14" class="ic-score-input" />
        </div>
        <div class="field">
          <label for="ic-ease">導入難易度 (0–15)</label>
          <input id="ic-ease" type="number" min="0" max="15" value="10" class="ic-score-input" />
        </div>
        <div class="field">
          <label for="ic-freq">使用頻率 (0–15)</label>
          <input id="ic-freq" type="number" min="0" max="15" value="10" class="ic-score-input" />
        </div>
      </div>

      <div class="checkbox-row" style="margin-top:12px">
        <label class="checkbox-item"><input id="ic-no-steps" type="checkbox" class="ic-score-input" /> 看不出具體步驟（上限 59 分）</label>
        <label class="checkbox-item"><input id="ic-spec-unknown" type="checkbox" class="ic-score-input" /> 無法確認目前規格能否使用（上限 69 分）</label>
        <label class="checkbox-item"><input id="ic-cost-perm" type="checkbox" class="ic-score-input" /> 需追加費用或新權限（難易度上限 5 分）</label>
        <label class="checkbox-item"><input id="ic-promo" type="checkbox" class="ic-score-input" /> 純宣傳／感想／重複（不列候選）</label>
      </div>

      <div class="score-preview-bar" id="ic-score-preview"></div>

      <div class="field" style="margin-bottom:10px">
        <label>實際修改位置</label>
        <div class="checkbox-row">
          ${TARGET_LOCATIONS.map((loc) => `<label class="checkbox-item"><input type="checkbox" name="ic-loc" value="${loc}" /> ${loc}</label>`).join('')}
        </div>
      </div>

      <div class="form-grid">
        <div class="field">
          <label for="ic-basis">推薦依據</label>
          <textarea id="ic-basis" placeholder="為何值得納入候選？"></textarea>
        </div>
        <div class="field">
          <label for="ic-current">目前做法</label>
          <textarea id="ic-current" placeholder="現有流程或機制如何運作？"></textarea>
        </div>
        <div class="field">
          <label for="ic-change">採用後變化</label>
          <textarea id="ic-change" placeholder="導入後會帶來什麼具體改變？"></textarea>
        </div>
        <div class="field">
          <label for="ic-pros">好處</label>
          <textarea id="ic-pros"></textarea>
        </div>
        <div class="field">
          <label for="ic-cons">缺點／風險</label>
          <textarea id="ic-cons"></textarea>
        </div>
        <div class="field">
          <label for="ic-unread">原帖未讀部分註記（若截斷或打不開）</label>
          <textarea id="ic-unread"></textarea>
        </div>
      </div>

      <h4 style="margin:14px 0 8px">來源與驗證（未確認數值留空將自動標為「不明」）</h4>
      <div class="form-grid">
        <div class="field">
          <label for="ic-author">作者</label>
          <input id="ic-author" type="text" placeholder="不明" />
        </div>
        <div class="field">
          <label for="ic-pub">發布時間</label>
          <input id="ic-pub" type="text" placeholder="YYYY-MM-DD 或 不明" />
        </div>
        <div class="field">
          <label for="ic-url">原帖連結（用於去重）</label>
          <input id="ic-url" type="url" placeholder="https://..." />
        </div>
        <div class="field">
          <label for="ic-post-id">貼文 ID（用於去重）</label>
          <input id="ic-post-id" type="text" placeholder="選填，例如 tweet/post ID" />
        </div>
        <div class="field">
          <label for="ic-likes">按讚數</label>
          <input id="ic-likes" type="text" placeholder="不明" />
        </div>
        <div class="field">
          <label for="ic-bookmarks">書籤數</label>
          <input id="ic-bookmarks" type="text" placeholder="不明" />
        </div>
        <div class="field">
          <label for="ic-vstatus">驗證狀態</label>
          <input id="ic-vstatus" type="text" value="已確認原帖正文" />
        </div>
        <div class="field">
          <label for="ic-vmethod">確認方法</label>
          <input id="ic-vmethod" type="text" placeholder="例：已檢視原帖與現行規格" />
        </div>
      </div>

      <div style="margin-top:14px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px">
        <label class="checkbox-item">
          <input id="ic-manual" type="checkbox" class="ic-score-input" />
          <strong>啟用 manual 旗標</strong>（手動加卡，可繞過每日上限與分數門檻）
        </label>
        <button class="btn btn-primary" type="submit">送出建卡（ingestcards）</button>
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
    if (costPerm && ease > 5) {
      ease = 5;
      notes.push('導入難易度套用上限 5 分');
    }
    let total = goal + time + quality + ease + freq;
    if (noSteps && total > 59) {
      total = 59;
      notes.push('無具體步驟套用上限 59 分');
    }
    if (specUnknown && total > 69) {
      total = 69;
      notes.push('規格相容不明套用上限 69 分');
    }

    let badge = '';
    if (promo && !manual) badge = '<span class="pill pill-danger">將被拒絕（宣傳／重複）</span>';
    else if (total < threshold && !manual) badge = `<span class="pill pill-danger">將被拒絕（低於門檻 ${threshold} 分）</span>`;
    else if (total >= 80) badge = '<span class="pill pill-priority">80–100 優先提案</span>';
    else if (total >= threshold) badge = '<span class="pill pill-candidate">60–79 討論候選</span>';
    else badge = '<span class="pill pill-warn">manual 手動建卡</span>';

    document.getElementById('ic-score-preview').innerHTML = `
      <div><strong>試算總分：${total} / 100</strong> ${notes.length ? `<span style="font-size:12px;color:var(--warn-fg);margin-left:6px">(${notes.join('；')})</span>` : ''}</div>
      <div>${badge}</div>
    `;
  };

  document.querySelectorAll('.ic-score-input').forEach((el) => el.addEventListener('input', updatePreview));
  document.querySelectorAll('.ic-score-input').forEach((el) => el.addEventListener('change', updatePreview));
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

    try {
      const res = await callAction('ingestcards', { manual, cards: [cardPayload] });
      if (res.inserted.length > 0) {
        closeModal();
        appState.activeTab = 'cards';
        appState.cardFilterStatus = '未確認';
        showToast(`建卡成功：#${res.inserted[0].card_no}（${res.inserted[0].total_score} 分）`, 'success');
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
