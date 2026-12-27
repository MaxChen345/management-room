/**
 * Standalone Paper Trading API handler for Cloudflare Workers & Node local server.
 * Handles /api/actions/getpaper (GET/POST) and /api/actions/syncpaper (POST).
 * Least-privilege auth: syncpaper accepts either ADMIN_API_KEY or PAPER_SYNC_KEY.
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key',
};

function jres(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS },
  });
}

function getKey(req) {
  const auth = req.headers.get('Authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return (req.headers.get('X-API-Key') || '').trim();
}

function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i += 1) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export async function handlePaperRequest(request, { db, env = {} }) {
  const url = new URL(request.url);
  const p = url.pathname.replace(/\/+$/, '');
  const isGet = p === '/api/actions/getpaper';
  const isSync = p === '/api/actions/syncpaper';
  if (!isGet && !isSync) return null;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  const adminKey = String(env.ADMIN_API_KEY || '').trim();
  const syncKey = String(env.PAPER_SYNC_KEY || '').trim();
  const readAuth = String(env.REQUIRE_AUTH_FOR_READ || 'false').toLowerCase() === 'true';

  if (isSync) {
    if (request.method !== 'POST') return jres({ ok: false, error: 'syncpaper 僅支援 POST' }, 405);
    if (adminKey || syncKey) {
      const got = getKey(request);
      const ok = (adminKey && safeEq(got, adminKey)) || (syncKey && safeEq(got, syncKey));
      if (!ok) return jres({ ok: false, error: '未授權：請提供有效金鑰', code: 'UNAUTHORIZED' }, 401);
    }
    let body = {};
    try {
      body = JSON.parse(await request.text());
    } catch {
      return jres({ ok: false, error: 'JSON 格式錯誤' }, 400);
    }
    const snap = body.snapshot && typeof body.snapshot === 'object' ? body.snapshot : body;
    if (!snap?.live?.summary) return jres({ ok: false, error: '缺少 live.summary' }, 400);

    const ts = String(snap.updated_at || new Date().toISOString());
    const s = snap.live.summary;
    const netEq = Number(s.net_equity ?? 10000);
    const retPct = Number(s.total_return_pct ?? 0);
    const totalR = Number(s.total_r ?? 0);
    const openCnt = Number(s.open_positions_count ?? 0);
    const pendCnt = Number(s.pending_orders_count ?? 0);
    const closedCnt = Number(s.closed_trades ?? 0);
    const errs = Array.isArray(snap.errors) ? snap.errors : [];
    const status = errs.length ? 'partial' : 'ok';
    const notes = errs.length
      ? `部分報價異常：${errs.join('；')}`
      : `淨值 $${netEq.toFixed(2)} (${retPct >= 0 ? '+' : ''}${retPct.toFixed(2)}%)｜持倉 ${openCnt}｜掛單 ${pendCnt}｜已平倉 ${closedCnt}`;

    await db.run(
      `INSERT INTO paper_state (id, version, data_source, net_equity, total_return_pct, total_r, open_positions_count, pending_orders_count, closed_trades_count, snapshot_json, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         version=excluded.version, data_source=excluded.data_source, net_equity=excluded.net_equity,
         total_return_pct=excluded.total_return_pct, total_r=excluded.total_r,
         open_positions_count=excluded.open_positions_count, pending_orders_count=excluded.pending_orders_count,
         closed_trades_count=excluded.closed_trades_count, snapshot_json=excluded.snapshot_json, updated_at=excluded.updated_at`,
      [String(snap.version || 'v14-plus-2atr'), String(snap.data_source || 'Hyperliquid'), netEq, retPct, totalR, openCnt, pendCnt, closedCnt, JSON.stringify(snap), ts]
    );
    await db.run(
      `INSERT INTO paper_runs (run_at, net_equity, total_r, open_positions_count, pending_orders_count, closed_trades_count, status, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [ts, netEq, totalR, openCnt, pendCnt, closedCnt, status, notes]
    );
    await db.run(`DELETE FROM paper_runs WHERE id NOT IN (SELECT id FROM paper_runs ORDER BY id DESC LIMIT 200)`);
    return jres({ ok: true, action: 'syncpaper', data: { synced: true, updated_at: ts, net_equity: netEq, total_return_pct: retPct, status } });
  }

  if (isGet) {
    if (adminKey && readAuth) {
      const got = getKey(request);
      if (!safeEq(got, adminKey)) return jres({ ok: false, error: '未授權', code: 'UNAUTHORIZED' }, 401);
    }
    const row = await db.first('SELECT * FROM paper_state WHERE id = 1');
    const runs = await db.all('SELECT * FROM paper_runs ORDER BY id DESC LIMIT 24');
    let snapshot = null;
    if (row?.snapshot_json) {
      try { snapshot = JSON.parse(row.snapshot_json); } catch { snapshot = null; }
    }
    return jres({ ok: true, action: 'getpaper', data: { initialized: Boolean(snapshot), updated_at: row?.updated_at || null, snapshot, runs } });
  }
  return null;
}
