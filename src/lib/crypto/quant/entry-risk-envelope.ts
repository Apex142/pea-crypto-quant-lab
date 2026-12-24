import type { IntradayBreakoutSignal } from "../execution/binance-scanner";
import type { PaperPortfolioProjection } from "../execution/paper-engine";
import type { OrderBookMicro } from "../ai/brains/types";
import { PAPER_MIN_ENTRY_USD } from "../execution/paper-order-policy";
export type Side="LONG"|"SHORT";
export function entrySignalReason(signal:IntradayBreakoutSignal,side:Side,btc24h:number):string|null {
  if(signal.hasCompleteHistory===false||!Number.isFinite(signal.rsi15m)||!Number.isFinite(signal.rvol1h)) return "Historique/indicateurs incomplets";
  if(side==="SHORT") {
    if(btc24h>=1 || signal.action!=="SHORT_BREAKDOWN"||signal.aboveEma50_4h||signal.aboveVwap15m||signal.shortScore<62||signal.rvol1h<1.15||signal.rsi15m<24||signal.rsi15m>55||signal.squeezeState==="SHORT_SQUEEZE_FUEL"||(signal.return15mPct??0)>0.3) return "SHORT non confirmé ou risque de squeeze";
  } else {
    if(!signal.aboveEma50_4h||!signal.aboveVwap15m||signal.explosiveScore<62||signal.rsi15m>84||signal.squeezeState==="LONG_CROWD_TRAP"||signal.change24hPct>28||(signal.return15mPct??0)<-0.8) return "LONG non confirmé ou extension excessive";
  }
  return null;
}
/** Hard stress-risk envelope after all existing sizing reductions. No generic minimum-size rounding. */
export function entryRiskEnvelope(p:{portfolio:PaperPortfolioProjection;signal:IntradayBreakoutSignal;side:Side;orderBook?:OrderBookMicro;roundTripCostPct:number;requestedPct:number;admissibleUsd:number;shadow:boolean;recentOpening:boolean}):{notionalUsd:number;reason:string} {
  const {portfolio:port,signal:s,side,orderBook:ob}=p, eq=port.totalEquityUsd;
  const recovery=port.drawdownFromInitialPct<=-15, stop=side==="LONG"?s.chandelierStop4h:s.chandelierShortStop4h;
  const dist=side==="LONG"?(s.priceUsd-stop)/s.priceUsd:(stop-s.priceUsd)/s.priceUsd;
  const fail=(reason:string)=>({notionalUsd:0,reason});
  if(![eq,s.priceUsd,stop,dist,p.roundTripCostPct,p.admissibleUsd,p.requestedPct,port.cashUsd].every(Number.isFinite)||eq<=0||stop<=0||dist<=0||p.roundTripCostPct<0||p.requestedPct<=0||port.drawdownFromInitialPct<=-28) return fail("Risque/stop invalide ou coupe-circuit");
  const stressedFrac=Math.max(0.025,dist)*1.5+Math.max(0.003,p.roundTripCostPct/100*1.5);
  if(port.positions.some(pos=>pos.stopLossUsd&& (pos.direction==="LONG"?pos.lastPriceUsd<=pos.stopLossUsd:pos.lastPriceUsd>=pos.stopLossUsd))) return fail("Protection prioritaire : stop existant atteint");
  const existingRisk=port.positions.reduce((sum,pos)=>{
    const gap=pos.stopLossUsd&&pos.lastPriceUsd>0?Math.max(0,pos.direction==="LONG"?(pos.lastPriceUsd-pos.stopLossUsd)/pos.lastPriceUsd:(pos.stopLossUsd-pos.lastPriceUsd)/pos.lastPriceUsd):0.25;
    return sum+Math.abs(pos.qty*pos.lastPriceUsd)*(1.5*gap+0.006);
  },0);
  const tradeCap=eq*(recovery?0.0045:0.012)/stressedFrac;
  const totalCap=Math.max(0,eq*(recovery?0.0045:0.03)-existingRisk)/stressedFrac;
  const cap=Math.min(port.cashUsd*0.96,eq*(recovery?0.08:0.20),eq*p.requestedPct/100,tradeCap,totalCap);
  const normal=Math.floor(Math.min(p.admissibleUsd,cap)*100)/100;
  if(recovery){
    const trend=side==="LONG"?s.breakout4h||(s.return15mPct??0)>=0.25:s.breakdown4h||(s.return15mPct??0)<=-0.25;
    const score=side==="LONG"?s.explosiveScore:s.shortScore;
    const bookOk=Boolean(ob&&Number.isFinite(ob.spreadBps)&&ob.spreadBps>=0&&ob.spreadBps<=20&&Number.isFinite(ob.bidAskImbalance)&&(side==="LONG"?ob.bidAskImbalance>=0.05:ob.bidAskImbalance<=-0.05));
    if(port.positions.length||p.recentOpening||!trend||score<80||s.rvol1h<1.5||!bookOk||p.requestedPct<10) return fail("Récupération : une seule position A+, flux/carnet confirmés, pause 60 min");
    // New independent risk policy: exact minimum only if a SHADOW mechanical candidate meets EVERY hard cap.
    if(normal<PAPER_MIN_ENTRY_USD&&p.shadow&&cap>=PAPER_MIN_ENTRY_USD) return {notionalUsd:PAPER_MIN_ENTRY_USD,reason:`Micro-sonde au minimum réel, stress estimé ${(100*PAPER_MIN_ENTRY_USD*stressedFrac/eq).toFixed(2)} % NAV`};
  }
  return normal>=PAPER_MIN_ENTRY_USD?{notionalUsd:normal,reason:`Risque stressé ${(100*normal*stressedFrac/eq).toFixed(2)} % NAV`}:fail(`Taille admissible ${Math.max(0,normal).toFixed(2)} $ < ${PAPER_MIN_ENTRY_USD} $ ; cap risque stressé ${Math.max(0,cap).toFixed(2)} $`);
}
