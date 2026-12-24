import { ensurePgTables, getPgPool } from "../db/pg-pool";
import { isInstitutionalSpotUsdtSymbol } from "./binance-universe";
export type PulseQuotes = Record<string, number>;
export interface MarketPulse { urgent: boolean; impulses: Record<string, number>; reason: string; hasOpenPositions: boolean; }
const ANCHORS = new Set(["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT"]);
export function assessMarketPulse(previous: PulseQuotes, current: PulseQuotes, elapsedMs: number): Omit<MarketPulse,"hasOpenPositions"> {
  const impulses: Record<string,number> = {};
  if (elapsedMs < 120_000 || elapsedMs > 12 * 60_000) return { urgent:false, impulses, reason:"Référence temporelle indisponible" };
  for (const [symbol,price] of Object.entries(current)) {
    const before=previous[symbol];
    if (Number.isFinite(before) && before>0 && Number.isFinite(price) && price>0) impulses[symbol]=(price/before-1)*100;
  }
  const btc=Math.abs(impulses.BTCUSDT ?? 0), eth=Math.abs(impulses.ETHUSDT ?? 0), sol=Math.abs(impulses.SOLUSDT ?? 0);
  const strongest=Object.entries(impulses).filter(([symbol])=>!ANCHORS.has(symbol)).sort((a,b)=>Math.abs(b[1])-Math.abs(a[1]))[0];
  const breadth=Object.values(impulses).filter(x=>Math.abs(x)>=1.5).length;
  const urgent=btc>=0.75 || eth>=1.15 || sol>=1.5 || breadth>=6 || Math.abs(strongest?.[1]??0)>=3;
  return { urgent, impulses, reason: urgent ? `Impulsion marché : BTC ${btc.toFixed(2)} %, ETH ${eth.toFixed(2)} %, ${strongest?.[0]??"-"} ${(strongest?.[1]??0).toFixed(2)} %` : "Marché calme" };
}
export async function probeCloudMarket(): Promise<MarketPulse | null> {
  const pool=getPgPool(); if(!pool) return null;
  await ensurePgTables(pool);
  const res=await fetch("https://data-api.binance.vision/api/v3/ticker/24hr",{signal:AbortSignal.timeout(6000)});
  if(!res.ok) throw new Error("Market pulse indisponible");
  const raw=await res.json() as Array<{symbol:string;lastPrice:string;quoteVolume:string;count:number}>;
  if(!Array.isArray(raw)) throw new Error("Market pulse invalide");
  const current:PulseQuotes={};
  for (const q of raw) {
    const price=Number(q.lastPrice), vol=Number(q.quoteVolume);
    if (Number.isFinite(price)&&price>0&&(ANCHORS.has(q.symbol)||(vol>=5_000_000&&isInstitutionalSpotUsdtSymbol(q.symbol,vol,Number(q.count))))) current[q.symbol]=price;
  }
  if(!current.BTCUSDT||Object.keys(current).length<10) throw new Error("Cotations pulse incomplètes");
  const now=Date.now(), client=await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO crypto_market_pulse(id,sampled_at,prices) VALUES ('primary',0,'{}') ON CONFLICT DO NOTHING");
    const row=await client.query<{sampled_at:string;prices:PulseQuotes}>("SELECT sampled_at,prices FROM crypto_market_pulse WHERE id='primary' FOR UPDATE");
    const old=row.rows[0], elapsed=now-Number(old.sampled_at);
    const pulse=assessMarketPulse(old.prices,current,elapsed);
    if(elapsed>=120_000) await client.query("UPDATE crypto_market_pulse SET sampled_at=$1,prices=$2 WHERE id='primary'",[now,JSON.stringify(current)]);
    const status=await client.query<{open_positions:number}>("SELECT open_positions FROM crypto_sim_snapshots WHERE id='primary'");
    await client.query("COMMIT");
    return {...pulse,hasOpenPositions:(status.rows[0]?.open_positions??0)>0};
  } catch(e) { await client.query("ROLLBACK").catch(()=>undefined);throw e; } finally {client.release();}
}
