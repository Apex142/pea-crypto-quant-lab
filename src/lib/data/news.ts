import crypto from "crypto";
import Database from "better-sqlite3";
import Parser from "rss-parser";
import { withImmediateTransaction } from "../db/client";

const rssParser = new Parser({
  timeout: 12000,
  headers: {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    Accept: "application/rss+xml, application/xml, text/xml, */*",
  },
});

export const NEWS_SOURCES: Array<{
  name: string;
  url: string;
  tier: "CANONICAL" | "SECONDARY" | "OPTIONAL";
  limit: number;
}> = [
  // Official Central Banks & Institutions (Canonical)
  {
    name: "Federal Reserve — Politique Monétaire",
    url: "https://www.federalreserve.gov/feeds/press_monetary.xml",
    tier: "CANONICAL",
    limit: 12,
  },
  {
    name: "Federal Reserve — Discours",
    url: "https://www.federalreserve.gov/feeds/speeches.xml",
    tier: "CANONICAL",
    limit: 10,
  },
  {
    name: "BCE — Communiqués",
    url: "https://www.ecb.europa.eu/rss/press.html",
    tier: "CANONICAL",
    limit: 12,
  },
  {
    name: "BCE — Discours & Blog",
    url: "https://www.ecb.europa.eu/rss/blog.html",
    tier: "CANONICAL",
    limit: 10,
  },
  {
    name: "BIS — Banque des Règlements Internationaux",
    url: "https://www.bis.org/doclist/rss_all_categories.rss",
    tier: "CANONICAL",
    limit: 10,
  },

  // Global Markets & Macro Media (Optional)
  {
    name: "CNBC Markets",
    url: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=15839069",
    tier: "OPTIONAL",
    limit: 15,
  },
  {
    name: "CNBC Economy & Fed",
    url: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258",
    tier: "OPTIONAL",
    limit: 15,
  },
  {
    name: "MarketWatch Top Stories",
    url: "https://feeds.content.dowjones.io/public/rss/mw_topstories",
    tier: "OPTIONAL",
    limit: 15,
  },
  {
    name: "MarketWatch MarketPulse",
    url: "https://feeds.content.dowjones.io/public/rss/mw_marketpulse",
    tier: "OPTIONAL",
    limit: 15,
  },
  {
    name: "WSJ Markets",
    url: "https://feeds.a.dj.com/rss/RSSMarketsMain.xml",
    tier: "OPTIONAL",
    limit: 15,
  },
  {
    name: "Investing.com Stock Market",
    url: "https://www.investing.com/rss/news_25.rss",
    tier: "OPTIONAL",
    limit: 15,
  },
  {
    name: "Investing.com Economy",
    url: "https://www.investing.com/rss/news_14.rss",
    tier: "OPTIONAL",
    limit: 15,
  },
  {
    name: "Seeking Alpha Market Currents",
    url: "https://seekingalpha.com/market_currents.xml",
    tier: "OPTIONAL",
    limit: 15,
  },

  // Targeted Google News RSS (FR PEA/Bourse + Reuters/Bloomberg/Tech/Macro)
  {
    name: "Google News FR — Bourse & ETF PEA",
    url: "https://news.google.com/rss/search?q=(Bourse+OR+ETF+OR+PEA+OR+S%26P+500+OR+Nasdaq+OR+BCE+OR+Fed)+when:3d&hl=fr&gl=FR&ceid=FR:fr",
    tier: "OPTIONAL",
    limit: 20,
  },
  {
    name: "Google News FR — Zonebourse & Les Échos",
    url: "https://news.google.com/rss/search?q=(site:zonebourse.com+OR+site:lesechos.fr)+(bourse+OR+Wall+Street+OR+taux+OR+inflation+OR+ETF)+when:4d&hl=fr&gl=FR&ceid=FR:fr",
    tier: "OPTIONAL",
    limit: 20,
  },
  {
    name: "Google News EN — US Markets & Macro",
    url: "https://news.google.com/rss/search?q=(%22S%26P+500%22+OR+%22Nasdaq%22+OR+%22Federal+Reserve%22+OR+%22CPI+inflation%22+OR+%22tariffs%22)+when:2d&hl=en-US&gl=US&ceid=US:en",
    tier: "OPTIONAL",
    limit: 20,
  },
  {
    name: "Google News EN — Reuters & Bloomberg Markets",
    url: "https://news.google.com/rss/search?q=(site:reuters.com+OR+site:bloomberg.com)+(stocks+OR+markets+OR+Fed+OR+yields+OR+semiconductors)+when:3d&hl=en-US&gl=US&ceid=US:en",
    tier: "OPTIONAL",
    limit: 20,
  },
  {
    name: "Google News EN — Big Tech, IA & Semis",
    url: "https://news.google.com/rss/search?q=(Nvidia+OR+Apple+OR+Microsoft+OR+TSMC+OR+semiconductors)+stock+when:3d&hl=en-US&gl=US&ceid=US:en",
    tier: "SECONDARY",
    limit: 15,
  },
];

/**
 * 100% FREE, ZERO-API-KEY Macro Engine replacing FRED API key:
 * 1) Direct public FRED CSV downloads (no API key required!)
 * 2) Official ECB Data Portal (EUR €STR, ECB Deposit Rate, Eurozone HICP Inflation, EUR/USD)
 * 3) Alternative.me Fear & Greed + CNN Fear & Greed (Sentiment proxies)
 */
export async function syncAllFreeMacroData(
  db: Database.Database
): Promise<{ synced: string[]; failed: string[] }> {
  const synced: string[] = [];
  const failed: string[] = [];
  const today = new Date().toISOString().slice(0, 10);

  const upsertMacro = db.prepare(
    `INSERT OR REPLACE INTO macro_series (series_id, obs_date, vintage_date, value, source)
     VALUES (?, ?, ?, ?, ?)`
  );

  // 1. Official ECB Data Portal (100% free, zero key)
  const ecbSeries: Array<{ id: string; url: string }> = [
    {
      id: "ECB_ESTR",
      url: "https://data-api.ecb.europa.eu/service/data/EST/B.EU000A2X2A25.WT?lastNObservations=1&format=jsondata",
    },
    {
      id: "ECB_DEPOSIT_RATE",
      url: "https://data-api.ecb.europa.eu/service/data/FM/D.U2.EUR.4F.KR.DFR.LEV?lastNObservations=1&format=jsondata",
    },
    {
      id: "EUROZONE_CPI_YOY",
      url: "https://data-api.ecb.europa.eu/service/data/ICP/M.U2.N.000000.4.ANR?lastNObservations=1&format=jsondata",
    },
    {
      id: "ECB_EURUSD_FIX",
      url: "https://data-api.ecb.europa.eu/service/data/EXR/D.USD.EUR.SP00.A?lastNObservations=1&format=jsondata",
    },
  ];

  await Promise.all(
    ecbSeries.map(async (s) => {
      try {
        const res = await fetch(s.url, { signal: AbortSignal.timeout(12000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as {
          dataSets?: Array<{ series?: Record<string, { observations?: Record<string, number[]> }> }>;
          structure?: { dimensions?: { observation?: Array<{ values?: Array<{ id?: string }> }> } };
        };
        const series = data.dataSets?.[0]?.series;
        const firstKey = series ? Object.keys(series)[0] : undefined;
        const obsVal = firstKey ? series?.[firstKey]?.observations?.["0"]?.[0] : undefined;
        const obsDate = data.structure?.dimensions?.observation?.[0]?.values?.[0]?.id ?? today;
        if (typeof obsVal !== "number" || !Number.isFinite(obsVal)) throw new Error("No numeric obs");

        withImmediateTransaction(db, () => {
          upsertMacro.run(s.id, obsDate, today, Number(obsVal.toFixed(4)), "ECB_DATA_PORTAL");
        });
        synced.push(s.id);
      } catch {
        failed.push(s.id);
      }
    })
  );

  // 2. Public FRED CSV endpoints (NO API KEY NEEDED!)
  const publicFredCsvSeries: Array<{ id: string; label: string }> = [
    { id: "FEDFUNDS", label: "US_FED_FUNDS" },
    { id: "T10Y2Y", label: "US_CURVE_10Y_2Y" },
    { id: "UNRATE", label: "US_UNEMPLOYMENT" },
    { id: "BAMLH0A0HYM2", label: "US_HY_CREDIT_SPREAD" },
    { id: "CPIAUCSL", label: "US_CPI_INDEX" },
    { id: "M2SL", label: "US_M2_LIQUIDITY" },
  ];

  await Promise.all(
    publicFredCsvSeries.map(async (s) => {
      try {
        const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${s.id}`;
        const res = await fetch(url, {
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
          signal: AbortSignal.timeout(12000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const csv = await res.text();
        const lines = csv.trim().split(/\r?\n/);
        // Find last valid non-missing row
        for (let i = lines.length - 1; i >= 1; i--) {
          const [dateStr, valStr] = lines[i].split(",");
          const num = Number(valStr);
          if (dateStr && valStr && valStr !== "." && Number.isFinite(num)) {
            withImmediateTransaction(db, () => {
              upsertMacro.run(s.label, dateStr.trim(), today, Number(num.toFixed(3)), "FRED_PUBLIC_CSV");
            });
            synced.push(s.label);
            return;
          }
        }
        throw new Error("Empty CSV");
      } catch {
        failed.push(s.label);
      }
    })
  );

  // 3. Sentiment Proxies (100% free, zero key)
  try {
    const fngRes = await fetch("https://api.alternative.me/fng/?limit=1", {
      signal: AbortSignal.timeout(10000),
    });
    if (fngRes.ok) {
      const fngJson = (await fngRes.json()) as { data?: Array<{ value?: string }> };
      const val = Number(fngJson.data?.[0]?.value);
      if (Number.isFinite(val)) {
        withImmediateTransaction(db, () => {
          upsertMacro.run("CRYPTO_FEAR_GREED", today, today, val, "ALTERNATIVE_ME");
        });
        synced.push("CRYPTO_FEAR_GREED");
      }
    }
  } catch {
    failed.push("CRYPTO_FEAR_GREED");
  }

  try {
    const cnnRes = await fetch("https://production.dataviz.cnn.io/index/fearandgreed/graphdata", {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (cnnRes.ok) {
      const cnnJson = (await cnnRes.json()) as { fear_and_greed?: { score?: number } };
      const score = cnnJson.fear_and_greed?.score;
      if (typeof score === "number" && Number.isFinite(score)) {
        withImmediateTransaction(db, () => {
          upsertMacro.run("CNN_FEAR_GREED", today, today, Number(score.toFixed(1)), "CNN_FNG");
        });
        synced.push("CNN_FEAR_GREED");
      }
    }
  } catch {
    failed.push("CNN_FEAR_GREED");
  }

  return { synced, failed };
}

/**
 * Massive multi-source news aggregator (16 RSS feeds + 2 thematic GDELT queries).
 */
export async function syncNewsFeeds(
  db: Database.Database
): Promise<{ inserted: number; totalInDb: number; sourcesOk: string[]; sourcesFailed: string[] }> {
  let inserted = 0;
  const sourcesOk: string[] = [];
  const sourcesFailed: string[] = [];
  const now = new Date().toISOString();

  const insertStmt = db.prepare(
    `INSERT OR IGNORE INTO news_items
     (url, title, source, source_tier, published_at, fetched_at, summary, classification, payload_sha256)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'UNCLASSIFIED', ?)`
  );

  // Run RSS fetches in batches of 6
  const batchSize = 6;
  for (let i = 0; i < NEWS_SOURCES.length; i += batchSize) {
    const batch = NEWS_SOURCES.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (src) => {
        try {
          const feed = await rssParser.parseURL(src.url);
          const items = (feed.items ?? []).slice(0, src.limit);
          withImmediateTransaction(db, () => {
            for (const item of items) {
              const url = (item.link ?? "").trim();
              const title = (item.title ?? "").trim();
              if (!url || !title) continue;
              const summary = (item.contentSnippet ?? item.content ?? "")
                .replace(/<[^>]+>/g, " ")
                .replace(/\s+/g, " ")
                .slice(0, 500)
                .trim();
              const pub = item.isoDate ?? item.pubDate ?? now;
              const hash = crypto
                .createHash("sha256")
                .update(`${url}|${title}|${pub}|${summary}`)
                .digest("hex");
              const res = insertStmt.run(url, title, src.name, src.tier, pub, now, summary, hash);
              if (res.changes > 0) inserted++;
            }
          });
          sourcesOk.push(src.name);
        } catch {
          sourcesFailed.push(src.name);
        }
      })
    );
  }

  // 2 thematic GDELT v2 queries (Macro/Central Banks + Geopolitics/Tariffs/Semis/Energy)
  const gdeltQueries = [
    {
      label: "GDELT Macro & Banques Centrales",
      q: '(%22Federal%20Reserve%22%20OR%20%22ECB%22%20OR%20%22inflation%22%20OR%20%22S%26P%20500%22%20OR%20%22recession%22)%20sourcelang:eng',
    },
    {
      label: "GDELT Géopolitique, Tarifs & Tech",
      q: '(%22tariffs%22%20OR%20%22semiconductors%22%20OR%20%22Nvidia%22%20OR%20%22oil%20prices%22%20OR%20%22geopolitical%22)%20sourcelang:eng',
    },
  ];

  await Promise.all(
    gdeltQueries.map(async (gq) => {
      try {
        const gdeltUrl = `https://api.gdeltproject.org/api/v2/doc/doc?query=${gq.q}&mode=ArtList&maxrecords=15&format=json&sort=DateDesc`;
        const res = await fetch(gdeltUrl, { signal: AbortSignal.timeout(12000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as {
          articles?: Array<{ url?: string; title?: string; domain?: string; seendate?: string }>;
        };
        withImmediateTransaction(db, () => {
          for (const a of json.articles ?? []) {
            if (!a.url || !a.title) continue;
            const pub = a.seendate ?? now;
            const summary = `Signal secondaire GDELT (${a.domain ?? "web"}) — à corroborer.`;
            const hash = crypto.createHash("sha256").update(`${a.url}|${a.title}|${pub}`).digest("hex");
            const r = insertStmt.run(a.url, a.title, `GDELT • ${a.domain ?? "web"}`, "SECONDARY", pub, now, summary, hash);
            if (r.changes > 0) inserted++;
          }
        });
        sourcesOk.push(gq.label);
      } catch {
        sourcesFailed.push(gq.label);
      }
    })
  );

  // Ensure upcoming macro events exist
  const evCount = (db.prepare("SELECT COUNT(*) AS c FROM macro_events").get() as { c: number }).c;
  if (evCount === 0) {
    withImmediateTransaction(db, () => {
      const evStmt = db.prepare(
        `INSERT OR IGNORE INTO macro_events (event_type, event_timestamp_utc, archived_at, source_url, title)
         VALUES (?, ?, ?, ?, ?)`
      );
      evStmt.run(
        "FOMC",
        "2026-12-09T19:00:00Z",
        now,
        "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm",
        "Décision FOMC — Réserve Fédérale US"
      );
      evStmt.run(
        "CPI_US",
        "2026-12-10T13:30:00Z",
        now,
        "https://www.bls.gov/schedule/news_release/cpi.htm",
        "Publication CPI US (Inflation — BLS)"
      );
      evStmt.run(
        "ECB",
        "2026-12-17T13:15:00Z",
        now,
        "https://www.ecb.europa.eu/press/calendars/mgcgc/html/index.en.html",
        "Décision de politique monétaire — BCE"
      );
    });
  }

  const totalInDb = (db.prepare("SELECT COUNT(*) AS c FROM news_items").get() as { c: number }).c;
  return { inserted, totalInDb, sourcesOk, sourcesFailed };
}
