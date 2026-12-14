import { DEFAULT_CRYPTO_WATCHLIST } from "../db/schema";

const known = new Map<string, string>(DEFAULT_CRYPTO_WATCHLIST.map((asset) => [asset.symbol, asset.sector]));

/** An unclassified asset is not evidence that it shares a sector with every other unknown.
 * Keep its identity separate; position count, covariance and gross exposure remain guarded globally.
 * The curated watchlist remains the source of verified sector classifications.
 */
export function getAssetSector(symbol: string): string {
  const key = symbol.trim().toUpperCase();
  return known.get(key) ?? `UNCLASSIFIED:${key}`;
}
