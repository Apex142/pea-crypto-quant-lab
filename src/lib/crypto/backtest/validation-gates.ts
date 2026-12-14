import type { MultiYearScenarioMetrics } from "./dsr-stats";

export interface RobustnessScenario {
  stressed2xReturnPct: number;
  stressed2xSharpe: number;
  stressed2xLcb95Pct: number;
  stressed2xDsr: number;
  passesRobustnessGate: boolean;
}

/** A favorable backtest is not a validation of another trading policy. Every gate
 * is explicit so callers cannot bypass missing robustness runs with an empty array.
 */
export function assessHistoricalValidation(params: {
  normal: MultiYearScenarioMetrics;
  stressed: MultiYearScenarioMetrics;
  leaveOneOut: RobustnessScenario[];
  evaluatedDays: number;
  assets: number;
}) {
  const sufficientHistory = params.evaluatedDays >= 365 && params.assets >= 3;
  const looPerformed = params.leaveOneOut.length >= 3;
  const looRobust = looPerformed && params.leaveOneOut.every((row) => row.passesRobustnessGate
    && row.stressed2xReturnPct > 0 && row.stressed2xSharpe >= 0.8
    && row.stressed2xLcb95Pct > 0 && row.stressed2xDsr >= 0.85);
  const normalRobust = params.normal.passesInstitutionalGate && params.normal.bootstrapDailyLcb95Pct > 0;
  const stressedRobust = params.stressed.passesInstitutionalGate && params.stressed.bootstrapDailyLcb95Pct > 0;
  const verdict = sufficientHistory && normalRobust && stressedRobust && looRobust
    ? "VALIDATED_EDGE_2X" as const
    : sufficientHistory && normalRobust ? "MARGINAL_EDGE_1X_ONLY" as const : "NO_ROBUST_EDGE" as const;
  return { verdict, validationChecks: [
    { label: "Au moins 365 rendements quotidiens et 3 actifs", passed: sufficientHistory },
    { label: "Scénario 1× : DSR, profit factor et borne bootstrap positive", passed: normalRobust },
    { label: "Scénario 2× : DSR, profit factor et borne bootstrap positive", passed: stressedRobust },
    { label: "Au moins 3 exclusions réellement simulées", passed: looPerformed },
    { label: "Chaque exclusion conserve les critères statistiques aux coûts 2×", passed: looRobust },
  ] };
}
