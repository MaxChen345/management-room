// Standalone Paper Trading Tab Module for V14 Management Room

const paperState = {
  data: null,
  mode: 'live',
  userClickedTab: false,
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtDt(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  return d.toLocaleString('zh-TW', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function fmtUsd(v, signed = false) {
  const n = Number(v || 0);
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (signed) return `${n >= 0 ? '+' : '-'}$${abs}`;
  return `${n < 0 ? '-' : ''}$${abs}`;
}

function exitText(why) {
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

function engText(eng) {
  return eng === 'E1' ? '第一套（突破回踩）' : '第二套（亞盤順勢）';
}

function biasBadge(lbl) {
  if (lbl === '偏多') return '<span class="pill pill-priority">偏多</span>';
  if (lbl === '偏空') return '<span class="pill pill-danger">偏空</span>';
  return '<span class="pill pill-neutral">觀望</span>';
}

function renderEquitySvg(curve, initCap) {
  if (!Array.isArray(curve) || curve.length < 2) {
    return `<div class="empty-state" style="padding:26px 16px">
      <p style="margin:0"><strong>正式模擬盤已啟動（起始本金 $${Number(initCap || 10000).toLocaleString()}）</strong></p>
      <p style="margin:6px 0 0;font-size:12.5px">等開盤產生第一筆平倉後會自動畫出資金曲線；也可點右上角切換「近 30 天實盤報價參考」查看即時合約驗證曲線。</p>
    </div>`;
  }
  const W = 760, H = 210, padL = 64, padR = 20, padT = 18, padB = 28;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const vals = curve.map((p) => Number(p.equity));
  const minV = Math.min(...vals, initCap), maxV = Math.max(...vals, initCap);
  const span = Math.max(maxV - minV, initCap * 0.02);
  const yLo = minV - span * 0.12, yHi = maxV + span * 0.12;
  const xAt = (i) => padL + (i / (curve.length - 1)) * plotW;
  const yAt = (v) => padT + (1 - (v - yLo) / (yHi - yLo)) * plotH;
  const pts = curve.map((p, i) => `${xAt(i).toFixed(1)},${yAt(Number(p.equity)).toFixed(1)}`).join(' ');
  const area = `${xAt(0).toFixed(1)},${(padT + plotH).toFixed(1)} ${pts} ${xAt(curve.length - 1).toFixed(1)},${(padT + plotH).toFixed(1)}`;
  const isUp = vals[vals.length - 1] >= initCap;
  const stroke = isUp ? '#15803d' : '#b91c1c';
  const fill = isUp ? 'rgba(21,128,61,0.12)' : 'rgba(185,28,28,0.10)';
  const baseY = yAt(initCap).toFixed(1);
  const grid = [yHi, (yHi + yLo) / 2, yLo]
    .map((v) => {
      const y = yAt(v).toFixed(1);
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#e4e1d8" stroke-width="1" />
        <text x="${padL - 8}" y="${Number(y) + 4}" text-anchor="end" font-size="11" fill="#848076">$${Math.round(v).toLocaleString()}</text>`;
    })
    .join('');
  const dots = curve
    .map((p, i) => `<circle cx="${xAt(i).toFixed(1)}" cy="${yAt(Number(p.equity)).toFixed(1)}" r="3" fill="${stroke}"><title>${esc(p.label || '')} → $${Number(p.equity).toLocaleString()}</title></circle>`)
    .join('');

  return `<div class="equity-svg-wrap"><svg viewBox="0 0 ${W} ${H}" width="100%" height="210" role="img" aria-label="模擬盤資金曲線">
    ${grid}
    <line x1="${padL}" y1="${baseY}" x2="${W - padR}" y2="${baseY}" stroke="#94a3b8" stroke-dasharray="4 4" stroke-width="1" />
    <polygon points="${area}" fill="${fill}" />
    <polyline points="${pts}" fill="none" stroke="${stroke}" stroke-width="2.4" stroke-linejoin="round" />
    ${dots}
    <text x="${padL}" y="${H - 6}" font-size="11" fill="#848076">${esc(String(curve[0].time || '').slice(0, 10))}</text>
    <text x="${W - padR}" y="${H - 6}" text-anchor="end" font-size="11" fill="#848076">${esc(String(curve[curve.length - 1].time || '').slice(0, 10))}</text>
  </svg></div>`;
}

function renderPaperView() {
  const root = document.getElementById('view-root');
  if (!root) return;
  const paper = paperState.data;
  if (!paper || !paper.initialized || !paper.snapshot) {
    root.innerHTML = `<div class="empty-state">
      <p><strong>模擬盤正在等待首次雲端同步</strong></p>
      <p>GitHub 排程每小時會自動抓取最新 1 小時 K 線並更新此頁面。</p>
    </div>`;
    return;
  }

  const snap = paper.snapshot;
  const runs = paper.runs || [];
  const mode = paperState.mode === 'shadow_30d' ? 'shadow_30d' : 'live';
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
          <strong style="font-size:15px">${esc(snap.strategy_label || 'v14 強化版模擬盤')}</strong>
          <span class="pill pill-info">起始 $${Number(sum.init_capital).toLocaleString()} · 單筆 ${sum.risk_pct}% 風險</span>
          <span class="pill ${radars[0]?.cme_session_open ? 'pill-priority' : 'pill-neutral'}">
            ${radars[0]?.cme_session_open ? '歐亞美盤交易中' : '週末休市中（等待週一亞盤開盤）'}
          </span>
        </div>
        <div style="font-size:12px;color:var(--ink-muted);margin-top:4px">
          報價來源：${esc(snap.data_source || 'Hyperliquid')} ｜ 最後同步：${esc(snap.updated_at_tpe || fmtDt(snap.updated_at))}（台北時間）
        </div>
      </div>
      <div class="paper-mode-switch">
        <button class="paper-mode-btn ${mode === 'live' ? 'active' : ''}" data-paper-mode="live" type="button">
          正式模擬盤（${esc(snap.config?.start_date || '')} 起）
        </button>
        <button class="paper-mode-btn ${mode === 'shadow_30d' ? 'active' : ''}" data-paper-mode="shadow_30d" type="button">
          近 30 天實盤報價參考
        </button>
      </div>
    </div>

    ${snap.risk_warning ? `<div class="callout warn">${esc(snap.risk_warning)}</div>` : ''}
    ${mode === 'shadow_30d' ? `<div class="callout info">此視圖為「過去 30 天 Hyperliquid 真實 1 小時 K 線回放參考」，用來驗證雙引擎在即時永續合約上的運作與損益，不會混入正式模擬盤餘額。</div>` : ''}

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">帳戶淨值（含浮動損益）</div>
        <div class="kpi-value">${fmtUsd(sum.net_equity)}</div>
        <div class="kpi-sub ${retCls}">總報酬 ${sum.total_return_pct >= 0 ? '+' : ''}${sum.total_return_pct}%</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">累積淨損益</div>
        <div class="kpi-value ${retCls}">${fmtUsd(sum.total_pnl_usd, true)}</div>
        <div class="kpi-sub">累積風險倍數 ${sum.total_r >= 0 ? '+' : ''}${sum.total_r} 倍</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">目前持倉 / 待成交掛單</div>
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
      <div class="radar-grid">
        ${radars
          .map(
            (r) => `<div class="radar-card">
            <div class="radar-head">
              <div><strong style="font-size:15px">${esc(r.zh_name)}</strong> <span style="font-size:12px;color:var(--ink-muted)">${esc(r.ticker)}</span></div>
              <div class="radar-price">${esc(String(r.mark_price))}</div>
            </div>
            <div class="radar-rows">
              <div>第一套大方向：${biasBadge(r.e1_bias_label)}</div>
              <div>第二套大方向：${biasBadge(r.e2_bias_label)}</div>
              <div>小時平均波幅：<strong>${esc(String(r.atr_1h))}</strong></div>
              <div>20日均線距離：<strong>${r.d1_ema20_dist_atr >= 0 ? '+' : ''}${r.d1_ema20_dist_atr} 倍日波幅</strong></div>
              <div>近期亞盤區間：<strong>${r.asia_low ?? '—'} ~ ${r.asia_high ?? '—'}</strong></div>
              <div>亞盤日期：<strong>${esc(r.asia_day || '—')}</strong></div>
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
                    <td>${esc(engText(p.engine))}</td>
                    <td><strong>${esc(p.zh_name)}</strong></td>
                    <td><span class="pill ${p.side > 0 ? 'pill-priority' : 'pill-danger'}">${esc(p.side_label)}</span></td>
                    <td>${p.entry_price}</td>
                    <td>${p.mark_price}</td>
                    <td>${p.current_stop}${p.be_armed ? ' <span class="pill pill-info">已保本</span>' : ''}</td>
                    <td>${p.tp1 ? `T1:${p.tp1}${p.tp2 ? ` / T2:${p.tp2}` : (p.exit_mode === 'tp100' ? '（全平）' : ' / 追蹤')}` : '抱到美東收盤'}</td>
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
                    <td><strong>${esc(o.zh_name)}</strong></td>
                    <td><span class="pill ${o.side > 0 ? 'pill-priority' : 'pill-danger'}">${esc(o.side_label)}</span></td>
                    <td><strong>${o.limit_price}</strong></td>
                    <td>${o.stop_price}</td>
                    <td>${o.tp1 ? (o.exit_mode === 'tp100' ? `${o.tp1}（全平）` : `${o.tp1} / ${o.tp2 ?? '追蹤'}`) : '—'}</td>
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
          <thead><tr><th>引擎</th><th>筆數</th><th>勝率</th><th>累積倍數</th><th>淨損益</th></tr></thead>
          <tbody>
            ${['E1', 'E2']
              .map((k) => {
                const e = sum.by_engine?.[k] || { trades: 0, win_rate: 0, total_r: 0, pnl_usd: 0 };
                return `<tr>
                  <td><strong>${engText(k)}</strong></td>
                  <td>${e.trades}</td>
                  <td>${e.win_rate}%</td>
                  <td class="${e.total_r >= 0 ? 'num-pos' : 'num-neg'}">${e.total_r >= 0 ? '+' : ''}${e.total_r} 倍</td>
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
          <thead><tr><th>商品</th><th>筆數</th><th>勝率</th><th>累積倍數</th><th>淨損益</th></tr></thead>
          <tbody>
            ${['Gold', 'Silver', 'Nasdaq']
              .map((k) => {
                const s = sum.by_symbol?.[k] || { zh_name: k, trades: 0, win_rate: 0, total_r: 0, pnl_usd: 0 };
                return `<tr>
                  <td><strong>${esc(s.zh_name)}</strong> <span style="color:var(--ink-muted)">${esc(s.ticker || '')}</span></td>
                  <td>${s.trades}</td>
                  <td>${s.win_rate}%</td>
                  <td class="${s.total_r >= 0 ? 'num-pos' : 'num-neg'}">${s.total_r >= 0 ? '+' : ''}${s.total_r} 倍</td>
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
                  <td>${esc(fmtDt(t.entry_time))}</td>
                  <td>${esc(fmtDt(t.exit_time))}</td>
                  <td>${t.engine === 'E1' ? '第一套' : '第二套'}</td>
                  <td><strong>${esc(t.zh_name)}</strong></td>
                  <td><span class="pill ${t.side > 0 ? 'pill-priority' : 'pill-danger'}">${esc(t.side_label)}</span></td>
                  <td>${t.entry_price}</td>
                  <td>${t.exit_price}</td>
                  <td>${esc(exitText(t.why))}</td>
                  <td class="${t.R >= 0 ? 'num-pos' : 'num-neg'}">${t.R >= 0 ? '+' : ''}${Number(t.R).toFixed(2)} 倍</td>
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
                  <td>${esc(fmtDt(r.run_at))}</td>
                  <td><span class="pill ${r.status === 'ok' ? 'pill-priority' : 'pill-warn'}">${r.status === 'ok' ? '正常' : '部分異常'}</span></td>
                  <td>${fmtUsd(r.net_equity)}</td>
                  <td>${esc(r.notes)}</td>
                </tr>`
                )
                .join('')}</tbody>
            </table></div>`
      }
    </div>
  `;

  root.querySelectorAll('[data-paper-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      paperState.mode = btn.dataset.paperMode;
      renderPaperView();
    });
  });
}

async function loadPaperData() {
  try {
    const key = localStorage.getItem('management_room_api_key') || '';
    const base = (localStorage.getItem('management_room_api_base') || '').replace(/\/+$/, '');
    const headers = { Accept: 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    const res = await fetch(`${base}/api/actions/getpaper`, { headers });
    const json = await res.json();
    if (res.ok && json.ok) {
      paperState.data = json.data;
      const badge = document.getElementById('badge-paper');
      if (badge && json.data?.snapshot?.live?.summary) {
        const ret = Number(json.data.snapshot.live.summary.total_return_pct || 0);
        badge.textContent = `${ret >= 0 ? '+' : ''}${ret.toFixed(1)}%`;
      }
    }
  } catch {
    // keep silent if offline
  }
}

function bootstrapPaperTab() {
  const tabs = document.querySelectorAll('.tab-btn');
  tabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      paperState.userClickedTab = true;
      if (btn.dataset.tab === 'paper') {
        document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'paper'));
        renderPaperView();
      }
    });
  });

  // Immediately select Paper tab so app.js switches appState.activeTab='paper' before getstate finishes
  const paperBtn = document.querySelector('.tab-btn[data-tab="paper"]');
  if (paperBtn) {
    paperBtn.click();
    paperState.userClickedTab = false;
  }

  loadPaperData().then(() => {
    if (!paperState.userClickedTab) {
      renderPaperView();
    }
  });
}

bootstrapPaperTab();
