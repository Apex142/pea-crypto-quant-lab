import { describe, expect, it, vi } from "vitest";
import { openCryptoDatabase } from "../src/lib/crypto/db/client";
import { executePaperOrder,getPaperPortfolioProjection } from "../src/lib/crypto/execution/paper-engine";
import { governedQuantDecision,appendAdvisoryReview } from "../src/lib/crypto/ai/operational-brain";
import { TradingBrainChain } from "../src/lib/crypto/ai/brains/brain-chain";
import type { BrainExecutionContext } from "../src/lib/crypto/ai/brains/types";
import { applyMechanicalProfitLocks,executeValidatedDecisions } from "../src/lib/crypto/ai/risk-guards";
import { readClosedLifecycles,type ClosedLifecycle } from "../src/lib/crypto/execution/trade-lifecycles";
import { realizedEntryReason,recentDirectionalEvidence } from "../src/lib/crypto/quant/realized-entry-policy";
import { trainOnlineMlModel } from "../src/lib/crypto/quant/online-ml";
import type { IntradayBreakoutSignal } from "../src/lib/crypto/execution/binance-scanner";
const signal=(symbol:string,side:"LONG"|"SHORT"="LONG"):IntradayBreakoutSignal=>({assetKey:`crypto:${symbol}`,symbol,binanceSymbol:`${symbol}USDT`,priceUsd:100,change24hPct:side==="LONG"?5:-5,quoteVolume24hUsd:60e6,rvol1h:2,rsi15m:side==="LONG"?62:40,aboveVwap15m:side==="LONG",atr4hPct:3,aboveEma50_4h:side==="LONG",breakout4h:side==="LONG",breakdown4h:side==="SHORT",chandelierStop4h:96,chandelierShortStop4h:104,explosiveScore:side==="LONG"?85:12,shortScore:side==="SHORT"?90:15,action:side==="LONG"?"BUY_BREAKOUT":"SHORT_BREAKDOWN",reason:"evidence",takerBuyPressure:side==="LONG"?.3:-.3,hasCompleteHistory:true});
function context(db:ReturnType<typeof openCryptoDatabase>):BrainExecutionContext{return {prompt:"simulation",portfolio:getPaperPortfolioProjection(db),regime:"ATTACK_HIGH_DISPERSION",dispersionPct:4,btcChange24hPct:0,signals:[...Array.from({length:5},(_,i)=>signal(`L${i}`)),signal("SHORTLEADER","SHORT")],emit:()=>{}};}
describe("Audited execution governance V3",()=>{
  it("keeps independent short candidates when five long candidates occupy the proposal list and ignores external actions",async()=>{
    const db=openCryptoDatabase(":memory:");try {
      const ctx=context(db);const {output,brainUsed}=governedQuantDecision(ctx);
      expect(brainUsed).toBe("QUANT_GOVERNED_V3");expect(output.decisions[0]).toMatchObject({symbol:"SHORTLEADER",action:"SHORT"});
      const original=JSON.stringify(output.decisions);
      const fake={id:"GEMINI",isAvailable:()=>true,deliberate:vi.fn(async()=>({brainUsed:"GEMINI_TEST",output:{...output,regime_assessment:"DEFENSIVE_CASH" as const,decisions:[],self_critique:"contradictory model"}}))};
      const chain=new TradingBrainChain(fake);
      expect(await appendAdvisoryReview(chain,"AUTO",ctx,output)).toBeNull();expect(fake.deliberate).not.toHaveBeenCalled();
      expect(await appendAdvisoryReview(chain,"AUTO",{...ctx,analysisPriority:"emergency"},output)).toBe("GEMINI_TEST");
      expect(JSON.stringify(output.decisions)).toBe(original);expect(output.regime_assessment).toBe("ATTACK_HIGH_DISPERSION");expect(output.self_critique).toContain("Avis IA non");
      const direct=executeValidatedDecisions({db,aiOut:output,brainUsed:"GEMINI_TEST",sigBySym:new Map(),orderBooks:new Map(),mlModel:trainOnlineMlModel(db),currentFearGreed:50,getFeatures:()=>{throw new Error("must not run")}});
      expect(direct.ordersExecuted).toBe(0);expect(direct.actionsExecuted[0]).toContain("non ex");
    }finally{db.close();}
  });
  it("requires independent high-quality evidence in a recently losing direction instead of blocking assets forever",()=>{
    const db=openCryptoDatabase(":memory:");try{
      const now=Date.now(),portfolio=getPaperPortfolioProjection(db),s=signal("SOL");
      const closed:ClosedLifecycle[]=Array.from({length:15},(_,i)=>({symbol:`OLD${i}`,direction:"LONG",openedAt:new Date(now-4*86400000).toISOString(),closedAt:new Date(now-3*86400000+i*60000).toISOString(),netUsd:-.1,feesUsd:.02,brain:"HIST"}));
      expect(recentDirectionalEvidence(closed,"LONG",now).weak).toBe(true);expect(recentDirectionalEvidence(closed,"SHORT",now).weak).toBe(false);
      const p={db,portfolio,signal:s,side:"LONG" as const,closed,now};
      expect(realizedEntryReason(p)).toContain("A+");
      expect(realizedEntryReason({...p,orderBook:{spreadBps:4,bidAskImbalance:.2,top20BidUsd:15000,top20AskUsd:10000}})).toBeNull();
      const recent:ClosedLifecycle={...closed[0],symbol:"SOL",closedAt:new Date(now-60000).toISOString()};
      expect(realizedEntryReason({...p,closed:[recent]})).toContain("r");
      expect(realizedEntryReason({...p,closed:[{...recent,symbol:"OTHER",netUsd:-2}]})).toContain("Budget");
    }finally{db.close();}
  });
  it("applies a rolling entry cap using filled orders, including any earlier engine",()=>{
    const db=openCryptoDatabase(":memory:");try{
      const now=Date.now();
      const asset=db.prepare("SELECT asset_key FROM crypto_assets WHERE symbol='SOL'").get() as {asset_key:string};
      for(let i=0;i<3;i++) executePaperOrder(db,{clientRequestId:`OPEN_${i}`,assetKey:asset.asset_key,symbol:"SOL",side:"BUY",orderType:"MARKET",notionalUsd:5,currentPriceUsd:100,stopLossUsd:96,riskProfile:"CONVEXITY",rationale:"historical"});
      const portfolio={...getPaperPortfolioProjection(db),drawdownFromInitialPct:-16.43};
      expect(realizedEntryReason({db,portfolio,signal:signal("ETH"),side:"LONG",closed:[],now:Date.now()+1000})).toContain("Plafond");
    }finally{db.close();}
  });
  it("checks a real fresh quote against an existing stop before any indicator or model is available",()=>{
    const db=openCryptoDatabase(":memory:");try{
      const asset=db.prepare("SELECT asset_key FROM crypto_assets WHERE symbol='SOL'").get() as {asset_key:string};
      executePaperOrder(db,{clientRequestId:"OPEN_STOP",assetKey:asset.asset_key,symbol:"SOL",side:"BUY",orderType:"MARKET",notionalUsd:10,currentPriceUsd:100,stopLossUsd:96,riskProfile:"CONVEXITY",rationale:"[IA QUANT_GOVERNED_V3] test"});
      const result=applyMechanicalProfitLocks({db,now:new Date().toISOString(),regime:"SENTINEL",quoteOnly:true,sigBySym:new Map([["SOL",{priceUsd:92,quoteVolume24hUsd:100e6}]])});
      expect(result.ordersExecuted).toBe(1);expect(getPaperPortfolioProjection(db).positions).toHaveLength(0);
      const fill=db.prepare("SELECT executed_price_usd,slippage_bps FROM paper_orders WHERE side='SELL'").get() as {executed_price_usd:number;slippage_bps:number};
      expect(fill.slippage_bps).toBe(15);expect(fill.executed_price_usd).toBeCloseTo(92*(1-15/10000),5);
      expect(readClosedLifecycles(db)[0]).toMatchObject({brain:"QUANT_GOVERNED_V3",exitBrain:"MECHANICAL",exitCategory:"GAP_STOP"});
    }finally{db.close();}
  });
});
