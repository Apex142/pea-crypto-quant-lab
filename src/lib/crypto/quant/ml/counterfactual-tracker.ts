import Database from "better-sqlite3";
import { MlFeatureVector } from "./types";
import { recordMlExperience } from "./experience-repo";

/**
 * Shadow Counterfactual Experience Logger (100% compatible with existing Neon SQLite CHECK constraint):
 * Uses decisionAction='SKIP' + brainUsed='...:SHADOW_BLOCKED_SHORT|LONG' + features._shadowBlockedSide
 * so zero schema migration is needed while Bandit & Analytics track blocked trades with ZERO capital risk!
 */
export function recordShadowBlockedExperience(
  db: Database.Database,
  params: {
    assetKey: string;
    symbol: string;
    blockedSide: "LONG" | "SHORT";
    brainUsed: string;
    entryPriceUsd: number;
    features: MlFeatureVector;
    predictedProb: number;
    guardReason: string;
  }
): void {
  try {
    const taggedFeatures = {
      ...params.features,
      _shadowBlockedSide: params.blockedSide,
      _shadowGuardReason: params.guardReason.slice(0, 120),
    } as MlFeatureVector;

    recordMlExperience(db, {
      assetKey: params.assetKey,
      symbol: params.symbol,
      decisionAction: "SKIP",
      positionDirection: params.blockedSide,
      brainUsed: `${params.brainUsed}:SHADOW_BLOCKED_${params.blockedSide}`,
      entryPriceUsd: params.entryPriceUsd,
      features: taggedFeatures,
      predictedProb: params.predictedProb,
    });
  } catch {
    // never let shadow logging interrupt live execution
  }
}
