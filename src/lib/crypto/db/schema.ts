export const CRYPTO_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS crypto_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS crypto_assets (
  asset_key TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  name TEXT NOT NULL,
  chain TEXT NOT NULL DEFAULT 'native',
  contract TEXT NOT NULL DEFAULT '-',
  coingecko_id TEXT,
  binance_symbol TEXT,
  yahoo_symbol TEXT,
  image_url TEXT,
  market_cap_rank INTEGER,
  last_price_usd REAL,
  price_change_24h_pct REAL,
  volume_24h_usd REAL,
  market_cap_usd REAL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_crypto_assets_symbol ON crypto_assets(symbol);
CREATE INDEX IF NOT EXISTS idx_crypto_assets_binance ON crypto_assets(binance_symbol);

CREATE TABLE IF NOT EXISTS crypto_watchlist (
  asset_key TEXT PRIMARY KEY REFERENCES crypto_assets(asset_key) ON DELETE CASCADE,
  sort_rank INTEGER NOT NULL DEFAULT 100,
  notes TEXT,
  added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS crypto_bars (
  asset_key TEXT NOT NULL REFERENCES crypto_assets(asset_key) ON DELETE CASCADE,
  interval TEXT NOT NULL CHECK (interval IN ('1d', '4h', '1h')),
  open_time TEXT NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL DEFAULT 0,
  source TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (asset_key, interval, open_time)
);

CREATE INDEX IF NOT EXISTS idx_crypto_bars_lookup ON crypto_bars(asset_key, interval, open_time);

CREATE TABLE IF NOT EXISTS crypto_derivatives (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_key TEXT NOT NULL REFERENCES crypto_assets(asset_key) ON DELETE CASCADE,
  binance_symbol TEXT NOT NULL,
  funding_rate REAL,
  mark_price REAL,
  open_interest_usd REAL,
  observed_at TEXT NOT NULL,
  available_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  source TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  UNIQUE(asset_key, observed_at, source)
);

CREATE TABLE IF NOT EXISTS crypto_macro_snapshots (
  series_id TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  available_at TEXT NOT NULL,
  value REAL NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  PRIMARY KEY (series_id, observed_at, source)
);

CREATE TABLE IF NOT EXISTS crypto_data_quality (
  source TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('OK', 'DEGRADED', 'ERROR')),
  last_success_at TEXT,
  last_error TEXT,
  records_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS crypto_news_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  source TEXT NOT NULL,
  source_tier TEXT NOT NULL CHECK (source_tier IN ('CANONICAL', 'SECONDARY', 'OPTIONAL')),
  published_at TEXT NOT NULL,
  available_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  summary TEXT NOT NULL,
  related_symbols TEXT NOT NULL DEFAULT '',
  classification TEXT NOT NULL DEFAULT 'UNCLASSIFIED' CHECK (
    classification IN ('BRUIT', 'VOLATILITE', 'CHOC_STRUCTUREL', 'UNCLASSIFIED')
  ),
  sentiment_score REAL,
  hypothesis_json TEXT,
  payload_sha256 TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_crypto_news_available ON crypto_news_items(available_at DESC);

CREATE TABLE IF NOT EXISTS crypto_ai_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_key TEXT NOT NULL,
  model_name TEXT NOT NULL,
  prompt_sha256 TEXT NOT NULL,
  input_sha256 TEXT NOT NULL,
  data_cutoff TEXT NOT NULL,
  output_json TEXT NOT NULL,
  shock_direction TEXT NOT NULL,
  shock_magnitude REAL NOT NULL DEFAULT 0,
  abstain INTEGER NOT NULL DEFAULT 0,
  advisory_summary TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS crypto_simulation_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_key TEXT NOT NULL,
  run_type TEXT NOT NULL CHECK (run_type IN ('WALK_FORWARD_ARENA', 'MONTE_CARLO', 'FULL_SUITE')),
  manifest_hash TEXT NOT NULL,
  seed INTEGER NOT NULL,
  data_cutoff TEXT NOT NULL,
  engine_version TEXT NOT NULL,
  params_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- =========================================================================
-- ISOLATED PAPER TRADING LEDGER (100% VIRTUAL SIMULATION, DOUBLE-ENTRY)
-- Cash is stored in micro-USD (1 USD = 1_000_000 micros).
-- Crypto quantities are stored as canonical 8-decimal atomic BigInt strings
-- (1 coin = 100_000_000 atomic units) to prevent IEEE-754 float drift.
-- =========================================================================

CREATE TABLE IF NOT EXISTS paper_accounts (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('CASH', 'ASSET', 'EQUITY', 'EXPENSE', 'PNL'))
);

CREATE TABLE IF NOT EXISTS paper_ledger_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_request_id TEXT NOT NULL UNIQUE,
  entry_type TEXT NOT NULL CHECK (entry_type IN (
    'INITIAL_VIRTUAL_SEED', 'VIRTUAL_DEPOSIT', 'PAPER_BUY', 'PAPER_SELL', 'PAPER_SHORT', 'PAPER_COVER', 'PAPER_RESET'
  )),
  executed_at TEXT NOT NULL,
  description TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_postings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id INTEGER NOT NULL REFERENCES paper_ledger_entries(id),
  account_code TEXT NOT NULL REFERENCES paper_accounts(code),
  debit_micro INTEGER NOT NULL DEFAULT 0 CHECK (debit_micro >= 0),
  credit_micro INTEGER NOT NULL DEFAULT 0 CHECK (credit_micro >= 0),
  asset_key TEXT,
  qty_atomic_delta TEXT NOT NULL DEFAULT '0',
  unit_price_usd REAL NOT NULL DEFAULT 0,
  CHECK (debit_micro > 0 OR credit_micro > 0)
);

CREATE INDEX IF NOT EXISTS idx_paper_postings_entry ON paper_postings(entry_id);

CREATE TABLE IF NOT EXISTS paper_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_request_id TEXT NOT NULL UNIQUE,
  asset_key TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL', 'SHORT', 'COVER')),
  order_type TEXT NOT NULL CHECK (order_type IN ('MARKET', 'LIMIT')),
  status TEXT NOT NULL CHECK (status IN ('NEW', 'OPEN', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED', 'EXPIRED', 'REJECTED')),
  requested_notional_usd REAL NOT NULL CHECK (requested_notional_usd > 0),
  limit_price_usd REAL,
  stop_loss_usd REAL,
  take_profit_usd REAL,
  executed_price_usd REAL,
  filled_qty_atomic TEXT NOT NULL DEFAULT '0',
  fee_usd REAL NOT NULL DEFAULT 0,
  slippage_bps REAL NOT NULL DEFAULT 0,
  regime_at_entry TEXT,
  emotional_tag TEXT NOT NULL DEFAULT 'CALME' CHECK (emotional_tag IN ('CALME', 'PEUR', 'FOMO', 'IMPULSION')),
  rationale TEXT,
  rejection_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_positions (
  asset_key TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'LONG' CHECK (direction IN ('LONG', 'SHORT')),
  qty_atomic TEXT NOT NULL DEFAULT '0',
  avg_entry_price_usd REAL NOT NULL DEFAULT 0,
  cost_basis_micro INTEGER NOT NULL DEFAULT 0,
  stop_loss_usd REAL,
  take_profit_usd REAL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_emotional_checkins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fear_score INTEGER NOT NULL CHECK (fear_score BETWEEN 0 AND 10),
  euphoria_score INTEGER NOT NULL CHECK (euphoria_score BETWEEN 0 AND 10),
  impulse_score INTEGER NOT NULL CHECK (impulse_score BETWEEN 0 AND 10),
  pause_recommended INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_equity_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recorded_at TEXT NOT NULL,
  total_equity_usd REAL NOT NULL,
  cash_usd REAL NOT NULL,
  positions_value_usd REAL NOT NULL,
  profit_usd REAL NOT NULL,
  profit_pct REAL NOT NULL,
  open_positions_count INTEGER NOT NULL DEFAULT 0,
  market_regime TEXT NOT NULL DEFAULT 'NEUTRAL'
);

CREATE INDEX IF NOT EXISTS idx_paper_equity_time ON paper_equity_history(recorded_at);

CREATE TABLE IF NOT EXISTS paper_autopilot_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_at TEXT NOT NULL,
  action_summary TEXT NOT NULL,
  regime TEXT NOT NULL,
  dispersion_pct REAL NOT NULL DEFAULT 0,
  orders_executed INTEGER NOT NULL DEFAULT 0,
  equity_after_usd REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_ai_agent_cycles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_at TEXT NOT NULL,
  brain_used TEXT NOT NULL,
  regime TEXT NOT NULL,
  dispersion_pct REAL NOT NULL,
  context_sha256 TEXT NOT NULL,
  market_thesis TEXT NOT NULL,
  self_critique TEXT NOT NULL,
  decisions_json TEXT NOT NULL,
  actions_json TEXT NOT NULL,
  orders_executed INTEGER NOT NULL DEFAULT 0,
  equity_before_usd REAL NOT NULL,
  equity_after_usd REAL NOT NULL,
  profit_usd REAL NOT NULL,
  profit_pct REAL NOT NULL,
  mascot_line TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS paper_ml_experiences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  asset_key TEXT NOT NULL,
  symbol TEXT NOT NULL,
  decision_action TEXT NOT NULL CHECK (decision_action IN ('BUY', 'SELL', 'SHORT', 'COVER', 'HOLD', 'SKIP')),
  brain_used TEXT NOT NULL,
  entry_price_usd REAL NOT NULL,
  features_json TEXT NOT NULL,
  predicted_prob REAL NOT NULL DEFAULT 0.5,
  evaluated_at TEXT,
  realized_price_usd REAL,
  realized_return_pct REAL,
  outcome_label INTEGER, -- 1 = good decision, 0 = mistake/loss
  mistake_type TEXT, -- NONE, BAD_BUY, PREMATURE_SELL, MISSED_PUMP
  lesson_note TEXT
);

CREATE INDEX IF NOT EXISTS idx_ml_exp_eval ON paper_ml_experiences(evaluated_at, created_at);
`;

export const DEFAULT_PAPER_ACCOUNTS: Array<{
  code: string;
  name: string;
  category: "CASH" | "ASSET" | "EQUITY" | "EXPENSE" | "PNL";
}> = [
  { code: "PAPER_CASH_USD", name: "Cash Virtuel Simulation (USD)", category: "CASH" },
  { code: "PAPER_CRYPTO_ASSETS", name: "Actifs Crypto Simulés (Coût)", category: "ASSET" },
  { code: "PAPER_VIRTUAL_EQUITY", name: "Capital Virtuel Initial & Apports", category: "EQUITY" },
  { code: "PAPER_TRADING_FEES", name: "Frais & Slippage Simulés", category: "EXPENSE" },
  { code: "PAPER_REALIZED_PNL", name: "PnL Réalisé Simulation", category: "PNL" },
];

export type CryptoSector = "MAJOR" | "L1" | "DEFI" | "AI_DEPIN" | "MEME_HIGHBETA" | "OTHER";

export const DEFAULT_CRYPTO_WATCHLIST: Array<{
  assetKey: string;
  symbol: string;
  name: string;
  sector: CryptoSector;
  coingeckoId: string;
  binanceSymbol: string;
  yahooSymbol: string;
  rank: number;
}> = [
  // Majors
  { assetKey: "coingecko:bitcoin:native:-", symbol: "BTC", name: "Bitcoin", sector: "MAJOR", coingeckoId: "bitcoin", binanceSymbol: "BTCUSDT", yahooSymbol: "BTC-USD", rank: 1 },
  { assetKey: "coingecko:ethereum:native:-", symbol: "ETH", name: "Ethereum", sector: "MAJOR", coingeckoId: "ethereum", binanceSymbol: "ETHUSDT", yahooSymbol: "ETH-USD", rank: 2 },
  { assetKey: "coingecko:solana:native:-", symbol: "SOL", name: "Solana", sector: "MAJOR", coingeckoId: "solana", binanceSymbol: "SOLUSDT", yahooSymbol: "SOL-USD", rank: 3 },
  { assetKey: "coingecko:binancecoin:native:-", symbol: "BNB", name: "BNB", sector: "MAJOR", coingeckoId: "binancecoin", binanceSymbol: "BNBUSDT", yahooSymbol: "BNB-USD", rank: 4 },
  { assetKey: "coingecko:ripple:native:-", symbol: "XRP", name: "XRP", sector: "MAJOR", coingeckoId: "ripple", binanceSymbol: "XRPUSDT", yahooSymbol: "XRP-USD", rank: 5 },

  // Layer 1
  { assetKey: "coingecko:sui:native:-", symbol: "SUI", name: "Sui", sector: "L1", coingeckoId: "sui", binanceSymbol: "SUIUSDT", yahooSymbol: "SUI-USD", rank: 6 },
  { assetKey: "coingecko:avalanche-2:native:-", symbol: "AVAX", name: "Avalanche", sector: "L1", coingeckoId: "avalanche-2", binanceSymbol: "AVAXUSDT", yahooSymbol: "AVAX-USD", rank: 7 },
  { assetKey: "coingecko:near:native:-", symbol: "NEAR", name: "NEAR Protocol", sector: "L1", coingeckoId: "near", binanceSymbol: "NEARUSDT", yahooSymbol: "NEAR-USD", rank: 8 },
  { assetKey: "coingecko:the-open-network:native:-", symbol: "TON", name: "Toncoin", sector: "L1", coingeckoId: "the-open-network", binanceSymbol: "TONUSDT", yahooSymbol: "TON11419-USD", rank: 9 },
  { assetKey: "coingecko:aptos:native:-", symbol: "APT", name: "Aptos", sector: "L1", coingeckoId: "aptos", binanceSymbol: "APTUSDT", yahooSymbol: "APT21794-USD", rank: 10 },
  { assetKey: "coingecko:sei-network:native:-", symbol: "SEI", name: "Sei", sector: "L1", coingeckoId: "sei-network", binanceSymbol: "SEIUSDT", yahooSymbol: "SEI-USD", rank: 11 },
  { assetKey: "coingecko:injective-protocol:native:-", symbol: "INJ", name: "Injective", sector: "L1", coingeckoId: "injective-protocol", binanceSymbol: "INJUSDT", yahooSymbol: "INJ-USD", rank: 12 },
  { assetKey: "coingecko:cardano:native:-", symbol: "ADA", name: "Cardano", sector: "L1", coingeckoId: "cardano", binanceSymbol: "ADAUSDT", yahooSymbol: "ADA-USD", rank: 13 },
  { assetKey: "coingecko:cosmos:native:-", symbol: "ATOM", name: "Cosmos", sector: "L1", coingeckoId: "cosmos", binanceSymbol: "ATOMUSDT", yahooSymbol: "ATOM-USD", rank: 14 },

  // DeFi
  { assetKey: "coingecko:aave:native:-", symbol: "AAVE", name: "Aave", sector: "DEFI", coingeckoId: "aave", binanceSymbol: "AAVEUSDT", yahooSymbol: "AAVE-USD", rank: 15 },
  { assetKey: "coingecko:uniswap:native:-", symbol: "UNI", name: "Uniswap", sector: "DEFI", coingeckoId: "uniswap", binanceSymbol: "UNIUSDT", yahooSymbol: "UNI7083-USD", rank: 16 },
  { assetKey: "coingecko:chainlink:native:-", symbol: "LINK", name: "Chainlink", sector: "DEFI", coingeckoId: "chainlink", binanceSymbol: "LINKUSDT", yahooSymbol: "LINK-USD", rank: 17 },
  { assetKey: "coingecko:pendle:native:-", symbol: "PENDLE", name: "Pendle", sector: "DEFI", coingeckoId: "pendle", binanceSymbol: "PENDLEUSDT", yahooSymbol: "PENDLE-USD", rank: 18 },
  { assetKey: "coingecko:lido-dao:native:-", symbol: "LDO", name: "Lido DAO", sector: "DEFI", coingeckoId: "lido-dao", binanceSymbol: "LDOUSDT", yahooSymbol: "LDO-USD", rank: 19 },
  { assetKey: "coingecko:jupiter-exchange-solana:native:-", symbol: "JUP", name: "Jupiter", sector: "DEFI", coingeckoId: "jupiter-exchange-solana", binanceSymbol: "JUPUSDT", yahooSymbol: "JUP-USD", rank: 20 },
  { assetKey: "coingecko:ethena:native:-", symbol: "ENA", name: "Ethena", sector: "DEFI", coingeckoId: "ethena", binanceSymbol: "ENAUSDT", yahooSymbol: "ENA-USD", rank: 21 },

  // AI & DePIN
  { assetKey: "coingecko:render-token:native:-", symbol: "RENDER", name: "Render", sector: "AI_DEPIN", coingeckoId: "render-token", binanceSymbol: "RENDERUSDT", yahooSymbol: "RENDER-USD", rank: 22 },
  { assetKey: "coingecko:bittensor:native:-", symbol: "TAO", name: "Bittensor", sector: "AI_DEPIN", coingeckoId: "bittensor", binanceSymbol: "TAOUSDT", yahooSymbol: "TAO22974-USD", rank: 23 },
  { assetKey: "coingecko:fetch-ai:native:-", symbol: "FET", name: "Artificial Superintelligence (FET)", sector: "AI_DEPIN", coingeckoId: "fetch-ai", binanceSymbol: "FETUSDT", yahooSymbol: "FET-USD", rank: 24 },
  { assetKey: "coingecko:arweave:native:-", symbol: "AR", name: "Arweave", sector: "AI_DEPIN", coingeckoId: "arweave", binanceSymbol: "ARUSDT", yahooSymbol: "AR-USD", rank: 25 },
  { assetKey: "coingecko:worldcoin-wld:native:-", symbol: "WLD", name: "Worldcoin", sector: "AI_DEPIN", coingeckoId: "worldcoin-wld", binanceSymbol: "WLDUSDT", yahooSymbol: "WLD-USD", rank: 26 },
  { assetKey: "coingecko:filecoin:native:-", symbol: "FIL", name: "Filecoin", sector: "AI_DEPIN", coingeckoId: "filecoin", binanceSymbol: "FILUSDT", yahooSymbol: "FIL-USD", rank: 27 },

  // High-Beta & Memes
  { assetKey: "coingecko:dogecoin:native:-", symbol: "DOGE", name: "Dogecoin", sector: "MEME_HIGHBETA", coingeckoId: "dogecoin", binanceSymbol: "DOGEUSDT", yahooSymbol: "DOGE-USD", rank: 28 },
  { assetKey: "coingecko:pepe:native:-", symbol: "PEPE", name: "Pepe", sector: "MEME_HIGHBETA", coingeckoId: "pepe", binanceSymbol: "PEPEUSDT", yahooSymbol: "PEPE24478-USD", rank: 29 },
  { assetKey: "coingecko:dogwifcoin:native:-", symbol: "WIF", name: "dogwifhat", sector: "MEME_HIGHBETA", coingeckoId: "dogwifcoin", binanceSymbol: "WIFUSDT", yahooSymbol: "WIF-USD", rank: 30 },
  { assetKey: "coingecko:bonk:native:-", symbol: "BONK", name: "Bonk", sector: "MEME_HIGHBETA", coingeckoId: "bonk", binanceSymbol: "BONKUSDT", yahooSymbol: "BONK-USD", rank: 31 },
  { assetKey: "coingecko:floki:native:-", symbol: "FLOKI", name: "Floki", sector: "MEME_HIGHBETA", coingeckoId: "floki", binanceSymbol: "FLOKIUSDT", yahooSymbol: "FLOKI-USD", rank: 32 },
];
