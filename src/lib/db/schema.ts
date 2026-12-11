export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS protocol_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('ASSET', 'CASH', 'EQUITY', 'EXPENSE', 'PNL')),
  pocket TEXT NOT NULL CHECK (pocket IN ('CORE', 'TACTICAL', 'LEGACY', 'SYSTEM'))
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_request_id TEXT NOT NULL UNIQUE,
  entry_type TEXT NOT NULL CHECK (entry_type IN (
    'INITIAL_SEED', 'DEPOSIT', 'BUY_EXECUTION', 'SELL_EXECUTION',
    'CASH_RESERVE', 'CASH_RELEASE', 'SETTLEMENT', 'REVERSAL', 'ADJUSTMENT'
  )),
  trade_date TEXT NOT NULL,
  settlement_date TEXT NOT NULL,
  description TEXT NOT NULL,
  reference_id TEXT,
  reversal_of_id INTEGER REFERENCES ledger_entries(id),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_postings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id INTEGER NOT NULL REFERENCES ledger_entries(id),
  account_code TEXT NOT NULL REFERENCES accounts(code),
  debit_micro INTEGER NOT NULL DEFAULT 0 CHECK (debit_micro >= 0),
  credit_micro INTEGER NOT NULL DEFAULT 0 CHECK (credit_micro >= 0),
  asset_isin TEXT,
  qty_delta INTEGER NOT NULL DEFAULT 0,
  unit_price_micro INTEGER NOT NULL DEFAULT 0,
  CHECK (debit_micro > 0 OR credit_micro > 0)
);

CREATE INDEX IF NOT EXISTS idx_postings_entry ON ledger_postings(entry_id);
CREATE INDEX IF NOT EXISTS idx_postings_account ON ledger_postings(account_code);

CREATE TABLE IF NOT EXISTS decision_cycles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cycle_key TEXT NOT NULL UNIQUE,
  cycle_type TEXT NOT NULL CHECK (cycle_type IN ('MONTHLY', 'REGIME_SWITCH', 'REBALANCE', 'CIRCUIT_BREAKER', 'CONSOLIDATION')),
  decision_date TEXT NOT NULL,
  deposit_micro INTEGER NOT NULL DEFAULT 0 CHECK (deposit_micro >= 0),
  regime_state TEXT NOT NULL CHECK (regime_state IN ('GREEN', 'RED')),
  glidepath_tier TEXT NOT NULL CHECK (glidepath_tier IN ('A', 'B', 'C')),
  signal_ratio REAL,
  sma200_value REAL,
  rv20_value REAL,
  phase0_gate_passed INTEGER NOT NULL DEFAULT 0,
  manifest_hash TEXT NOT NULL,
  verdict_label TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dated_lots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  decision_cycle_id INTEGER NOT NULL UNIQUE REFERENCES decision_cycles(id),
  created_month TEXT NOT NULL,
  initial_micro INTEGER NOT NULL CHECK (initial_micro > 0),
  remaining_micro INTEGER NOT NULL CHECK (remaining_micro >= 0),
  months_elapsed INTEGER NOT NULL DEFAULT 1 CHECK (months_elapsed >= 1),
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'MATURED', 'DEPLOYED_ON', 'DEPLOYED_MATURITY', 'SUSPENDED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proposed_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  decision_cycle_id INTEGER NOT NULL REFERENCES decision_cycles(id),
  leg_index INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('BUY', 'SELL')),
  isin TEXT NOT NULL,
  ticker TEXT NOT NULL,
  pocket TEXT NOT NULL CHECK (pocket IN ('CORE', 'TACTICAL', 'LEGACY')),
  proposed_qty INTEGER NOT NULL CHECK (proposed_qty >= 1),
  filled_qty INTEGER NOT NULL DEFAULT 0 CHECK (filled_qty >= 0 AND filled_qty <= proposed_qty),
  limit_price_micro INTEGER NOT NULL CHECK (limit_price_micro > 0),
  estimated_fee_micro INTEGER NOT NULL DEFAULT 0 CHECK (estimated_fee_micro >= 0),
  status TEXT NOT NULL CHECK (status IN (
    'PROPOSED', 'RESERVED', 'PARTIALLY_EXECUTED', 'EXECUTED', 'SKIPPED', 'CANCELLED', 'EXPIRED'
  )),
  is_mandatory_risk_exit INTEGER NOT NULL DEFAULT 0,
  execution_window TEXT NOT NULL,
  rationale TEXT NOT NULL,
  skip_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(decision_cycle_id, leg_index)
);

CREATE INDEX IF NOT EXISTS idx_proposed_orders_status ON proposed_orders(status);

CREATE TABLE IF NOT EXISTS executions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  proposed_order_id INTEGER NOT NULL REFERENCES proposed_orders(id),
  client_request_id TEXT NOT NULL UNIQUE,
  ledger_entry_id INTEGER NOT NULL REFERENCES ledger_entries(id),
  trade_date TEXT NOT NULL,
  settlement_date TEXT NOT NULL,
  actual_qty INTEGER NOT NULL CHECK (actual_qty >= 1),
  actual_unit_price_micro INTEGER NOT NULL CHECK (actual_unit_price_micro > 0),
  actual_fee_micro INTEGER NOT NULL DEFAULT 0 CHECK (actual_fee_micro >= 0),
  slippage_bps REAL NOT NULL DEFAULT 0,
  adherence_status TEXT NOT NULL CHECK (adherence_status IN ('CONFORME', 'ECART_HUMAIN')),
  emotional_tag TEXT NOT NULL CHECK (emotional_tag IN ('CALME', 'PEUR', 'FOMO', 'IMPULSION')),
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS emotional_checkins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  week_key TEXT NOT NULL UNIQUE,
  fear_score INTEGER NOT NULL CHECK (fear_score BETWEEN 0 AND 10),
  euphoria_score INTEGER NOT NULL CHECK (euphoria_score BETWEEN 0 AND 10),
  impulse_score INTEGER NOT NULL CHECK (impulse_score BETWEEN 0 AND 10),
  reflection_recommended INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS circuit_breaker_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger_type TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('INFO', 'WARNING', 'CRITICAL')),
  description TEXT NOT NULL,
  triggered_at TEXT NOT NULL,
  cooldown_until TEXT,
  resolved INTEGER NOT NULL DEFAULT 0,
  postmortem_note TEXT
);

CREATE TABLE IF NOT EXISTS price_history (
  ticker TEXT NOT NULL,
  date TEXT NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'EUR',
  source TEXT NOT NULL,
  PRIMARY KEY (ticker, date)
);

CREATE TABLE IF NOT EXISTS macro_series (
  series_id TEXT NOT NULL,
  obs_date TEXT NOT NULL,
  vintage_date TEXT NOT NULL,
  value REAL NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (series_id, obs_date, vintage_date)
);

CREATE TABLE IF NOT EXISTS macro_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL CHECK (event_type IN ('FOMC', 'CPI_US', 'ECB')),
  event_timestamp_utc TEXT NOT NULL,
  archived_at TEXT NOT NULL,
  source_url TEXT NOT NULL,
  title TEXT NOT NULL,
  UNIQUE(event_type, event_timestamp_utc)
);

CREATE TABLE IF NOT EXISTS news_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  source TEXT NOT NULL,
  source_tier TEXT NOT NULL CHECK (source_tier IN ('CANONICAL', 'SECONDARY', 'OPTIONAL')),
  published_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  summary TEXT NOT NULL,
  classification TEXT NOT NULL DEFAULT 'UNCLASSIFIED' CHECK (classification IN ('BRUIT', 'VOLATILITE', 'CHOC_STRUCTUREL', 'UNCLASSIFIED')),
  hypothesis_json TEXT,
  payload_sha256 TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_committee_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  decision_cycle_id INTEGER REFERENCES decision_cycles(id),
  run_type TEXT NOT NULL CHECK (run_type IN ('MONTHLY_BRIEF', 'NEWS_TRIAGE', 'SHADOW_OVERLAY', 'RISK_AUDIT')),
  model_name TEXT NOT NULL,
  prompt_sha256 TEXT NOT NULL,
  input_sha256 TEXT NOT NULL,
  output_json TEXT NOT NULL,
  shadow_score INTEGER,
  shadow_decision TEXT,
  advisory_summary TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backtest_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  manifest_hash TEXT NOT NULL,
  gate_passed INTEGER NOT NULL,
  rv20_promoted INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL,
  curves_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS forecast_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticker TEXT NOT NULL,
  data_cutoff TEXT NOT NULL,
  horizon_days INTEGER NOT NULL CHECK (horizon_days IN (5, 10, 20)),
  engine_version TEXT NOT NULL,
  current_price REAL NOT NULL,
  vol_scale_used REAL NOT NULL DEFAULT 1.0,
  p10 REAL NOT NULL,
  p25 REAL NOT NULL,
  p50 REAL NOT NULL,
  p75 REAL NOT NULL,
  p90 REAL NOT NULL,
  barrier_level REAL,
  barrier_prob REAL,
  prob_drop3_mech REAL,
  prob_drop3_ml REAL,
  prob_drop3_codex REAL,
  input_sha256 TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  UNIQUE(ticker, data_cutoff, horizon_days, engine_version)
);

CREATE TABLE IF NOT EXISTS forecast_evaluations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  snapshot_id INTEGER NOT NULL UNIQUE REFERENCES forecast_snapshots(id),
  target_date TEXT NOT NULL,
  realized_close REAL NOT NULL,
  realized_min_low REAL NOT NULL,
  inside_p10_p90 INTEGER NOT NULL,
  inside_p25_p75 INTEGER NOT NULL,
  pinball_loss REAL NOT NULL,
  wis_score REAL NOT NULL,
  barrier_hit INTEGER,
  event_drop3_realized INTEGER NOT NULL,
  brier_mech REAL,
  brier_ml REAL,
  brier_codex REAL,
  evaluated_at TEXT NOT NULL
);
`;

export const DEFAULT_ACCOUNTS: Array<{
  code: string;
  name: string;
  category: "ASSET" | "CASH" | "EQUITY" | "EXPENSE" | "PNL";
  pocket: "CORE" | "TACTICAL" | "LEGACY" | "SYSTEM";
}> = [
  { code: "CASH_CORE_SETTLED", name: "Espèces PEA Core (réglées)", category: "CASH", pocket: "CORE" },
  { code: "CASH_TACTICAL_SETTLED", name: "Espèces PEA Tactique (réglées)", category: "CASH", pocket: "TACTICAL" },
  { code: "CASH_RESERVED", name: "Espèces réservées (ordres ouverts)", category: "CASH", pocket: "SYSTEM" },
  { code: "BUYING_POWER_UNSETTLED", name: "Produits de vente en règlement", category: "CASH", pocket: "SYSTEM" },
  { code: "ASSET_WPEA_CORE", name: "WPEA — Core Inviolable", category: "ASSET", pocket: "CORE" },
  { code: "ASSET_WPEA_TACTICAL", name: "WPEA — Poche Tactique", category: "ASSET", pocket: "TACTICAL" },
  { code: "ASSET_CL2", name: "CL2 — MSCI USA Daily 2x", category: "ASSET", pocket: "TACTICAL" },
  { code: "ASSET_OPCVM_MONETAIRE", name: "AXA PEA Régularité (FR0000447039)", category: "ASSET", pocket: "TACTICAL" },
  { code: "ASSET_PUST_LEGACY", name: "PUST — Nasdaq-100 (existant)", category: "ASSET", pocket: "LEGACY" },
  { code: "ASSET_ESEH_LEGACY", name: "ESEH — S&P 500 EUR Hedged (existant)", category: "ASSET", pocket: "LEGACY" },
  { code: "EQUITY_DEPOSITS", name: "Apports PEA cumulés", category: "EQUITY", pocket: "SYSTEM" },
  { code: "EXPENSE_BROKERAGE_FEES", name: "Frais de courtage BoursoBank", category: "EXPENSE", pocket: "SYSTEM" },
  { code: "PNL_REALIZED", name: "Plus/Moins-values réalisées PEA", category: "PNL", pocket: "SYSTEM" },
];
