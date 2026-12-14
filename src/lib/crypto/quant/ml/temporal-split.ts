import { EMBARGO_MS, TrainingSample } from "./types";

/** Group all assets from one decision window before performing any temporal split. */
export function timeBuckets(samples: TrainingSample[], widthMs = 5 * 60_000): TrainingSample[][] {
  const buckets = new Map<number, TrainingSample[]>();
  for (const s of samples) {
    const key = Math.floor(s.tsMs / widthMs);
    buckets.set(key, [...(buckets.get(key) ?? []), s]);
  }
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([, values]) => values.sort((a, b) => a.tsMs - b.tsMs));
}

export function purgedTemporalSplit(samples: TrainingSample[], fraction: number) {
  const buckets = timeBuckets(samples);
  const split = Math.max(1, Math.min(buckets.length - 1, Math.floor(buckets.length * fraction)));
  const rawTrain = buckets.slice(0, split).flat();
  const test = buckets.slice(split).flat();
  const start = test[0]?.tsMs ?? Infinity;
  const train = rawTrain.filter((s) => Math.max(s.tsMs + EMBARGO_MS, s.evaluatedAtMs) < start);
  return { train, test, purgedCount: rawTrain.length - train.length };
}

/** Select cross-asset timestamp groups whose label intervals do not overlap. */
export function independentLabelBlocks(samples: TrainingSample[]): TrainingSample[][] {
  const blocks: TrainingSample[][] = [];
  let availableAfter = -Infinity;
  for (const bucket of timeBuckets(samples)) {
    if (bucket[0].tsMs <= availableAfter) continue;
    blocks.push(bucket);
    availableAfter = Math.max(...bucket.map((s) => Math.max(s.evaluatedAtMs, s.tsMs + EMBARGO_MS)));
  }
  return blocks;
}
