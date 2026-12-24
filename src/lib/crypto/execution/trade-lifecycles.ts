import type Database from "better-sqlite3";
export interface ClosedLifecycle { symbol:string; direction:"LONG"|"SHORT"; openedAt:string; closedAt:string; netUsd:number; feesUsd:number; brain:string; exitReason?:string; exitBrain?:string; exitCategory?:string; }
function orderBrain(rationale:string,clientRequestId:string):string {
  const match=/^\[IA ([A-Za-z0-9._-]+)/.exec(rationale)?.[1];
  if(match)return match;
  if(clientRequestId.startsWith("AI_MECH_")) return "MECHANICAL";
  if(clientRequestId.startsWith("CONVEX")) return "CONVEX";
  if(clientRequestId.startsWith("AUTOPILOT")) return "AUTOPILOT";
  return "OTHER";
}
function exitCategory(rationale:string,clientRequestId:string):string {
  const combined=`${clientRequestId} ${rationale}`;
  if(/GAP/.test(combined))return "GAP_STOP";
  if(/AI_MECH_STOP|R-Unit|Chandelier Stop/i.test(combined))return "STOP";
  if(/anti.squeeze|short squeeze/i.test(combined))return "SQUEEZE";
  if(/AI_MECH_BEAR|Protection cash|Bouclier Bear/i.test(combined))return "DEFENSIVE";
  if(/CONVEX_ROT|Rotation/i.test(combined))return "ROTATION";
  return "DISCRETIONARY_OR_OTHER";
}
/** Actual filled orders with ledger P&L, including entry and exit fees; partial closes remain one lifecycle. */
export function readClosedLifecycles(db:Database.Database): ClosedLifecycle[] {
  const rows=db.prepare(`SELECT o.asset_key,o.symbol,o.side,o.filled_qty_atomic,o.created_at,o.client_request_id,o.rationale,e.id AS entry_id,
    COALESCE(SUM(CASE WHEN p.account_code='PAPER_TRADING_FEES' THEN p.debit_micro-p.credit_micro ELSE 0 END),0) AS fees,
    COALESCE(SUM(CASE WHEN p.account_code='PAPER_REALIZED_PNL' THEN p.credit_micro-p.debit_micro ELSE 0 END),0) AS pnl
    FROM paper_orders o LEFT JOIN paper_ledger_entries e ON e.client_request_id=o.client_request_id
    LEFT JOIN paper_postings p ON p.entry_id=e.id WHERE o.status='FILLED' GROUP BY o.id ORDER BY o.created_at,o.id`).all() as Array<{asset_key:string;symbol:string;side:string;filled_qty_atomic:string;created_at:string;client_request_id:string;rationale:string|null;entry_id:number|null;fees:number;pnl:number}>;
  const open=new Map<string,{qty:bigint;trade:ClosedLifecycle}>(), closed:ClosedLifecycle[]=[];
  for(const row of rows){
    let qty:bigint;try{qty=BigInt(row.filled_qty_atomic);}catch{continue;}
    if(qty<=0n||row.entry_id===null) continue;
    if(row.side==="BUY"||row.side==="SHORT"){
      const direction=row.side==="BUY"?"LONG":"SHORT";
      const item=open.get(row.asset_key)??{qty:0n,trade:{symbol:row.symbol,direction,openedAt:row.created_at,closedAt:"",netUsd:0,feesUsd:0,brain:orderBrain(row.rationale??"",row.client_request_id)}};
      if(item.trade.direction!==direction) continue;
      item.qty+=qty;item.trade.feesUsd+=row.fees/1e6;item.trade.netUsd-=row.fees/1e6;open.set(row.asset_key,item);
    } else {
      const item=open.get(row.asset_key);
      if(!item||qty>item.qty||(row.side==="SELL"?"LONG":"SHORT")!==item.trade.direction) continue;
      item.qty-=qty;item.trade.feesUsd+=row.fees/1e6;item.trade.netUsd+=(row.pnl-row.fees)/1e6;
      if(item.qty===0n){item.trade.closedAt=row.created_at;item.trade.exitReason=(row.rationale??row.client_request_id).slice(0,400);item.trade.exitBrain=orderBrain(row.rationale??"",row.client_request_id);item.trade.exitCategory=exitCategory(row.rationale??"",row.client_request_id);closed.push(item.trade);open.delete(row.asset_key);}
    }
  }
  return closed;
}
export function directionalLossPause(trades:ClosedLifecycle[], direction:"LONG"|"SHORT", now=Date.now()):boolean {
  const recent=trades.filter(t=>t.direction===direction&&Date.parse(t.closedAt)<=now&&Date.parse(t.closedAt)>=now-4*3600_000).slice(-3);
  return recent.length===3&&recent.every(t=>t.netUsd<0)&&now-Date.parse(recent[2].closedAt)<60*60_000;
}
