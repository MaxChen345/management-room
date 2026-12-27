-- Management Room D1 / SQLite Schema (v1)
-- 所有寫入皆透過 Actions API 執行，不直接手動修改資料表。

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS room_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_no INTEGER UNIQUE NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '未分類',

  -- 總分與五維評分拆解（滿分 100：30 + 20 + 20 + 15 + 15）
  total_score INTEGER NOT NULL,
  score_tier TEXT NOT NULL DEFAULT 'candidate', -- priority (80-100) | candidate (60-79) | manual
  score_goal_alignment INTEGER NOT NULL DEFAULT 0,   -- 目標一致 (0-30)
  score_time_saving INTEGER NOT NULL DEFAULT 0,      -- 縮短時間 (0-20)
  score_quality_gain INTEGER NOT NULL DEFAULT 0,     -- 提高品質 (0-20)
  score_adoption_ease INTEGER NOT NULL DEFAULT 0,    -- 導入難易度 (0-15)
  score_usage_frequency INTEGER NOT NULL DEFAULT 0,  -- 使用頻率 (0-15)
  cap_flags_json TEXT NOT NULL DEFAULT '{}',

  -- 提案分析內容
  recommendation_basis TEXT NOT NULL DEFAULT '',
  current_practice TEXT NOT NULL DEFAULT '',
  expected_change TEXT NOT NULL DEFAULT '',
  pros TEXT NOT NULL DEFAULT '',
  cons TEXT NOT NULL DEFAULT '',
  target_locations_json TEXT NOT NULL DEFAULT '[]', -- ["記憶","技能","排程","操作流程"]

  -- 來源資訊（未確認數值一律誠實標記「不明」）
  source_author TEXT NOT NULL DEFAULT '不明',
  source_published_at TEXT NOT NULL DEFAULT '不明',
  source_url TEXT NOT NULL DEFAULT '',
  source_url_normalized TEXT NOT NULL DEFAULT '',
  source_post_id TEXT NOT NULL DEFAULT '',
  source_likes TEXT NOT NULL DEFAULT '不明',
  source_bookmarks TEXT NOT NULL DEFAULT '不明',
  source_unread_note TEXT NOT NULL DEFAULT '',

  -- 驗證與報告日期
  verification_status TEXT NOT NULL DEFAULT '未確認',
  verification_method TEXT NOT NULL DEFAULT '',
  report_date TEXT NOT NULL,

  -- 決策與狀態
  status TEXT NOT NULL DEFAULT '未確認', -- 未確認 | 採用 | 諮詢 | 保留 | 跳過 | 已反映
  decision_reason TEXT NOT NULL DEFAULT '',
  recheck_timing TEXT NOT NULL DEFAULT '',
  decided_at TEXT,
  adopted_at TEXT,

  -- 步驟七：採用後流程與驗證
  modification_plan TEXT NOT NULL DEFAULT '',
  rollback_plan TEXT NOT NULL DEFAULT '',
  post_adoption_verification TEXT NOT NULL DEFAULT '',
  reflected_at TEXT,

  -- 採用後第 7／14 天追蹤
  followup_7d_status TEXT NOT NULL DEFAULT '待追蹤',
  followup_7d_note TEXT NOT NULL DEFAULT '',
  followup_14d_status TEXT NOT NULL DEFAULT '待追蹤',
  followup_14d_note TEXT NOT NULL DEFAULT '',

  is_manual INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cards_status ON cards(status);
CREATE INDEX IF NOT EXISTS idx_cards_report_date ON cards(report_date);
CREATE INDEX IF NOT EXISTS idx_cards_source_post_id ON cards(source_post_id);
CREATE INDEX IF NOT EXISTS idx_cards_source_url_norm ON cards(source_url_normalized);

CREATE TABLE IF NOT EXISTS notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL, -- 功能廢止 | 價格變更 | 故障 | 安全 | 調查失敗
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  related_url TEXT NOT NULL DEFAULT '',
  acknowledged INTEGER NOT NULL DEFAULT 0,
  acknowledged_at TEXT,
  ack_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_notices_ack ON notices(acknowledged, created_at);

CREATE TABLE IF NOT EXISTS investigations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_type TEXT NOT NULL DEFAULT 'daily', -- daily | weekly | manual
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  status TEXT NOT NULL, -- completed | partial | failed
  checked_count INTEGER NOT NULL DEFAULT 0,
  created_cards_count INTEGER NOT NULL DEFAULT 0,
  created_notices_count INTEGER NOT NULL DEFAULT 0,
  period_advanced INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_investigations_created ON investigations(created_at);

CREATE TABLE IF NOT EXISTS policy_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  version TEXT NOT NULL UNIQUE,
  effective_date TEXT NOT NULL,
  content TEXT NOT NULL,
  change_summary TEXT NOT NULL DEFAULT '',
  is_current INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS action_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action_name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
