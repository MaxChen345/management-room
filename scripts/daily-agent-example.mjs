/**
 * 步驟六：每日調查排程整合範例腳本
 *
 * 示範如何遵守 Management Room 核心原則與 Actions 介面：
 *   1. 呼叫 listcardsforagent 讀取現行方針版本、對象期間與既有貼文 ID/URL（去重）
 *   2. 執行低頻只讀調查（由使用者替換 fetchExternalCandidates 實作）
 *   3. 呼叫 ingestcards 建卡（所有去重、上限規則與每日上限由伺服器端強制把關）
 *   4. 呼叫 recordinvestigation 寫入調查日誌（失敗時期間不推進）
 *   5. 僅在有新卡或重要通知時輸出通知摘要；無新卡不打擾
 *
 * 使用方式：
 *   ROOM_URL="http://127.0.0.1:8787" ROOM_API_KEY="your-key" node scripts/daily-agent-example.mjs
 */

const ROOM_URL = (process.env.ROOM_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const ROOM_API_KEY = process.env.ROOM_API_KEY || '';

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
 * 替換此函式為您的實際只讀資料來源（例如 RSS、公開 API、指定清單等）。
 * 注意：若遇到 HTTP 403 或登入牆，請直接回傳 { status: 'failed', error: '...' }，
 * 切勿連續重試或繞過風控。
 */
async function fetchExternalCandidates({ sincePeriodEnd }) {
  console.log(`範例來源：檢查自 ${sincePeriodEnd || '(首次)'} 以來的公開項目...`);
  return {
    status: 'completed',
    checkedCount: 0,
    candidates: [],
    notes: '範例腳本空跑示範（請依主題串接實際只讀來源）。',
  };
}

async function main() {
  const today = new Date().toISOString().slice(0, 10);

  // 1. 讀取現有狀態與去重清單
  const agentState = await callAction('listcardsforagent', null, 'GET');
  const periodStart = agentState.last_completed_period_end || today;
  const periodEnd = today;

  console.log(
    `[Agent] 現行方針=${agentState.current_policy_version || '未初始化'} | 上次完成期間=${periodStart} | 今日剩餘額度=${agentState.remaining_daily_quota}`
  );

  // 2. 執行低頻只讀調查
  const survey = await fetchExternalCandidates({ sincePeriodEnd: agentState.last_completed_period_end });

  let createdCardsCount = 0;
  let createdNoticesCount = 0;

  if (survey.status === 'failed') {
    // 失敗照實記錄通知，且 recordinvestigation 絕不推進期間
    await callAction('addnotice', {
      type: '調查失敗',
      title: `每日調查失敗（${periodStart} ~ ${periodEnd}）`,
      content: survey.error || '外部來源暫時無法存取，已停止重試並保留對象期間。',
    });
    createdNoticesCount = 1;
  } else if (survey.candidates.length > 0 && agentState.remaining_daily_quota > 0) {
    // 3. 寫入候選卡（去重、門檻、每日上限皆由伺服器強制執行）
    const ingestResult = await callAction('ingestcards', {
      cards: survey.candidates.map((c) => ({ ...c, report_date: today })),
    });
    createdCardsCount = ingestResult.summary.inserted_count;
    console.log(
      `[Agent] ingestcards 完成：成功 ${createdCardsCount} 張，拒絕 ${ingestResult.summary.rejected_count} 張`
    );
  }

  // 4. 記錄調查日誌（只有 status === 'completed' 時伺服器才會推進期間）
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

  // 5. 通知原則：有新卡或重要通知才打擾使用者
  if (createdCardsCount > 0 || createdNoticesCount > 0) {
    console.log(
      `[NOTIFY USER] 管理空間有新動態：新增候選卡 ${createdCardsCount} 張、重要通知 ${createdNoticesCount} 則。請前往 ${ROOM_URL} 檢視決策。`
    );
  } else {
    console.log(
      `[SILENT] 無新候選卡與重要通知，不打擾使用者（期間推進=${invResult.investigation.period_advanced}）。`
    );
  }
}

main().catch((err) => {
  console.error('[Agent Error]', err.message);
  process.exit(1);
});
