import { describe, expect, it } from "vitest";
import { entryRiskEnvelope, entrySignalReason } from "../src/lib/crypto/quant/entry-risk-envelope";
import { assessMarketPulse } from "../src/lib/crypto/execution/market-pulse";
import { directionalLossPause, type ClosedLifecycle } from "../src/lib/crypto/execution/trade-lifecycles";
import type { IntradayBreakoutSignal } from "../src/lib/crypto/execution/binance-scanner";
import type { PaperPortfolioProjection } from "../src/lib/crypto/execution/paper-engine";
const portfolio:PaperPortfolioProjection={cashUsd:83.57,initialVirtualEquityUsd:100,totalFeesUsd:4.25,realizedPnlUsd:-12.18,positionsValueUsd:0,totalEquityUsd:83.57,unrealizedPnlUsd:0,drawdownFromInitialPct:-16.43,drawdownPauseActive:false,invariantBalanced:true,positions:[]};
const signal:IntradayBreakoutSignal={assetKey:"crypto:SOL",symbol:"SOL",binanceSymbol:"SOLUSDT",priceUsd:100,change24hPct:4,quoteVolume24hUsd:25e6,rvol1h:2,rsi15m:63,aboveVwap15m:true,atr4hPct:3,aboveEma50_4h:true,breakout4h:true,breakdown4h:false,chandelierStop4h:96,chandelierShortStop4h:104,explosiveScore:90,shortScore:20,action:"BUY_BREAKOUT",reason:"test",return15mPct:0.8,hasCompleteHistory:true};
const setup={portfolio,signal,side:"LONG" as const,orderBook:{spreadBps:2,bidAskImbalance:0.3,top20BidUsd:150000,top20AskUsd:100000},roundTripCostPct:0.35,requestedPct:20,admissibleUsd:4.1785,shadow:true,recentOpening:false};
describe("Recovery and independent shock detection",()=>{
  it("only admits the true minimum under independent recovery risk caps",()=>{
    expect(entryRiskEnvelope(setup).notionalUsd).toBe(5);
    expect(entryRiskEnvelope({...setup,shadow:false}).notionalUsd).toBe(0);
    expect(entryRiskEnvelope({...setup,orderBook:undefined}).notionalUsd).toBe(0);
    expect(entryRiskEnvelope({...setup,recentOpening:true}).notionalUsd).toBe(0);
    expect(entryRiskEnvelope({...setup,signal:{...signal,explosiveScore:70}}).notionalUsd).toBe(0);
    expect(entryRiskEnvelope({...setup,signal:{...signal,chandelierStop4h:101}}).notionalUsd).toBe(0);
    expect(entryRiskEnvelope({...setup,signal:{...signal,chandelierStop4h:90}}).notionalUsd).toBe(0);
    expect(entryRiskEnvelope({...setup,portfolio:{...portfolio,drawdownFromInitialPct:-29}}).notionalUsd).toBe(0);
  });
  it("blocks countertrend shorts and chasing extended longs",()=>{
    expect(entrySignalReason(signal,"SHORT",3)).not.toBeNull();
    expect(entrySignalReason({...signal,change24hPct:31},"LONG",0)).not.toBeNull();
    expect(entrySignalReason(signal,"LONG",0)).toBeNull();
  });
  it("detects large falls, rallies and isolated altcoin impulses, not stale observations",()=>{
    const old={BTCUSDT:100,ETHUSDT:100,SOLUSDT:100,ADAUSDT:100};
    for(const now of [{...old,BTCUSDT:98.5},{...old,BTCUSDT:101.2},{...old,ADAUSDT:96.5}]) expect(assessMarketPulse(old,now,300000).urgent).toBe(true);
    expect(assessMarketPulse(old,{...old,BTCUSDT:100.2},300000).urgent).toBe(false);
    expect(assessMarketPulse(old,{...old,BTCUSDT:95},900000).urgent).toBe(false);
  });
  it("pauses only the direction with three recent net losses",()=>{
    const now=Date.parse("2026-12-24T11:00:00Z");
    const trades:ClosedLifecycle[]=Array.from({length:3},(_,i)=>({symbol:"SOL",direction:"SHORT",openedAt:new Date(now-3600000).toISOString(),closedAt:new Date(now-(3-i)*600000).toISOString(),netUsd:-0.2,feesUsd:.05,brain:"QUANT"}));
    expect(directionalLossPause(trades,"SHORT",now)).toBe(true);
    expect(directionalLossPause(trades,"LONG",now)).toBe(false);
    expect(directionalLossPause(trades,"SHORT",now+3600000)).toBe(false);
  });
});
