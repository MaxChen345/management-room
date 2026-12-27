-- Paper Trading live snapshot & hourly sync history (v14-Plus Hyperliquid)

CREATE TABLE IF NOT EXISTS paper_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version TEXT NOT NULL DEFAULT 'v14-plus-2atr',
  data_source TEXT NOT NULL DEFAULT '',
  net_equity REAL NOT NULL DEFAULT 10000.0,
  total_return_pct REAL NOT NULL DEFAULT 0.0,
  total_r REAL NOT NULL DEFAULT 0.0,
  open_positions_count INTEGER NOT NULL DEFAULT 0,
  pending_orders_count INTEGER NOT NULL DEFAULT 0,
  closed_trades_count INTEGER NOT NULL DEFAULT 0,
  snapshot_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_at TEXT NOT NULL,
  net_equity REAL NOT NULL DEFAULT 10000.0,
  total_r REAL NOT NULL DEFAULT 0.0,
  open_positions_count INTEGER NOT NULL DEFAULT 0,
  pending_orders_count INTEGER NOT NULL DEFAULT 0,
  closed_trades_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ok',
  notes TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_paper_runs_time ON paper_runs(run_at DESC);
