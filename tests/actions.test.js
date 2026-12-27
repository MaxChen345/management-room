import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNodeSqliteAdapter } from '../src/db/node-sqlite-adapter.js';
import { executeAction } from '../src/core/actions.js';
import { handleApiRequest } from '../src/core/http.js';
import worker from '../src/worker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '..', 'migrations');

function createTestDb() {
  return createNodeSqliteAdapter(':memory:', migrationsDir);
}

function sampleCard(overrides = {}) {
  return {
    title: '測試候選方法',
    category: '工作流',
    score_goal_alignment: 25,
    score_time_saving: 16,
    score_quality_gain: 16,
    score_adoption_ease: 12,
    score_usage_frequency: 12,
    has_concrete_steps: true,
    spec_compatibility: 'confirmed',
    requires_cost_or_permission: false,
    is_promo_or_duplicate: false,
    recommendation_basis: '可節省重複作業',
    current_practice: '手動執行',
    expected_change: '改由指令自動檢核',
    pros: '穩定省時',
    cons: '需一次性設定',
    target_locations: ['技能', '操作流程'],
    source_author: '@tester',
    source_published_at: '2026-12-27',
    source_url: 'https://example.com/posts/100',
    source_post_id: 'post-100',
    source_likes: '42',
    source_bookmarks: '15',
    report_date: '2026-12-27',
    ...overrides,
  };
}

test('seedinitialstate initializes policy v1.0, initial investigation, and blocks duplicate seeding', async () => {
  const db = createTestDb();
  try {
    const state = await executeAction(
      'seedinitialstate',
      { room_name: '測試空間', room_theme: '自動化測試', include_demo_samples: false },
      { db }
    );
    assert.equal(state.seeded, true);
    assert.equal(state.current_policy.version, 'v1.0');
    assert.equal(state.investigations.length, 1);
    assert.equal(state.cards.length, 0);

    await assert.rejects(
      () => executeAction('seedinitialstate', {}, { db }),
      (err) => err.code === 'ALREADY_SEEDED' && err.status === 409
    );
  } finally {
    db.close();
  }
});

test('ingestcards enforces dedup, cap rules, threshold, daily cap, and manual bypass', async () => {
  const db = createTestDb();
  try {
    await executeAction('seedinitialstate', { include_demo_samples: false }, { db });

    // 1. Cap rules: no concrete steps -> capped at 59 -> rejected; spec unknown -> capped at 69; cost/perm -> ease capped at 5
    const res1 = await executeAction(
      'ingestcards',
      {
        cards: [
          sampleCard({ title: '無具體步驟', source_post_id: 'p1', source_url: 'https://example.com/1', has_concrete_steps: false }),
          sampleCard({ title: '純宣傳貼文', source_post_id: 'p2', source_url: 'https://example.com/2', is_promo_or_duplicate: true }),
          sampleCard({
            title: '規格不明候選',
            source_post_id: 'p3',
            source_url: 'https://example.com/3',
            spec_compatibility: 'unknown',
          }),
          sampleCard({
            title: '需追加費用候選',
            source_post_id: 'p4',
            source_url: 'https://example.com/4',
            requires_cost_or_permission: true,
            score_adoption_ease: 15, // should be capped to 5
          }),
        ],
      },
      { db }
    );

    assert.equal(res1.inserted.length, 2);
    assert.equal(res1.rejected.length, 2);
    assert.equal(res1.rejected[0].code, 'BELOW_THRESHOLD');
    assert.equal(res1.rejected[1].code, 'PROMO_OR_DUPLICATE');

    const unknownSpecCard = res1.inserted.find((c) => c.title === '規格不明候選');
    assert.equal(unknownSpecCard.total_score, 69);
    assert.ok(unknownSpecCard.cap_flags.includes('spec_unknown_cap_69'));

    const costCard = res1.inserted.find((c) => c.title === '需追加費用候選');
    assert.equal(costCard.scores.adoption_ease, 5);
    assert.ok(costCard.cap_flags.includes('cost_or_permission_ease_cap_5'));

    // 2. Dedup by post_id and normalized URL (with utm params)
    const resDedup = await executeAction(
      'ingestcards',
      {
        cards: [
          sampleCard({ title: '重複 ID', source_post_id: 'p3', source_url: 'https://example.com/new-url' }),
          sampleCard({
            title: '重複 URL 帶 utm',
            source_post_id: 'p-new',
            source_url: 'https://EXAMPLE.com/4/?utm_source=x&ref=abc',
          }),
        ],
      },
      { db }
    );
    assert.equal(resDedup.inserted.length, 0);
    assert.equal(resDedup.rejected[0].code, 'DUPLICATE_POST_ID');
    assert.equal(resDedup.rejected[1].code, 'DUPLICATE_URL');

    // 3. Daily cap (default 5 per report_date): already 2 on 2026-12-27 -> add 4 more -> 3 accepted, 1 rejected
    const resCap = await executeAction(
      'ingestcards',
      {
        cards: [5, 6, 7, 8].map((n) =>
          sampleCard({
            title: `卡片 ${n}`,
            source_post_id: `p${n}`,
            source_url: `https://example.com/${n}`,
          })
        ),
      },
      { db }
    );
    assert.equal(resCap.inserted.length, 3);
    assert.equal(resCap.rejected.length, 1);
    assert.equal(resCap.rejected[0].code, 'DAILY_CAP_EXCEEDED');

    // 4. Manual flag bypasses daily cap
    const resManual = await executeAction(
      'ingestcards',
      {
        manual: true,
        cards: [
          sampleCard({
            title: '手動補卡',
            source_post_id: 'p9',
            source_url: 'https://example.com/9',
          }),
        ],
      },
      { db }
    );
    assert.equal(resManual.inserted.length, 1);
    assert.equal(resManual.inserted[0].is_manual, true);
  } finally {
    db.close();
  }
});

test('decidecard requires reason for 保留/跳過 and recheck_timing for 保留', async () => {
  const db = createTestDb();
  try {
    await executeAction('seedinitialstate', { include_demo_samples: false }, { db });
    const { inserted } = await executeAction('ingestcards', { cards: [sampleCard()] }, { db });
    const cardId = inserted[0].id;

    // 跳過 without reason -> fail
    await assert.rejects(
      () => executeAction('decidecard', { card_id: cardId, decision: '跳過' }, { db }),
      (err) => err.code === 'REASON_REQUIRED'
    );

    // 保留 without recheck_timing -> fail
    await assert.rejects(
      () =>
        executeAction(
          'decidecard',
          { card_id: cardId, decision: '保留', decision_reason: '等下個版本' },
          { db }
        ),
      (err) => err.code === 'RECHECK_TIMING_REQUIRED'
    );

    // Valid 保留 -> succeed
    const deferred = await executeAction(
      'decidecard',
      {
        card_id: cardId,
        decision: '保留',
        decision_reason: '目前尚在評估成本',
        recheck_timing: '2027-01-10',
      },
      { db }
    );
    assert.equal(deferred.card.status, '保留');
    assert.equal(deferred.card.recheck_timing, '2027-01-10');
  } finally {
    db.close();
  }
});

test('updatecardprogress blocks marking 已反映 without adoption and post-adoption verification', async () => {
  const db = createTestDb();
  try {
    await executeAction('seedinitialstate', { include_demo_samples: false }, { db });
    const { inserted } = await executeAction('ingestcards', { cards: [sampleCard()] }, { db });
    const cardId = inserted[0].id;

    // Cannot mark 已反映 while still 未確認
    await assert.rejects(
      () =>
        executeAction(
          'updatecardprogress',
          { card_id: cardId, mark_reflected: true, post_adoption_verification: '已測試通過' },
          { db }
        ),
      (err) => err.code === 'NOT_ADOPTED'
    );

    // Adopt first
    await executeAction('decidecard', { card_id: cardId, decision: '採用', decision_reason: '高價值' }, { db });

    // Cannot mark 已反映 without verification result
    await assert.rejects(
      () => executeAction('updatecardprogress', { card_id: cardId, mark_reflected: true }, { db }),
      (err) => err.code === 'VERIFICATION_REQUIRED'
    );

    // With actual verification result -> succeeds
    const reflected = await executeAction(
      'updatecardprogress',
      {
        card_id: cardId,
        mark_reflected: true,
        modification_plan: '更新排程檢核規則',
        rollback_plan: 'git revert',
        post_adoption_verification: '實際執行 1 次並確認輸出正常通過',
        followup_7d_status: '有效',
        followup_7d_note: '省下 20 分鐘',
      },
      { db }
    );
    assert.equal(reflected.card.status, '已反映');
    assert.ok(reflected.card.reflected_at);
    assert.equal(reflected.card.followup_7d_status, '有效');
  } finally {
    db.close();
  }
});

test('recordinvestigation advances target period ONLY when status is completed', async () => {
  const db = createTestDb();
  try {
    await executeAction('seedinitialstate', { include_demo_samples: false }, { db });

    const r1 = await executeAction(
      'recordinvestigation',
      {
        run_type: 'daily',
        period_start: '2026-12-27',
        period_end: '2026-12-28',
        status: 'completed',
        checked_count: 10,
        created_cards_count: 1,
        created_notices_count: 0,
      },
      { db }
    );
    assert.equal(r1.investigation.period_advanced, true);
    assert.equal(r1.last_completed_period_end, '2026-12-28');

    // Failed run (e.g. HTTP 403) MUST NOT advance period cursor
    const r2 = await executeAction(
      'recordinvestigation',
      {
        run_type: 'daily',
        period_start: '2026-12-28',
        period_end: '2026-12-29',
        status: 'failed',
        checked_count: 0,
        created_cards_count: 0,
        created_notices_count: 1,
        notes: 'HTTP 403 風控擋住，照實記錄不重試',
      },
      { db }
    );
    assert.equal(r2.investigation.period_advanced, false);
    assert.equal(r2.last_completed_period_end, '2026-12-28');
  } finally {
    db.close();
  }
});

test('notices, policy versioning, deletecard, listcardsforagent, and HTTP API key auth work end-to-end', async () => {
  const db = createTestDb();
  try {
    await executeAction('seedinitialstate', { include_demo_samples: false }, { db });

    // Notices add & ack
    const { notice } = await executeAction(
      'addnotice',
      { type: '調查失敗', title: '403 風控', content: '來源回傳 HTTP 403' },
      { db }
    );
    assert.equal(notice.acknowledged, false);
    const acked = await executeAction(
      'acknotice',
      { notice_id: notice.id, ack_note: '已知悉，明早再觀察' },
      { db }
    );
    assert.equal(acked.notice.acknowledged, true);

    // Policy version bump preserves history
    await executeAction(
      'updatepolicy',
      { version: 'v1.1', content: '# 方針 v1.1\n調整搜尋詞', change_summary: '擴大語境搜尋詞' },
      { db }
    );
    const state = await executeAction('getstate', {}, { db });
    assert.equal(state.current_policy.version, 'v1.1');
    assert.equal(state.policy_history.length, 2);

    // Delete card
    const { inserted } = await executeAction('ingestcards', { cards: [sampleCard()] }, { db });
    const agentView = await executeAction('listcardsforagent', { report_date: '2026-12-27' }, { db });
    assert.equal(agentView.cards_created_on_report_date, 1);
    assert.equal(agentView.remaining_daily_quota, 4);

    const del = await executeAction('deletecard', { card_id: inserted[0].id }, { db });
    assert.equal(del.deleted, true);

    // HTTP layer ADMIN_API_KEY auth check
    const env = { ADMIN_API_KEY: 'secret-token-123' };
    const unauthReq = new Request('http://localhost/api/actions/addnotice', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: '安全', content: 'test' }),
    });
    const unauthRes = await handleApiRequest(unauthReq, { db, env });
    assert.equal(unauthRes.status, 401);

    const authReq = new Request('http://localhost/api/actions/addnotice', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-token-123',
      },
      body: JSON.stringify({ type: '安全', content: 'authorized notice' }),
    });
    const authRes = await handleApiRequest(authReq, { db, env });
    assert.equal(authRes.status, 200);
  } finally {
    db.close();
  }
});

test('Cloudflare Worker entry serves API with D1-shaped binding and falls through to ASSETS for UI', async () => {
  const db = createTestDb();
  // Create a D1-compatible shim over node-sqlite to verify src/worker.js + src/db/d1-adapter.js
  const mockD1 = {
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...args) {
          params = args;
          return stmt;
        },
        async all() {
          return { results: await db.all(sql, params) };
        },
        async first() {
          return await db.first(sql, params);
        },
        async run() {
          const r = await db.run(sql, params);
          return { meta: { changes: r.changes, last_row_id: r.lastRowId } };
        },
      };
      return stmt;
    },
    async exec(sql) {
      await db.exec(sql);
    },
  };

  const mockEnv = {
    DB: mockD1,
    ASSETS: {
      async fetch(req) {
        return new Response(`STATIC:${new URL(req.url).pathname}`, { status: 200 });
      },
    },
  };

  try {
    // 1. Static asset fallback
    const uiRes = await worker.fetch(new Request('https://room.example.workers.dev/'), mockEnv);
    assert.equal(uiRes.status, 200);
    assert.equal(await uiRes.text(), 'STATIC:/');

    // 2. Seed with demo samples via Worker HTTP API
    const seedRes = await worker.fetch(
      new Request('https://room.example.workers.dev/api/actions/seedinitialstate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ include_demo_samples: true }),
      }),
      mockEnv
    );
    assert.equal(seedRes.status, 200);
    const seedJson = await seedRes.json();
    assert.equal(seedJson.ok, true);
    assert.equal(seedJson.data.stats.total_cards, 4);
    assert.equal(seedJson.data.stats.unacked_notices, 1);
    assert.equal(seedJson.data.stats.current_policy_version, 'v1.0');

    // Verify mid-limit strategy card triggered the 69-point spec_unknown cap rule
    const cappedDemo = seedJson.data.cards.find((c) => c.source.post_id === 'v14-midlimit-discuss');
    assert.equal(cappedDemo.total_score, 69);
    assert.ok(cappedDemo.cap_flags.includes('spec_unknown_cap_69'));
  } finally {
    db.close();
  }
});

test('syncpaper and getpaper work with least-privilege PAPER_SYNC_KEY while blocking other writes', async () => {
  const db = createTestDb();
  const env = { ADMIN_API_KEY: 'admin-secret', PAPER_SYNC_KEY: 'paper-only-secret' };
  const sampleSnap = {
    version: 'v14-plus-2atr',
    data_source: 'Hyperliquid',
    updated_at: '2026-12-27T12:00:00Z',
    live: {
      summary: {
        init_capital: 10000,
        risk_pct: 2.0,
        net_equity: 10345.5,
        total_return_pct: 3.46,
        total_r: 1.72,
        open_positions_count: 1,
        pending_orders_count: 0,
        closed_trades: 2,
      },
      open_positions: [],
      pending_orders: [],
      closed_trades: [],
      equity_curve: [],
    },
    market_radar: [],
    errors: [],
  };

  try {
    // Unauthorized syncpaper rejected
    const r401 = await handleApiRequest(
      new Request('http://localhost/api/actions/syncpaper', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshot: sampleSnap }),
      }),
      { db, env }
    );
    assert.equal(r401.status, 401);

    // PAPER_SYNC_KEY cannot delete cards or add notices (least privilege!)
    const rBlocked = await handleApiRequest(
      new Request('http://localhost/api/actions/addnotice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer paper-only-secret' },
        body: JSON.stringify({ type: '安全', content: 'should fail' }),
      }),
      { db, env }
    );
    assert.equal(rBlocked.status, 401);

    // PAPER_SYNC_KEY succeeds on syncpaper
    const rOk = await handleApiRequest(
      new Request('http://localhost/api/actions/syncpaper', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer paper-only-secret' },
        body: JSON.stringify({ snapshot: sampleSnap }),
      }),
      { db, env }
    );
    assert.equal(rOk.status, 200);
    const okJson = await rOk.json();
    assert.equal(okJson.data.net_equity, 10345.5);

    // getpaper returns stored snapshot and run log
    const rGet = await handleApiRequest(new Request('http://localhost/api/actions/getpaper'), { db, env });
    assert.equal(rGet.status, 200);
    const getJson = await rGet.json();
    assert.equal(getJson.data.initialized, true);
    assert.equal(getJson.data.snapshot.live.summary.net_equity, 10345.5);
    assert.equal(getJson.data.runs.length, 1);
  } finally {
    db.close();
  }
});
