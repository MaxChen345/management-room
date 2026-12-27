import {
  DECISION_STATUSES,
  FOLLOWUP_STATUSES,
  INVESTIGATION_RUN_TYPES,
  INVESTIGATION_STATUSES,
  NOTICE_TYPES,
  computeWeeklyReview,
  evaluateCardScore,
  hydrateCard,
  normalizeTargetLocations,
  normalizeTextOrUnknown,
  normalizeUrl,
} from './rules.js';
import {
  buildDemoSampleCards,
  buildDemoSampleNotice,
  buildTemplatePolicyV1,
} from './templates.js';

export class ActionError extends Error {
  constructor(message, status = 400, code = 'BAD_REQUEST', details = null) {
    super(message);
    this.name = 'ActionError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const READ_ACTIONS = new Set(['getstate', 'listcardsforagent', 'getpaper']);
export const WRITE_ACTIONS = new Set([
  'ingestcards',
  'decidecard',
  'updatecardprogress',
  'addnotice',
  'acknotice',
  'recordinvestigation',
  'updatepolicy',
  'seedinitialstate',
  'deletecard',
  'syncpaper',
]);

function nowIso() {
  return new Date().toISOString();
}

function todayDateStr() {
  return new Date().toISOString().slice(0, 10);
}

async function getMetaMap(db) {
  const rows = await db.all('SELECT key, value FROM room_meta');
  const map = {};
  for (const r of rows) map[r.key] = r.value;
  return map;
}

async function setMeta(db, key, value, ts = nowIso()) {
  await db.run(
    `INSERT INTO room_meta (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, String(value), ts]
  );
}

async function logAudit(db, actionName, summary, ts = nowIso()) {
  await db.run(
    'INSERT INTO action_audit_log (action_name, summary, created_at) VALUES (?, ?, ?)',
    [actionName, summary, ts]
  );
}

async function resolveCard(db, payload) {
  if (payload.card_id != null) {
    const row = await db.first('SELECT * FROM cards WHERE id = ?', [Number(payload.card_id)]);
    if (!row) throw new ActionError(`找不到卡片 ID=${payload.card_id}`, 404, 'CARD_NOT_FOUND');
    return row;
  }
  if (payload.card_no != null) {
    const row = await db.first('SELECT * FROM cards WHERE card_no = ?', [Number(payload.card_no)]);
    if (!row) throw new ActionError(`找不到卡片編號 #${payload.card_no}`, 404, 'CARD_NOT_FOUND');
    return row;
  }
  throw new ActionError('請提供 card_id 或 card_no', 400, 'MISSING_CARD_IDENTIFIER');
}

/**
 * Action: ingestcards
 * Batch insert candidate cards with hard-coded dedup, score threshold,
 * cap rules, and per-report-date daily cap (manual flag bypasses cap & threshold).
 */
async function actionIngestCards(db, payload = {}) {
  const rawList = Array.isArray(payload.cards)
    ? payload.cards
    : payload.card
      ? [payload.card]
      : payload.title
        ? [payload]
        : null;

  if (!rawList || rawList.length === 0) {
    throw new ActionError('請提供 cards 陣列（至少包含一張候選卡）', 400, 'EMPTY_CARDS');
  }

  const meta = await getMetaMap(db);
  const dailyCap = Number(meta.daily_cap ?? 5);
  const scoreThreshold = Number(meta.score_threshold ?? 60);
  const batchManual = Boolean(payload.manual);

  // Load existing identifiers for dedup
  const existingRows = await db.all(
    'SELECT card_no, source_post_id, source_url_normalized, report_date FROM cards'
  );
  const existingPostIds = new Set();
  const existingUrls = new Set();
  const countByDate = new Map();
  let maxCardNo = 0;

  for (const r of existingRows) {
    if (r.card_no > maxCardNo) maxCardNo = r.card_no;
    if (r.source_post_id) existingPostIds.add(r.source_post_id.trim());
    if (r.source_url_normalized) existingUrls.add(r.source_url_normalized);
    countByDate.set(r.report_date, (countByDate.get(r.report_date) || 0) + 1);
  }

  const inserted = [];
  const rejected = [];
  const ts = nowIso();

  for (const item of rawList) {
    const title = String(item?.title || '').trim();
    if (!title) {
      rejected.push({
        title: '(未命名)',
        code: 'MISSING_TITLE',
        reason: '缺少標題（title）',
      });
      continue;
    }

    const isManual = Boolean(item.manual ?? batchManual);
    const reportDate = String(item.report_date || todayDateStr()).trim();
    const postId = String(item.source_post_id || '').trim();
    const rawUrl = String(item.source_url || '').trim();
    const normUrl = normalizeUrl(rawUrl);

    // 1. Deduplication by source_post_id or normalized source_url
    if (postId && existingPostIds.has(postId)) {
      rejected.push({
        title,
        code: 'DUPLICATE_POST_ID',
        reason: `貼文 ID 重複（${postId}），已略過避免重複建卡`,
      });
      continue;
    }
    if (normUrl && existingUrls.has(normUrl)) {
      rejected.push({
        title,
        code: 'DUPLICATE_URL',
        reason: `來源 URL 重複（${rawUrl}），已略過避免重複建卡`,
      });
      continue;
    }

    // 2. Score & Cap Rules + Threshold
    const evaluation = evaluateCardScore(item, { scoreThreshold, manual: isManual });
    if (!evaluation.accepted) {
      rejected.push({
        title,
        code: evaluation.rejectCode,
        reason: evaluation.rejectReason,
        total_score: evaluation.totalScore,
        cap_flags: evaluation.appliedCaps,
      });
      continue;
    }

    // 3. Daily cap per report_date (manual flag bypasses)
    const currentDateCount = countByDate.get(reportDate) || 0;
    if (!isManual && currentDateCount >= dailyCap) {
      rejected.push({
        title,
        code: 'DAILY_CAP_EXCEEDED',
        reason: `報告日 ${reportDate} 已達每日建卡上限（${dailyCap} 張）；若需手動補卡請啟用 manual 旗標`,
        total_score: evaluation.totalScore,
      });
      continue;
    }

    // Insert card
    maxCardNo += 1;
    const targetLocations = normalizeTargetLocations(item.target_locations);
    const insertRes = await db.run(
      `INSERT INTO cards (
        card_no, title, category,
        total_score, score_tier,
        score_goal_alignment, score_time_saving, score_quality_gain, score_adoption_ease, score_usage_frequency,
        cap_flags_json,
        recommendation_basis, current_practice, expected_change, pros, cons, target_locations_json,
        source_author, source_published_at, source_url, source_url_normalized, source_post_id,
        source_likes, source_bookmarks, source_unread_note,
        verification_status, verification_method, report_date,
        status, is_manual, created_at, updated_at
      ) VALUES (
        ?, ?, ?,
        ?, ?,
        ?, ?, ?, ?, ?,
        ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        '未確認', ?, ?, ?
      )`,
      [
        maxCardNo,
        title,
        String(item.category || '未分類').trim() || '未分類',
        evaluation.totalScore,
        evaluation.tier,
        evaluation.scores.goal,
        evaluation.scores.time,
        evaluation.scores.quality,
        evaluation.scores.ease,
        evaluation.scores.freq,
        JSON.stringify(evaluation.appliedCaps),
        String(item.recommendation_basis || '').trim(),
        String(item.current_practice || '').trim(),
        String(item.expected_change || '').trim(),
        String(item.pros || '').trim(),
        String(item.cons || '').trim(),
        JSON.stringify(targetLocations),
        normalizeTextOrUnknown(item.source_author),
        normalizeTextOrUnknown(item.source_published_at),
        rawUrl,
        normUrl,
        postId,
        normalizeTextOrUnknown(item.source_likes),
        normalizeTextOrUnknown(item.source_bookmarks),
        String(item.source_unread_note || '').trim(),
        normalizeTextOrUnknown(item.verification_status, '未確認'),
        String(item.verification_method || '').trim(),
        reportDate,
        isManual ? 1 : 0,
        ts,
        ts,
      ]
    );

    if (postId) existingPostIds.add(postId);
    if (normUrl) existingUrls.add(normUrl);
    countByDate.set(reportDate, currentDateCount + 1);

    const insertedRow = await db.first('SELECT * FROM cards WHERE id = ?', [insertRes.lastRowId]);
    inserted.push(hydrateCard(insertedRow));
  }

  await logAudit(
    db,
    'ingestcards',
    `建卡成功 ${inserted.length} 張、拒絕 ${rejected.length} 張${batchManual ? '（manual）' : ''}`,
    ts
  );

  return {
    inserted,
    rejected,
    summary: {
      inserted_count: inserted.length,
      rejected_count: rejected.length,
      daily_cap: dailyCap,
      score_threshold: scoreThreshold,
    },
  };
}

/**
 * Action: decidecard
 * Records user decision: 採用 / 諮詢 / 保留 / 跳過 / 未確認.
 * Enforces: 保留 & 跳過 require decision_reason; 保留 also requires recheck_timing.
 */
async function actionDecideCard(db, payload = {}) {
  const row = await resolveCard(db, payload);
  const decision = String(payload.decision || payload.status || '').trim();
  if (!DECISION_STATUSES.includes(decision)) {
    throw new ActionError(
      `無效決策狀態「${decision}」，允許值：${DECISION_STATUSES.join('、')}`,
      400,
      'INVALID_DECISION'
    );
  }

  const reason = String(payload.decision_reason ?? payload.reason ?? '').trim();
  const recheckTiming = String(payload.recheck_timing ?? '').trim();

  if ((decision === '保留' || decision === '跳過') && !reason) {
    throw new ActionError(`選擇「${decision}」時必須填寫決策理由（reason）`, 400, 'REASON_REQUIRED');
  }

  if (decision === '保留' && !recheckTiming) {
    throw new ActionError('選擇「保留」時必須填寫重新確認時機（recheck_timing）', 400, 'RECHECK_TIMING_REQUIRED');
  }

  const ts = nowIso();
  const adoptedAt = decision === '採用' ? row.adopted_at || ts : row.adopted_at;

  await db.run(
    `UPDATE cards
     SET status = ?,
         decision_reason = ?,
         recheck_timing = ?,
         decided_at = ?,
         adopted_at = ?,
         updated_at = ?
     WHERE id = ?`,
    [
      decision,
      reason,
      decision === '保留' ? recheckTiming : recheckTiming || row.recheck_timing,
      ts,
      adoptedAt,
      ts,
      row.id,
    ]
  );

  await logAudit(db, 'decidecard', `卡片 #${row.card_no} 決策為「${decision}」`, ts);
  const updated = await db.first('SELECT * FROM cards WHERE id = ?', [row.id]);
  return { card: hydrateCard(updated) };
}

/**
 * Action: updatecardprogress
 * Updates post-adoption implementation plan, rollback plan, verification result,
 * 7/14-day follow-up tracking, and transitions to「已反映」only after verification.
 */
async function actionUpdateCardProgress(db, payload = {}) {
  const row = await resolveCard(db, payload);
  const ts = nowIso();

  const modificationPlan =
    payload.modification_plan !== undefined ? String(payload.modification_plan).trim() : row.modification_plan;
  const rollbackPlan =
    payload.rollback_plan !== undefined ? String(payload.rollback_plan).trim() : row.rollback_plan;
  const postVerification =
    payload.post_adoption_verification !== undefined
      ? String(payload.post_adoption_verification).trim()
      : row.post_adoption_verification;
  const verificationStatus =
    payload.verification_status !== undefined
      ? String(payload.verification_status).trim()
      : row.verification_status;
  const verificationMethod =
    payload.verification_method !== undefined
      ? String(payload.verification_method).trim()
      : row.verification_method;

  const f7Status =
    payload.followup_7d_status !== undefined ? String(payload.followup_7d_status).trim() : row.followup_7d_status;
  const f7Note =
    payload.followup_7d_note !== undefined ? String(payload.followup_7d_note).trim() : row.followup_7d_note;
  const f14Status =
    payload.followup_14d_status !== undefined ? String(payload.followup_14d_status).trim() : row.followup_14d_status;
  const f14Note =
    payload.followup_14d_note !== undefined ? String(payload.followup_14d_note).trim() : row.followup_14d_note;

  if (!FOLLOWUP_STATUSES.includes(f7Status) || !FOLLOWUP_STATUSES.includes(f14Status)) {
    throw new ActionError(
      `無效的追蹤狀態，允許值：${FOLLOWUP_STATUSES.join('、')}`,
      400,
      'INVALID_FOLLOWUP_STATUS'
    );
  }

  let nextStatus = row.status;
  let reflectedAt = row.reflected_at;

  if (payload.mark_reflected === true) {
    if (row.status !== '採用' && row.status !== '已反映') {
      throw new ActionError(
        `卡片目前狀態為「${row.status}」，必須先決策為「採用」並完成驗證後才能標記「已反映」`,
        400,
        'NOT_ADOPTED'
      );
    }
    if (!postVerification || postVerification.length < 4) {
      throw new ActionError(
        '必須填寫實際運行後的「採用後驗證結果」（post_adoption_verification）才能標記「已反映」；若無法確認請寫明原因並維持「採用」狀態',
        400,
        'VERIFICATION_REQUIRED'
      );
    }
    nextStatus = '已反映';
    reflectedAt = row.reflected_at || ts;
  }

  await db.run(
    `UPDATE cards
     SET status = ?,
         modification_plan = ?,
         rollback_plan = ?,
         post_adoption_verification = ?,
         verification_status = ?,
         verification_method = ?,
         reflected_at = ?,
         followup_7d_status = ?,
         followup_7d_note = ?,
         followup_14d_status = ?,
         followup_14d_note = ?,
         updated_at = ?
     WHERE id = ?`,
    [
      nextStatus,
      modificationPlan,
      rollbackPlan,
      postVerification,
      verificationStatus,
      verificationMethod,
      reflectedAt,
      f7Status,
      f7Note,
      f14Status,
      f14Note,
      ts,
      row.id,
    ]
  );

  await logAudit(
    db,
    'updatecardprogress',
    `卡片 #${row.card_no} 更新進度${payload.mark_reflected ? '並標記「已反映」' : ''}`,
    ts
  );
  const updated = await db.first('SELECT * FROM cards WHERE id = ?', [row.id]);
  return { card: hydrateCard(updated) };
}

/**
 * Action: addnotice
 */
async function actionAddNotice(db, payload = {}) {
  const type = String(payload.type || '').trim();
  const content = String(payload.content || '').trim();
  const title = String(payload.title || '').trim();
  const relatedUrl = String(payload.related_url || '').trim();

  if (!NOTICE_TYPES.includes(type)) {
    throw new ActionError(
      `無效通知類型「${type}」，允許值：${NOTICE_TYPES.join('、')}`,
      400,
      'INVALID_NOTICE_TYPE'
    );
  }
  if (!content) {
    throw new ActionError('通知內容（content）不得為空', 400, 'EMPTY_NOTICE_CONTENT');
  }

  const ts = nowIso();
  const res = await db.run(
    `INSERT INTO notices (type, title, content, related_url, acknowledged, created_at)
     VALUES (?, ?, ?, ?, 0, ?)`,
    [type, title, content, relatedUrl, ts]
  );

  await logAudit(db, 'addnotice', `新增重要通知 [${type}] ${title || content.slice(0, 30)}`, ts);
  const notice = await db.first('SELECT * FROM notices WHERE id = ?', [res.lastRowId]);
  return { notice: { ...notice, acknowledged: Boolean(notice.acknowledged) } };
}

/**
 * Action: acknotice
 */
async function actionAckNotice(db, payload = {}) {
  const id = Number(payload.notice_id ?? payload.id);
  if (!Number.isInteger(id)) {
    throw new ActionError('請提供有效的 notice_id', 400, 'MISSING_NOTICE_ID');
  }
  const existing = await db.first('SELECT * FROM notices WHERE id = ?', [id]);
  if (!existing) throw new ActionError(`找不到通知 ID=${id}`, 404, 'NOTICE_NOT_FOUND');

  const ack = payload.acknowledged !== false;
  const ackNote = String(payload.ack_note ?? existing.ack_note ?? '').trim();
  const ts = nowIso();

  await db.run(
    `UPDATE notices
     SET acknowledged = ?, acknowledged_at = ?, ack_note = ?
     WHERE id = ?`,
    [ack ? 1 : 0, ack ? ts : null, ackNote, id]
  );

  await logAudit(db, 'acknotice', `通知 #${id} ${ack ? '已確認' : '取消確認'}`, ts);
  const updated = await db.first('SELECT * FROM notices WHERE id = ?', [id]);
  return { notice: { ...updated, acknowledged: Boolean(updated.acknowledged) } };
}

/**
 * Action: recordinvestigation
 * Records daily/weekly/manual investigation.
 * Core rule: target period cursor ONLY advances when status === 'completed'.
 */
async function actionRecordInvestigation(db, payload = {}) {
  const runType = String(payload.run_type || 'daily').trim();
  const periodStart = String(payload.period_start || '').trim();
  const periodEnd = String(payload.period_end || '').trim();
  const status = String(payload.status || '').trim();
  const checkedCount = Math.max(0, Number(payload.checked_count ?? 0) || 0);
  const createdCardsCount = Math.max(0, Number(payload.created_cards_count ?? 0) || 0);
  const createdNoticesCount = Math.max(0, Number(payload.created_notices_count ?? 0) || 0);
  const notes = String(payload.notes || '').trim();

  if (!INVESTIGATION_RUN_TYPES.includes(runType)) {
    throw new ActionError(
      `無效調查類型「${runType}」，允許值：${INVESTIGATION_RUN_TYPES.join('、')}`,
      400,
      'INVALID_RUN_TYPE'
    );
  }
  if (!INVESTIGATION_STATUSES.includes(status)) {
    throw new ActionError(
      `無效調查狀態「${status}」，允許值：${INVESTIGATION_STATUSES.join('、')}`,
      400,
      'INVALID_INVESTIGATION_STATUS'
    );
  }
  if (!periodStart || !periodEnd) {
    throw new ActionError('請提供對象期間 period_start 與 period_end', 400, 'MISSING_PERIOD');
  }

  const ts = nowIso();
  const shouldAdvance = status === 'completed';

  const res = await db.run(
    `INSERT INTO investigations (
      run_type, period_start, period_end, status,
      checked_count, created_cards_count, created_notices_count,
      period_advanced, notes, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      runType,
      periodStart,
      periodEnd,
      status,
      checkedCount,
      createdCardsCount,
      createdNoticesCount,
      shouldAdvance ? 1 : 0,
      notes,
      ts,
    ]
  );

  if (shouldAdvance) {
    await setMeta(db, 'last_completed_period_end', periodEnd, ts);
  }

  await logAudit(
    db,
    'recordinvestigation',
    `記錄 ${runType} 調查（${periodStart} ~ ${periodEnd}，狀態=${status}，期間${shouldAdvance ? '已推進' : '未推進'}）`,
    ts
  );

  const inv = await db.first('SELECT * FROM investigations WHERE id = ?', [res.lastRowId]);
  const meta = await getMetaMap(db);
  return {
    investigation: { ...inv, period_advanced: Boolean(inv.period_advanced) },
    last_completed_period_end: meta.last_completed_period_end || null,
  };
}

/**
 * Action: updatepolicy
 * Publishes a new policy version while retaining all prior versions in history.
 */
async function actionUpdatePolicy(db, payload = {}) {
  const version = String(payload.version || '').trim();
  const content = String(payload.content || '').trim();
  const effectiveDate = String(payload.effective_date || todayDateStr()).trim();
  const changeSummary = String(payload.change_summary || '').trim();

  if (!version) throw new ActionError('請填寫方針版本號（例如 v1.1）', 400, 'MISSING_VERSION');
  if (!content) throw new ActionError('方針全文（content）不得為空', 400, 'EMPTY_POLICY_CONTENT');

  const duplicate = await db.first('SELECT id FROM policy_versions WHERE version = ?', [version]);
  if (duplicate) {
    throw new ActionError(
      `方針版本「${version}」已存在，請遞增版本號以保留改版紀錄`,
      409,
      'DUPLICATE_POLICY_VERSION'
    );
  }

  const ts = nowIso();
  await db.run('UPDATE policy_versions SET is_current = 0 WHERE is_current = 1');
  await db.run(
    `INSERT INTO policy_versions (version, effective_date, content, change_summary, is_current, created_at)
     VALUES (?, ?, ?, ?, 1, ?)`,
    [version, effectiveDate, content, changeSummary, ts]
  );

  if (payload.room_name !== undefined && String(payload.room_name).trim()) {
    await setMeta(db, 'room_name', String(payload.room_name).trim(), ts);
  }
  if (payload.room_theme !== undefined && String(payload.room_theme).trim()) {
    await setMeta(db, 'room_theme', String(payload.room_theme).trim(), ts);
  }
  if (payload.daily_cap !== undefined) {
    const cap = Math.max(1, Math.min(50, Math.round(Number(payload.daily_cap) || 5)));
    await setMeta(db, 'daily_cap', String(cap), ts);
  }
  if (payload.score_threshold !== undefined) {
    const threshold = Math.max(0, Math.min(100, Math.round(Number(payload.score_threshold) || 60)));
    await setMeta(db, 'score_threshold', String(threshold), ts);
  }

  await logAudit(db, 'updatepolicy', `發布方針 ${version}${changeSummary ? `：${changeSummary}` : ''}`, ts);
  const policy = await db.first('SELECT * FROM policy_versions WHERE version = ?', [version]);
  return { policy: { ...policy, is_current: Boolean(policy.is_current) } };
}

/**
 * Action: getstate
 * Full room snapshot for the UI & verification checks.
 */
async function actionGetState(db, env = {}) {
  const meta = await getMetaMap(db);
  const cardRows = await db.all('SELECT * FROM cards ORDER BY card_no DESC');
  const cards = cardRows.map(hydrateCard);

  const noticeRows = await db.all(
    'SELECT * FROM notices ORDER BY acknowledged ASC, created_at DESC, id DESC'
  );
  const notices = noticeRows.map((n) => ({ ...n, acknowledged: Boolean(n.acknowledged) }));

  const invRows = await db.all('SELECT * FROM investigations ORDER BY created_at DESC, id DESC');
  const investigations = invRows.map((i) => ({ ...i, period_advanced: Boolean(i.period_advanced) }));

  const policyRows = await db.all('SELECT * FROM policy_versions ORDER BY id DESC');
  const policyHistory = policyRows.map((p) => ({ ...p, is_current: Boolean(p.is_current) }));
  const currentPolicy = policyHistory.find((p) => p.is_current) || policyHistory[0] || null;

  const auditRows = await db.all('SELECT * FROM action_audit_log ORDER BY id DESC LIMIT 20');

  let paperSummary = null;
  try {
    const pRow = await db.first(
      `SELECT version, data_source, net_equity, total_return_pct, total_r,
              open_positions_count, pending_orders_count, closed_trades_count, updated_at
       FROM paper_state WHERE id = 1`
    );
    if (pRow) paperSummary = pRow;
  } catch {
    paperSummary = null;
  }

  const weeklyReview = computeWeeklyReview(cards, investigations);
  const unackedNotices = notices.filter((n) => !n.acknowledged).length;
  const pendingDecisionCards = cards.filter((c) => c.status === '未確認').length;

  return {
    seeded: Boolean(currentPolicy),
    meta: {
      room_name: meta.room_name || env.DEFAULT_ROOM_NAME || 'Management Room — 候選卡管理空間',
      room_theme: meta.room_theme || '通用候選評估與採用驗證模板',
      daily_cap: Number(meta.daily_cap ?? 5),
      score_threshold: Number(meta.score_threshold ?? 60),
      last_completed_period_end: meta.last_completed_period_end || null,
      seeded_at: meta.seeded_at || null,
    },
    stats: {
      total_cards: cards.length,
      pending_decision_cards: pendingDecisionCards,
      unacked_notices: unackedNotices,
      total_notices: notices.length,
      total_investigations: investigations.length,
      current_policy_version: currentPolicy?.version || null,
    },
    paper_summary: paperSummary,
    current_policy: currentPolicy,
    policy_history: policyHistory,
    cards,
    notices,
    investigations,
    weekly_review: weeklyReview,
    recent_audit: auditRows,
  };
}

/**
 * Action: listcardsforagent
 * Lightweight read interface specifically for scheduled agents to dedup
 * and respect daily cap & period cursor before ingesting new cards.
 */
async function actionListCardsForAgent(db, payload = {}) {
  const meta = await getMetaMap(db);
  const reportDate = String(payload.report_date || todayDateStr()).trim();
  const currentPolicy = await db.first(
    'SELECT version, effective_date FROM policy_versions WHERE is_current = 1 ORDER BY id DESC LIMIT 1'
  );
  const rows = await db.all(
    `SELECT id, card_no, title, category, status, total_score, report_date,
            source_post_id, source_url, source_url_normalized
     FROM cards ORDER BY card_no DESC`
  );
  const todayCount = rows.filter((r) => r.report_date === reportDate).length;
  const dailyCap = Number(meta.daily_cap ?? 5);

  return {
    room_name: meta.room_name || 'Management Room — 候選卡管理空間',
    current_policy_version: currentPolicy?.version || null,
    last_completed_period_end: meta.last_completed_period_end || null,
    daily_cap: dailyCap,
    score_threshold: Number(meta.score_threshold ?? 60),
    report_date: reportDate,
    cards_created_on_report_date: todayCount,
    remaining_daily_quota: Math.max(0, dailyCap - todayCount),
    existing_post_ids: rows.map((r) => r.source_post_id).filter(Boolean),
    existing_normalized_urls: rows.map((r) => r.source_url_normalized).filter(Boolean),
    cards: rows,
  };
}

/**
 * Action: seedinitialstate
 * First-time initialization: writes Policy v1.0, room metadata, initial investigation log,
 * and optionally sample cards & notice for previewing the reusable template.
 */
async function actionSeedInitialState(db, payload = {}, env = {}) {
  const existingPolicy = await db.first('SELECT id, version FROM policy_versions LIMIT 1');
  if (existingPolicy && !payload.force) {
    throw new ActionError(
      `空間已完成初始化（目前已有方針 ${existingPolicy.version}）。若要修改方針請使用 updatepolicy`,
      409,
      'ALREADY_SEEDED'
    );
  }

  const ts = nowIso();
  const today = todayDateStr();
  const roomName = String(
    payload.room_name || env.DEFAULT_ROOM_NAME || 'Management Room — 候選卡管理空間'
  ).trim();
  const roomTheme = String(payload.room_theme || '通用候選評估與採用驗證模板').trim();
  const dailyCap = Math.max(1, Math.min(50, Math.round(Number(payload.daily_cap ?? 5) || 5)));
  const scoreThreshold = Math.max(0, Math.min(100, Math.round(Number(payload.score_threshold ?? 60) || 60)));
  const includeSamples = Boolean(payload.include_demo_samples);

  if (payload.force) {
    await db.run('DELETE FROM cards');
    await db.run('DELETE FROM notices');
    await db.run('DELETE FROM investigations');
    await db.run('DELETE FROM policy_versions');
    await db.run('DELETE FROM room_meta');
  }

  await setMeta(db, 'room_name', roomName, ts);
  await setMeta(db, 'room_theme', roomTheme, ts);
  await setMeta(db, 'daily_cap', String(dailyCap), ts);
  await setMeta(db, 'score_threshold', String(scoreThreshold), ts);
  await setMeta(db, 'seeded_at', ts, ts);

  const policyContent =
    String(payload.policy_content || '').trim() ||
    buildTemplatePolicyV1({ roomName, roomTheme, effectiveDate: today, dailyCap, scoreThreshold });

  await db.run(
    `INSERT INTO policy_versions (version, effective_date, content, change_summary, is_current, created_at)
     VALUES ('v1.0', ?, ?, '首次初始化建立方針 v1.0', 1, ?)`,
    [today, policyContent, ts]
  );

  let createdCards = 0;
  let createdNotices = 0;

  if (includeSamples) {
    const sampleCards = buildDemoSampleCards(today);
    const ingestRes = await actionIngestCards(db, { cards: sampleCards });
    createdCards = ingestRes.inserted.length;
    await actionAddNotice(db, buildDemoSampleNotice());
    createdNotices = 1;
  }

  await actionRecordInvestigation(db, {
    run_type: 'manual',
    period_start: today,
    period_end: today,
    status: 'completed',
    checked_count: includeSamples ? 5 : 0,
    created_cards_count: createdCards,
    created_notices_count: createdNotices,
    notes: includeSamples
      ? '首次初始化（含示範候選卡與通知，供體驗完整流程；可直接刪除示範資料後正式啟用）。'
      : '首次初始化完成：已建立方針 v1.0 與基準期間紀錄，等待首次排程調查寫入候選卡。',
  });

  await logAudit(
    db,
    'seedinitialstate',
    `初始化完成（${includeSamples ? '含範例資料' : '空白模板'}）`,
    ts
  );

  return actionGetState(db, env);
}

/**
 * Action: deletecard
 * Removes an erroneously created card.
 */
async function actionDeleteCard(db, payload = {}) {
  const row = await resolveCard(db, payload);
  await db.run('DELETE FROM cards WHERE id = ?', [row.id]);
  const ts = nowIso();
  await logAudit(db, 'deletecard', `刪除誤建卡片 #${row.card_no}（${row.title}）`, ts);
  return {
    deleted: true,
    card_id: row.id,
    card_no: row.card_no,
    title: row.title,
  };
}

/**
 * Action: syncpaper
 * Stores latest live paper trading snapshot from the hourly v14-Plus runner.
 */
async function actionSyncPaper(db, payload = {}) {
  const snap = payload.snapshot && typeof payload.snapshot === 'object' ? payload.snapshot : payload;
  if (!snap || typeof snap !== 'object' || !snap.live || !snap.live.summary) {
    throw new ActionError('請提供合法的模擬盤 snapshot 物件（需含 live.summary）', 400, 'INVALID_PAPER_SNAPSHOT');
  }

  const ts = String(snap.updated_at || nowIso());
  const liveSum = snap.live.summary;
  const version = String(snap.version || 'v14-plus-2atr');
  const dataSource = String(snap.data_source || 'Hyperliquid');
  const netEq = Number(liveSum.net_equity ?? 10000);
  const retPct = Number(liveSum.total_return_pct ?? 0);
  const totalR = Number(liveSum.total_r ?? 0);
  const openCnt = Number(liveSum.open_positions_count ?? 0);
  const pendCnt = Number(liveSum.pending_orders_count ?? 0);
  const closedCnt = Number(liveSum.closed_trades ?? 0);
  const errors = Array.isArray(snap.errors) ? snap.errors : [];
  const runStatus = errors.length > 0 ? 'partial' : 'ok';
  const notes =
    errors.length > 0
      ? `部分報價異常：${errors.join('；')}`
      : `淨值 $${netEq.toFixed(2)} (${retPct >= 0 ? '+' : ''}${retPct.toFixed(2)}%)｜持倉 ${openCnt}｜掛單 ${pendCnt}｜已平倉 ${closedCnt}`;

  await db.run(
    `INSERT INTO paper_state (
       id, version, data_source, net_equity, total_return_pct, total_r,
       open_positions_count, pending_orders_count, closed_trades_count, snapshot_json, updated_at
     ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       version = excluded.version,
       data_source = excluded.data_source,
       net_equity = excluded.net_equity,
       total_return_pct = excluded.total_return_pct,
       total_r = excluded.total_r,
       open_positions_count = excluded.open_positions_count,
       pending_orders_count = excluded.pending_orders_count,
       closed_trades_count = excluded.closed_trades_count,
       snapshot_json = excluded.snapshot_json,
       updated_at = excluded.updated_at`,
    [
      version,
      dataSource,
      netEq,
      retPct,
      totalR,
      openCnt,
      pendCnt,
      closedCnt,
      JSON.stringify(snap),
      ts,
    ]
  );

  await db.run(
    `INSERT INTO paper_runs (
       run_at, net_equity, total_r, open_positions_count, pending_orders_count, closed_trades_count, status, notes
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [ts, netEq, totalR, openCnt, pendCnt, closedCnt, runStatus, notes]
  );

  // Keep latest 200 hourly logs
  await db.run(
    `DELETE FROM paper_runs WHERE id NOT IN (SELECT id FROM paper_runs ORDER BY id DESC LIMIT 200)`
  );

  await logAudit(db, 'syncpaper', `同步模擬盤：${notes}`, ts);

  return {
    synced: true,
    updated_at: ts,
    net_equity: netEq,
    total_return_pct: retPct,
    open_positions_count: openCnt,
    pending_orders_count: pendCnt,
    closed_trades_count: closedCnt,
    status: runStatus,
  };
}

/**
 * Action: getpaper
 * Reads latest paper trading snapshot and recent hourly sync logs.
 */
async function actionGetPaper(db) {
  let row = null;
  let runs = [];
  try {
    row = await db.first('SELECT * FROM paper_state WHERE id = 1');
    runs = await db.all('SELECT * FROM paper_runs ORDER BY id DESC LIMIT 24');
  } catch {
    return { initialized: false, snapshot: null, runs: [] };
  }

  if (!row) {
    return { initialized: false, snapshot: null, runs };
  }

  let snapshot = null;
  try {
    snapshot = JSON.parse(row.snapshot_json);
  } catch {
    snapshot = null;
  }

  return {
    initialized: Boolean(snapshot),
    updated_at: row.updated_at,
    snapshot,
    runs,
  };
}

/**
 * Main action dispatcher.
 */
export async function executeAction(actionName, payload, { db, env = {} }) {
  const normalized = String(actionName || '').trim().toLowerCase();
  switch (normalized) {
    case 'ingestcards':
      return actionIngestCards(db, payload);
    case 'decidecard':
      return actionDecideCard(db, payload);
    case 'updatecardprogress':
      return actionUpdateCardProgress(db, payload);
    case 'addnotice':
      return actionAddNotice(db, payload);
    case 'acknotice':
      return actionAckNotice(db, payload);
    case 'recordinvestigation':
      return actionRecordInvestigation(db, payload);
    case 'updatepolicy':
      return actionUpdatePolicy(db, payload);
    case 'getstate':
      return actionGetState(db, env);
    case 'listcardsforagent':
      return actionListCardsForAgent(db, payload);
    case 'seedinitialstate':
      return actionSeedInitialState(db, payload, env);
    case 'deletecard':
      return actionDeleteCard(db, payload);
    case 'syncpaper':
      return actionSyncPaper(db, payload);
    case 'getpaper':
      return actionGetPaper(db);
    default:
      throw new ActionError(`不支援的 Action「${actionName}」`, 404, 'UNKNOWN_ACTION');
  }
}
