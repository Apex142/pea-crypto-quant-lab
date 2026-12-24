import type Database from "better-sqlite3";
import type { IntradayBreakoutSignal } from "../execution/binance-scanner";
import type { PaperPortfolioProjection } from "../execution/paper-engine";
import type { ClosedLifecycle } from "../execution/trade-lifecycles";
import type { OrderBookMicro } from "../ai/brains/types";

const DAY=86_400_000, HOUR=3_600_000;
export function recentDirectionalEvidence(trades:ClosedLifecycle[],direction:"LONG"|"SHORT",now=Date.now()) {
  const sample=trades.filter(t=>t.direction===direction&&Date.parse(t.closedAt)<=now&&Date.parse(t.closedAt)>=now-14*DAY)
    .sort((a,b)=>a.closedAt.localeCompare(b.closedAt)).slice(-30);
  const wins=sample.reduce((s,t)=>s+Math.max(0,t.netUsd),0), losses=sample.reduce((s,t)=>s+Math.max(0,-t.netUsd),0);
  const profitFactor=losses>0?wins/losses:null;
  return {n:sample.length,profitFactor,weak:sample.length>=12&&profitFactor!==null&&profitFactor<0.8&&wins<losses};
}
/** No permanent asset blacklist: stricter evidence only while the rolling realized direction underperforms. */
export function realizedEntryReason(p:{db:Database.Database;portfolio:PaperPortfolioProjection;signal:IntradayBreakoutSignal;side:"LONG"|"SHORT";orderBook?:OrderBookMicro;closed:ClosedLifecycle[];now?:number}):string|null {
  const {db,portfolio,signal:s,side,orderBook:ob,closed}=p;const now=p.now??Date.now();
  const recovery=portfolio.drawdownFromInitialPct<=-15;
  const openings=db.prepare(`SELECT created_at FROM paper_orders WHERE status='FILLED' AND side IN ('BUY','SHORT') AND created_at>=? AND created_at<=?`).all(new Date(now-DAY).toISOString(),new Date(now).toISOString()) as {created_at:string}[];
  if(openings.length>=(recovery?3:6)) return "Plafond glissant d'entrées 24 h atteint";
  if(openings.filter(o=>Date.parse(o.created_at)>=now-HOUR).length>=2) return "Deux entrées au maximum par heure";
  const dayNet=closed.filter(t=>Date.parse(t.closedAt)>=now-DAY&&Date.parse(t.closedAt)<=now).reduce((sum,t)=>sum+t.netUsd,0);
  if(dayNet<=-portfolio.totalEquityUsd*(recovery?0.009:0.015)) return "Budget de pertes réalisées 24 h épuisé";
  const last=closed.filter(t=>t.symbol.toUpperCase()===s.symbol.toUpperCase()&&Date.parse(t.closedAt)<=now).sort((a,b)=>b.closedAt.localeCompare(a.closedAt))[0];
  if(last&&now-Date.parse(last.closedAt)<(last.netUsd<0?90:30)*60_000) return "Pause de réentrée après clôture";
  const recent=recentDirectionalEvidence(closed,side,now);
  if(recovery||recent.weak){
    const long=side==="LONG",score=long?s.explosiveScore:s.shortScore;
    const trend=long?s.breakout4h||(s.return15mPct??0)>=0.25:s.breakdown4h||(s.return15mPct??0)<=-0.25;
    const flow=Number.isFinite(s.takerBuyPressure)&&(long?s.takerBuyPressure!>=0.05:s.takerBuyPressure!<=-0.05);
    const book=Boolean(ob&&Number.isFinite(ob.spreadBps)&&ob.spreadBps>=0&&ob.spreadBps<=20&&Number.isFinite(ob.bidAskImbalance)&&(long?ob.bidAskImbalance>=0.05:ob.bidAskImbalance<=-0.05));
    if(s.action!==(long?"BUY_BREAKOUT":"SHORT_BREAKDOWN")||score<80||s.rvol1h<1.5||s.quoteVolume24hUsd<5e6||!trend||!flow||!book) return "Direction en récupération : signal A+, flux exécutés et carnet réels requis";
  }
  return null;
}
