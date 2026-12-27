/**
 * Core domain rules enforced in code (not left to agent discipline):
 * - URL normalization for deduplication
 * - 5-dimension scoring + mandatory cap rules
 * - Card statuses, notice types, investigation statuses
 * - Weekly review & 7/14-day follow-up aggregation
 */

export const CARD_STATUSES = ['未確認', '採用', '諮詢', '保留', '跳過', '已反映'];
export const DECISION_STATUSES = ['未確認', '採用', '諮詢', '保留', '跳過'];
export const NOTICE_TYPES = ['功能廢止', '價格變更', '故障', '安全', '調查失敗'];
export const INVESTIGATION_STATUSES = ['completed', 'partial', 'failed'];
export const INVESTIGATION_RUN_TYPES = ['daily', 'weekly', 'manual'];
export const TARGET_LOCATION_OPTIONS = ['引擎規則', '風控與口數', '進出場執行', '排程與串接'];
export const FOLLOWUP_STATUSES = ['待追蹤', '有效', '部分有效', '無效', '已撤回', '無法確認'];

export const SCORE_LIMITS = {
  score_goal_alignment: 30,
  score_time_saving: 20,
  score_quality_gain: 20,
  score_adoption_ease: 15,
  score_usage_frequency: 15,
};

export function clampInt(val, min, max, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function normalizeTextOrUnknown(val, fallback = '不明') {
  if (val === undefined || val === null) return fallback;
  const s = String(val).trim();
  return s === '' ? fallback : s;
}

export function normalizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    // Strip common tracking parameters for reliable deduplication
    const removeKeys = [];
    for (const key of parsed.searchParams.keys()) {
      if (
        key.toLowerCase().startsWith('utm_') ||
        ['ref', 'ref_src', 's', 't', 'fbclid', 'gclid'].includes(key.toLowerCase())
      ) {
        removeKeys.push(key);
      }
    }
    for (const k of removeKeys) parsed.searchParams.delete(k);
    parsed.hash = '';
    const host = parsed.host.toLowerCase();
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    const search = parsed.searchParams.toString();
    return `${parsed.protocol.toLowerCase()}//${host}${pathname}${search ? `?${search}` : ''}`;
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, '');
  }
}

/**
 * Evaluates a candidate card's 5-dimension scores and enforces all cap rules:
 * - Promo / feeling-only / near-duplicate -> rejected (unless manual)
 * - Requires extra cost or new permission -> adoption_ease capped at 5
 * - No concrete steps -> total capped at 59
 * - Spec compatibility unknown -> total capped at 69
 */
export function evaluateCardScore(input, { scoreThreshold = 60, manual = false } = {}) {
  const isPromoOrDuplicate = Boolean(input.is_promo_or_duplicate);
  const hasConcreteSteps = input.has_concrete_steps !== false; // default true unless explicitly false
  const specCompatibility = String(input.spec_compatibility || 'confirmed').toLowerCase();
  const requiresCostOrPermission = Boolean(input.requires_cost_or_permission);

  let goal = clampInt(input.score_goal_alignment, 0, SCORE_LIMITS.score_goal_alignment, 0);
  let time = clampInt(input.score_time_saving, 0, SCORE_LIMITS.score_time_saving, 0);
  let quality = clampInt(input.score_quality_gain, 0, SCORE_LIMITS.score_quality_gain, 0);
  let ease = clampInt(input.score_adoption_ease, 0, SCORE_LIMITS.score_adoption_ease, 0);
  let freq = clampInt(input.score_usage_frequency, 0, SCORE_LIMITS.score_usage_frequency, 0);

  const appliedCaps = [];

  if (requiresCostOrPermission && ease > 5) {
    ease = 5;
    appliedCaps.push('cost_or_permission_ease_cap_5');
  } else if (requiresCostOrPermission) {
    appliedCaps.push('cost_or_permission_flagged');
  }

  const rawTotal = goal + time + quality + ease + freq;
  let total = rawTotal;

  if (!hasConcreteSteps && total > 59) {
    total = 59;
    appliedCaps.push('no_concrete_steps_cap_59');
  } else if (!hasConcreteSteps) {
    appliedCaps.push('no_concrete_steps_flagged');
  }

  if (specCompatibility === 'unknown' && total > 69) {
    total = 69;
    appliedCaps.push('spec_unknown_cap_69');
  } else if (specCompatibility === 'unknown') {
    appliedCaps.push('spec_unknown_flagged');
  }

  if (manual) {
    appliedCaps.push('manual_flag');
  }

  if (isPromoOrDuplicate && !manual) {
    return {
      accepted: false,
      rejectCode: 'PROMO_OR_DUPLICATE',
      rejectReason: '宣傳、純感想或與現有機制幾乎相同，依規則不列候選',
      totalScore: total,
      rawTotal,
      scores: { goal, time, quality, ease, freq },
      appliedCaps,
      tier: 'rejected',
    };
  }

  if (total < scoreThreshold && !manual) {
    const capDetail = !hasConcreteSteps ? '（看不出具體步驟，上限 59 分）' : '';
    return {
      accepted: false,
      rejectCode: 'BELOW_THRESHOLD',
      rejectReason: `總分 ${total} 低於建卡門檻 ${scoreThreshold} 分${capDetail}`,
      totalScore: total,
      rawTotal,
      scores: { goal, time, quality, ease, freq },
      appliedCaps,
      tier: 'rejected',
    };
  }

  let tier = 'candidate';
  if (total >= 80) tier = 'priority';
  else if (total >= scoreThreshold) tier = 'candidate';
  else tier = 'manual';

  return {
    accepted: true,
    rejectCode: null,
    rejectReason: null,
    totalScore: total,
    rawTotal,
    scores: { goal, time, quality, ease, freq },
    appliedCaps,
    tier,
  };
}

export function normalizeTargetLocations(raw) {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x).trim()).filter(Boolean);
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x).trim()).filter(Boolean);
      }
    } catch {
      return raw
        .split(/[,，、/]/)
        .map((x) => x.trim())
        .filter(Boolean);
    }
  }
  return [];
}

/**
 * Hydrate a DB row from `cards` into a clean API object.
 */
export function hydrateCard(row) {
  let capFlags = [];
  try {
    const parsed = JSON.parse(row.cap_flags_json || '[]');
    capFlags = Array.isArray(parsed) ? parsed : [];
  } catch {
    capFlags = [];
  }

  let targetLocations = [];
  try {
    const parsed = JSON.parse(row.target_locations_json || '[]');
    targetLocations = Array.isArray(parsed) ? parsed : [];
  } catch {
    targetLocations = [];
  }

  return {
    id: row.id,
    card_no: row.card_no,
    title: row.title,
    category: row.category,
    total_score: row.total_score,
    score_tier: row.score_tier,
    scores: {
      goal_alignment: row.score_goal_alignment,
      time_saving: row.score_time_saving,
      quality_gain: row.score_quality_gain,
      adoption_ease: row.score_adoption_ease,
      usage_frequency: row.score_usage_frequency,
    },
    cap_flags: capFlags,
    recommendation_basis: row.recommendation_basis,
    current_practice: row.current_practice,
    expected_change: row.expected_change,
    pros: row.pros,
    cons: row.cons,
    target_locations: targetLocations,
    source: {
      author: row.source_author,
      published_at: row.source_published_at,
      url: row.source_url,
      post_id: row.source_post_id,
      likes: row.source_likes,
      bookmarks: row.source_bookmarks,
      unread_note: row.source_unread_note,
    },
    verification_status: row.verification_status,
    verification_method: row.verification_method,
    report_date: row.report_date,
    status: row.status,
    decision_reason: row.decision_reason,
    recheck_timing: row.recheck_timing,
    decided_at: row.decided_at,
    adopted_at: row.adopted_at,
    modification_plan: row.modification_plan,
    rollback_plan: row.rollback_plan,
    post_adoption_verification: row.post_adoption_verification,
    reflected_at: row.reflected_at,
    followup_7d_status: row.followup_7d_status,
    followup_7d_note: row.followup_7d_note,
    followup_14d_status: row.followup_14d_status,
    followup_14d_note: row.followup_14d_note,
    is_manual: Boolean(row.is_manual),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * Aggregates weekly review statistics and 7/14-day post-adoption follow-ups.
 */
export function computeWeeklyReview(cards, investigations, nowIso = new Date().toISOString()) {
  const nowMs = Date.parse(nowIso) || Date.now();
  const statusCounts = Object.fromEntries(CARD_STATUSES.map((s) => [s, 0]));
  const categoryCounts = {};
  const deferredItems = [];
  const followups = [];
  const skipReasons = [];
  const adoptReasons = [];

  for (const card of cards) {
    statusCounts[card.status] = (statusCounts[card.status] || 0) + 1;
    categoryCounts[card.category] = (categoryCounts[card.category] || 0) + 1;

    if (card.status === '保留') {
      deferredItems.push({
        id: card.id,
        card_no: card.card_no,
        title: card.title,
        total_score: card.total_score,
        recheck_timing: card.recheck_timing,
        decision_reason: card.decision_reason,
        decided_at: card.decided_at,
      });
    }

    if (card.status === '跳過' && card.decision_reason) {
      skipReasons.push({
        card_no: card.card_no,
        title: card.title,
        reason: card.decision_reason,
      });
    }

    if ((card.status === '採用' || card.status === '已反映') && card.decision_reason) {
      adoptReasons.push({
        card_no: card.card_no,
        title: card.title,
        reason: card.decision_reason,
      });
    }

    if (card.status === '採用' || card.status === '已反映') {
      const baseTime = card.adopted_at || card.decided_at || card.created_at;
      const elapsedDays = Math.max(0, Math.floor((nowMs - Date.parse(baseTime)) / (1000 * 60 * 60 * 24)));
      followups.push({
        id: card.id,
        card_no: card.card_no,
        title: card.title,
        status: card.status,
        adopted_at: card.adopted_at || baseTime,
        reflected_at: card.reflected_at,
        elapsed_days: Number.isFinite(elapsedDays) ? elapsedDays : 0,
        day7_due: elapsedDays >= 7 && card.followup_7d_status === '待追蹤',
        day14_due: elapsedDays >= 14 && card.followup_14d_status === '待追蹤',
        followup_7d_status: card.followup_7d_status,
        followup_7d_note: card.followup_7d_note,
        followup_14d_status: card.followup_14d_status,
        followup_14d_note: card.followup_14d_note,
      });
    }
  }

  const invStats = {
    total: investigations.length,
    completed: 0,
    partial: 0,
    failed: 0,
    totalChecked: 0,
    totalCreatedCards: 0,
    totalCreatedNotices: 0,
  };

  for (const inv of investigations) {
    if (inv.status === 'completed') invStats.completed += 1;
    else if (inv.status === 'partial') invStats.partial += 1;
    else if (inv.status === 'failed') invStats.failed += 1;
    invStats.totalChecked += Number(inv.checked_count || 0);
    invStats.totalCreatedCards += Number(inv.created_cards_count || 0);
    invStats.totalCreatedNotices += Number(inv.created_notices_count || 0);
  }

  const decidedTotal =
    statusCounts['採用'] +
    statusCounts['諮詢'] +
    statusCounts['保留'] +
    statusCounts['跳過'] +
    statusCounts['已反映'];
  const adoptedTotal = statusCounts['採用'] + statusCounts['已反映'];

  return {
    generated_at: nowIso,
    total_cards: cards.length,
    status_counts: statusCounts,
    decided_total: decidedTotal,
    adopted_total: adoptedTotal,
    adoption_rate: decidedTotal > 0 ? Math.round((adoptedTotal / decidedTotal) * 100) : 0,
    reflection_rate: adoptedTotal > 0 ? Math.round((statusCounts['已反映'] / adoptedTotal) * 100) : 0,
    category_counts: categoryCounts,
    deferred_items: deferredItems,
    followups,
    day7_pending_count: followups.filter((f) => f.followup_7d_status === '待追蹤').length,
    day14_pending_count: followups.filter((f) => f.followup_14d_status === '待追蹤').length,
    skip_reasons: skipReasons.slice(0, 10),
    adopt_reasons: adoptReasons.slice(0, 10),
    investigation_summary: invStats,
  };
}
