/**
 * 步驟六：每日觀察／調查排程整合範例腳本（預設草案確認模式）
 *
 * 嚴格遵守交易方針 v1.2「新增前須先於對話確認」原則：
 *   - 預設僅執行唯讀查詢（listcardsforagent）並輸出預計新增的草案摘要，絕不自動寫入網站。
 *   - 必須在使用者於對話視窗確認內容後，明確加上 `--confirm-write` 或環境變數 `CONFIRM_WRITE=true`
 *     才會呼叫寫入 Actions API（ingestcards / addnotice / recordinvestigation）。
 *
 * 預覽草案（安全、不寫入）：
 *   ROOM_URL="https://management-room.maxchen345.workers.dev" node scripts/daily-agent-example.mjs
 *
 * 使用者確認後才執行寫入：
 *   ROOM_URL="https://management-room.maxchen345.workers.dev" ROOM_API_KEY="your-key" node scripts/daily-agent-example.mjs --confirm-write
 */

const ROOM_URL = (process.env.ROOM_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const ROOM_API_KEY = process.env.ROOM_API_KEY || '';
const CONFIRMED_WRITE =
  process.argv.includes('--confirm-write') || String(process.env.CONFIRM_WRITE || '').toLowerCase() === 'true';

async function callAction(action, payload = null, method = 'POST') {
  const headers = { Accept: 'application/json' };
  if (ROOM_API_KEY) headers.Authorization = `Bearer ${ROOM_API_KEY}`;
  if (payload !== null && method === 'POST') headers['Content-Type'] = 'application/json';

  const res = await fetch(`${ROOM_URL}/api/actions/${action}`, {
    method,
    headers,
    body: method === 'POST' && payload !== null ? JSON.stringify(payload) : undefined,
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(`[${action}] ${data.error || `HTTP ${res.status}`}`);
  }
  return data.data;
}

/**
 * 替換此函式為您的實際唯讀盤面／回測資料來源。
 * 若遇到 HTTP 403、API 中斷或資料缺漏，直接回傳 { status: 'failed', error: '...' }，
 * 切勿連續重試或推進觀察期間。
 */
async function fetchExternalCandidates({ sincePeriodEnd }) {
  console.log(`唯讀掃描：檢查自 ${sincePeriodEnd || '(首次)'} 以來的盤面與策略訊號...`);
  return {
    status: 'completed',
    checkedCount: 0,
    candidates: [],
    notes: '每日盤面巡檢範例（尚未串接即時資料源）。',
  };
}

async function main() {
  const today = new Date().toISOString().slice(0, 10);

  // 1. 唯讀取得目前策略清單與期間進度
  const agentState = await callAction('listcardsforagent', null, 'GET');
  const periodStart = agentState.last_completed_period_end || today;
  const periodEnd = today;

  console.log(
    `[Agent] 現行方針=${agentState.current_policy_version || '未初始化'} | 上次完成期間=${periodStart} | 今日剩餘額度=${agentState.remaining_daily_quota}`
  );

  // 2. 執行唯讀觀察
  const survey = await fetchExternalCandidates({ sincePeriodEnd: agentState.last_completed_period_end });

  // 3. 強制遵守「未經使用者確認前不自動寫入網站」原則
  if (!CONFIRMED_WRITE) {
    console.log('\n================ 待確認寫入草案（DRY-RUN，未寫入網站） ================');
    console.log(
      JSON.stringify(
        {
          period: `${periodStart} -> ${periodEnd}`,
          status: survey.status,
          checked_count: survey.checkedCount,
          proposed_cards_count: survey.candidates.length,
          proposed_cards: survey.candidates.map((c) => ({ title: c.title, category: c.category })),
          notes: survey.notes,
        },
        null,
        2
      )
    );
    console.log('請先在對話視窗向使用者確認以上草案；經確認後加上 --confirm-write 才會真正寫入網站。');
    console.log('======================================================================\n');
    return;
  }

  let createdCardsCount = 0;
  let createdNoticesCount = 0;

  if (survey.status === 'failed') {
    await callAction('addnotice', {
      type: '調查失敗',
      title: `每日觀察失敗（${periodStart} ~ ${periodEnd}）`,
      content: survey.error || '資料來源暫時無法存取，已停止重試並保留觀察期間。',
    });
    createdNoticesCount = 1;
  } else if (survey.candidates.length > 0 && agentState.remaining_daily_quota > 0) {
    const ingestResult = await callAction('ingestcards', {
      cards: survey.candidates.map((c) => ({ ...c, report_date: today })),
    });
    createdCardsCount = ingestResult.summary.inserted_count;
    console.log(
      `[Agent] ingestcards 完成：成功 ${createdCardsCount} 張，拒絕 ${ingestResult.summary.rejected_count} 張`
    );
  }

  const invResult = await callAction('recordinvestigation', {
    run_type: 'daily',
    period_start: periodStart,
    period_end: periodEnd,
    status: survey.status,
    checked_count: survey.checkedCount,
    created_cards_count: createdCardsCount,
    created_notices_count: createdNoticesCount,
    notes: survey.notes || '',
  });

  if (createdCardsCount > 0 || createdNoticesCount > 0) {
    console.log(
      `[NOTIFY USER] 管理室已寫入確認後內容：新增策略卡 ${createdCardsCount} 張、風控通知 ${createdNoticesCount} 則。請前往 ${ROOM_URL} 檢視。`
    );
  } else {
    console.log(
      `[DONE] 已寫入觀察日誌（期間推進=${invResult.investigation.period_advanced}）。`
    );
  }
}

main().catch((err) => {
  console.error('[Agent Error]', err.message);
  process.exit(1);
});
