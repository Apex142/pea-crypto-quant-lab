import type Database from "better-sqlite3";
import { withCryptoTransaction } from "../db/client";
import { PAPER_DEFAULT_HALF_SPREAD_BPS, PAPER_MIN_ENTRY_USD, PAPER_TAKER_FEE_BPS } from "./paper-order-policy";

export type ExchangeVenueId =
  | "OKX_EUROPE_SPOT"
  | "BYBIT_EU_SPOT"
  | "BITVAVO_EU_SPOT"
  | "KRAKEN_PRO_SPOT"
  | "COINBASE_ADV_SPOT"
  | "BINANCE_GLOBAL_REF";

export interface ExchangeVenueProfile {
  id: ExchangeVenueId;
  label: string;
  shortLabel: string;
  franceLegalMiCA: boolean;
  regulator: string;
  makerFeeBps: number;
  takerFeeBps: number;
  defaultHalfSpreadBps: number;
  minOrderUsd: number;
  allowShort: boolean;
  apiCost: "GRATUIT";
  quoteCurrency: "USDC/EUR" | "EUR" | "USDT (ref)";
  notes: string;
}

export const EXCHANGE_VENUES: Readonly<Record<ExchangeVenueId, ExchangeVenueProfile>> = {
  OKX_EUROPE_SPOT: {
    id: "OKX_EUROPE_SPOT",
    label: "OKX Europe Spot (MiCA France)",
    shortLabel: "OKX EU",
    franceLegalMiCA: true,
    regulator: "MFSA Malte (passeport MiCA UE)",
    makerFeeBps: 10,
    takerFeeBps: 20,
    defaultHalfSpreadBps: 5,
    minOrderUsd: 5,
    allowShort: false,
    apiCost: "GRATUIT",
    quoteCurrency: "USDC/EUR",
    notes: "Spot-only réel UE : 0,10 % Maker / 0,20 % Taker, min ~5 €, aucun SHORT ni levier.",
  },
  BYBIT_EU_SPOT: {
    id: "BYBIT_EU_SPOT",
    label: "Bybit EU Spot (MiCA France)",
    shortLabel: "Bybit EU",
    franceLegalMiCA: true,
    regulator: "FMA Autriche (passeport MiCA UE)",
    makerFeeBps: 10,
    takerFeeBps: 10,
    defaultHalfSpreadBps: 5,
    minOrderUsd: 5,
    allowShort: false,
    apiCost: "GRATUIT",
    quoteCurrency: "USDC/EUR",
    notes: "Spot-only réel UE : 0,10 % Maker / 0,10 % Taker (VIP 0), min ~5 €, aucun SHORT.",
  },
  BITVAVO_EU_SPOT: {
    id: "BITVAVO_EU_SPOT",
    label: "Bitvavo Spot EUR (MiCA France)",
    shortLabel: "Bitvavo",
    franceLegalMiCA: true,
    regulator: "DNB Pays-Bas (MiCA UE)",
    makerFeeBps: 15,
    takerFeeBps: 25,
    defaultHalfSpreadBps: 6,
    minOrderUsd: 5,
    allowShort: false,
    apiCost: "GRATUIT",
    quoteCurrency: "EUR",
    notes: "Spot-only EUR : 0,15 % Maker / 0,25 % Taker, min 5 €, API REST/WS gratuite.",
  },
  KRAKEN_PRO_SPOT: {
    id: "KRAKEN_PRO_SPOT",
    label: "Kraken Pro Spot (MiCA France)",
    shortLabel: "Kraken Pro",
    franceLegalMiCA: true,
    regulator: "Central Bank of Ireland (MiCA UE)",
    makerFeeBps: 25,
    takerFeeBps: 40,
    defaultHalfSpreadBps: 5,
    minOrderUsd: 10,
    allowShort: false,
    apiCost: "GRATUIT",
    quoteCurrency: "USDC/EUR",
    notes: "Spot-only UE : 0,25 % Maker / 0,40 % Taker, min ~10 €, coût AR ~0,90 %.",
  },
  COINBASE_ADV_SPOT: {
    id: "COINBASE_ADV_SPOT",
    label: "Coinbase Advanced Spot (MiCA France)",
    shortLabel: "Coinbase Adv",
    franceLegalMiCA: true,
    regulator: "UE MiCA",
    makerFeeBps: 25,
    takerFeeBps: 50,
    defaultHalfSpreadBps: 5,
    minOrderUsd: 5,
    allowShort: false,
    apiCost: "GRATUIT",
    quoteCurrency: "USDC/EUR",
    notes: "Spot-only UE : 0,25 % Maker / 0,50 % Taker, min ~2–5 €, coût AR ~1,10 %.",
  },
  BINANCE_GLOBAL_REF: {
    id: "BINANCE_GLOBAL_REF",
    label: "Binance Global Ref (Labo — fermé en France)",
    shortLabel: "Labo 10bps",
    franceLegalMiCA: false,
    regulator: "Hors UE (Binance France fermé fin 2026)",
    makerFeeBps: PAPER_TAKER_FEE_BPS,
    takerFeeBps: PAPER_TAKER_FEE_BPS,
    defaultHalfSpreadBps: PAPER_DEFAULT_HALF_SPREAD_BPS,
    minOrderUsd: PAPER_MIN_ENTRY_USD,
    allowShort: true,
    apiCost: "GRATUIT",
    quoteCurrency: "USDT (ref)",
    notes: "Référence comparative labo (10 bps, SHORT 1×) — non connectable depuis la France.",
  },
};

export function isValidExchangeVenueId(v: string): v is ExchangeVenueId {
  return Object.prototype.hasOwnProperty.call(EXCHANGE_VENUES, v);
}

export function getActiveExchangeVenue(db: Database.Database): ExchangeVenueProfile {
  try {
    const row = db.prepare("SELECT value FROM crypto_config WHERE key = 'exchange_venue_id'").get() as { value?: string } | undefined;
    if (row?.value && isValidExchangeVenueId(row.value)) return EXCHANGE_VENUES[row.value];
  } catch { /* minimal test DBs */ }
  return EXCHANGE_VENUES.BINANCE_GLOBAL_REF;
}

export function setActiveExchangeVenue(db: Database.Database, venueId: ExchangeVenueId): ExchangeVenueProfile {
  const now = new Date().toISOString();
  withCryptoTransaction(db, () => {
    db.prepare(
      `INSERT INTO crypto_config (key, value, updated_at) VALUES ('exchange_venue_id', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(venueId, now);
  });
  return EXCHANGE_VENUES[venueId];
}
