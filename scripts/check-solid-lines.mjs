import fs from "fs";
import path from "path";

const MAX_LINES = 200;
const SOLID_DIRS = [
  "src/lib/crypto/ai",
  "src/lib/crypto/quant/ml",
  "src/components/crypto/cockpit",
  "src/lib/security",
];
const SOLID_FILES = [
  "src/lib/crypto/quant/online-ml.ts",
  "src/lib/crypto/quant/alpha-ranker.ts",
  "src/lib/crypto/quant/portfolio-optimizer.ts",
  "src/lib/crypto/quant/convexity-accelerator.ts",
  "src/lib/crypto/quant/execution-cost-guard.ts",
  "src/lib/crypto/quant/portfolio-risk-budget.ts",
  "src/lib/crypto/quant/regime-chop-filter.ts",
  "src/lib/crypto/quant/tsmom-forecast.ts",
  "src/lib/crypto/news/feeds.ts",
  "src/lib/crypto/news/shock-detector.ts",
  "src/lib/crypto/news/social-sentiment-scorer.ts",
  "src/lib/crypto/news/social-mood.ts",
  "src/lib/crypto/backtest/dsr-stats.ts",
  "src/lib/crypto/backtest/nested-validator.ts",
  "src/lib/crypto/db/pg-pool.ts",
  "src/lib/crypto/db/cloud-sync.ts",
  "src/lib/crypto/execution/binance-scanner.ts",
  "src/lib/crypto/execution/binance-universe.ts",
  "src/lib/crypto/execution/execution-realism.ts",
  "src/lib/crypto/execution/fast-sentinel.ts",
  "src/lib/crypto/execution/tracker-30d.ts",
  "src/lib/crypto/execution/live-autopilot.ts",
  "src/components/crypto/LiveProfitCockpit.tsx",
  "src/components/crypto/MascotChatOverlay.tsx",
  "src/app/api/crypto/autonomous/route.ts",
  "src/app/api/crypto/cron/route.ts",
  "src/app/api/crypto/chat/route.ts",
  "src/app/api/crypto/social/route.ts",
  "src/app/api/crypto/validate/route.ts",
];

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

const files = Array.from(
  new Set([
    ...SOLID_DIRS.flatMap((d) => walk(path.resolve(d))),
    ...SOLID_FILES.map((f) => path.resolve(f)),
  ])
).filter((f) => fs.existsSync(f));

const violations = [];
for (const file of files) {
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).length;
  const rel = path.relative(process.cwd(), file);
  if (lines > MAX_LINES) {
    violations.push({ rel, lines });
  }
}

if (violations.length > 0) {
  console.error(`SOLID <= ${MAX_LINES} lines check FAILED:`);
  for (const v of violations) {
    console.error(`  - ${v.rel}: ${v.lines} lines (max ${MAX_LINES})`);
  }
  process.exit(1);
}

console.log(`SOLID <= ${MAX_LINES} lines check PASSED across ${files.length} modular files!`);
