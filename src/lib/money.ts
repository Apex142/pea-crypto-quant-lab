/**
 * Strict integer money representation: 1 EUR = 1_000_000 micro-EUR.
 * Eliminates floating-point drift in double-entry accounting.
 */
export const MICRO_EUR = 1_000_000;

export function eurToMicro(eur: number): number {
  if (!Number.isFinite(eur)) {
    throw new Error(`Invalid EUR amount: ${eur}`);
  }
  return Math.round(eur * MICRO_EUR);
}

export function microToEur(micro: number): number {
  return micro / MICRO_EUR;
}

export function formatEur(micro: number, decimals = 2): string {
  const val = micro / MICRO_EUR;
  return new Intl.NumberFormat("fr-FR", {
    style: "currency",
    currency: "EUR",
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(val);
}

export function formatPct(ratio: number, decimals = 2): string {
  const sign = ratio > 0 ? "+" : "";
  return `${sign}${(ratio * 100).toFixed(decimals)} %`;
}

/**
 * BoursoBank PEA (Formule Découverte, brochure 2026):
 * - BoursoMarkets buy: 0 EUR (when active partner)
 * - Standard PEA order: 1.99 EUR up to 500 EUR, 0.60% above, legally capped at 0.50% in PEA.
 */
export function computeBoursoBankFeeMicro(
  notionalMicro: number,
  options: { isBoursoMarketsFreeBuy?: boolean } = {}
): number {
  if (notionalMicro <= 0) return 0;
  if (options.isBoursoMarketsFreeBuy) return 0;

  const legalCapMicro = Math.round(notionalMicro * 0.005); // 0.50% PEA legal cap
  const decouverteMicro =
    notionalMicro <= eurToMicro(500)
      ? eurToMicro(1.99)
      : Math.round(notionalMicro * 0.006);

  return Math.min(legalCapMicro, decouverteMicro);
}
