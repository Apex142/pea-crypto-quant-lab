import Database from "better-sqlite3";
import { existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { getPgPool } from "../src/lib/crypto/db/pg-pool";
import { readClosedLifecycles, type ClosedLifecycle } from "../src/lib/crypto/execution/trade-lifecycles";
import { getSimulationStart, computeEquityMetrics } from "../src/lib/crypto/quant/equity-metrics";
import { getPaperPortfolioProjection } from "../src/lib/crypto/execution/paper-engine";
import { computeRealizedTradeMetrics } from "../src/lib/crypto/execution/realized-metrics";

function aggregate(rows:ClosedLifecycle[],key:(row:ClosedLifecycle)=>string) {
  const groups=new Map<string,ClosedLifecycle[]>();for(const row of rows){const k=key(row);groups.set(k,[...(groups.get(k)??[]),row]);}
  return [...groups].map(([group,trades])=>{const wins=trades.filter(x=>x.netUsd>0),losses=trades.filter(x=>x.netUsd<0),sum=(a:ClosedLifecycle[])=>a.reduce((s,x)=>s+x.netUsd,0),fees=trades.reduce((s,x)=>s+x.feesUsd,0);return {group,n:trades.length,netUsd:sum(trades),feesUsd:fees,winRate:wins.length/trades.length,profitFactor:losses.length?sum(wins)/-sum(losses):null};}).sort((a,b)=>a.netUsd-b.netUsd);
}
async function main(){
  const cloud=process.argv.includes("--cloud");let db:Database.Database|undefined;
  const selectedFile=process.argv.find(x=>x.startsWith("--file="))?.slice(7);
  let metadata:unknown=null;
  if(cloud){
    if(existsSync(".env.local")) process.loadEnvFile(".env.local");
    const pool=getPgPool();if(!pool) throw new Error("Postgres absent");
    const client=await pool.connect();
    try{await client.query("BEGIN READ ONLY");const query=await client.query<{sqlite_gzip:Buffer;updated_at:Date;revision:string;equity_usd:number;profit_usd:number}>("SELECT sqlite_gzip,updated_at,revision::text,equity_usd,profit_usd FROM crypto_sim_snapshots WHERE id='primary'");
      const row=query.rows[0];if(!row)throw new Error("Snapshot absent");
      metadata={updatedAt:row.updated_at,revision:row.revision,equityUsd:row.equity_usd,profitUsd:row.profit_usd,compressedBytes:row.sqlite_gzip.length};
      const bytes=gunzipSync(row.sqlite_gzip,{maxOutputLength:256*1024*1024});
      if(bytes.length<100||bytes.subarray(0,16).toString("ascii")!=="SQLite format 3\0") throw new Error("Snapshot SQLite invalide");
      // A standalone backup already contains committed pages. Deserialize a private copy without WAL header mode.
      if(bytes[18]===2||bytes[19]===2) bytes[18]=bytes[19]=1;
      db=new Database(bytes,{readonly:true}); db.pragma("query_only=ON");
      try {
        const stats=await client.query(`SELECT pg_database_size(current_database())::text AS database_bytes,current_setting('max_connections') AS connection_limit,(SELECT COUNT(*) FROM pg_stat_activity WHERE datname=current_database())::int AS connections`);
        const tables=await client.query(`SELECT relname AS name,pg_total_relation_size(relid)::text AS total_bytes,n_live_tup AS estimated_rows FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 10`);
        metadata={...metadata as object,postgres:stats.rows[0],largestTables:tables.rows};
      } catch { /* Optional monitoring privileges may be unavailable; snapshot remains readable. */ }
      await client.query("ROLLBACK");
    }finally{client.release();await pool.end();}
  }else{db=new Database(selectedFile??"data/crypto-sim.db",{readonly:true,fileMustExist:true});}
  try{
    const since=getSimulationStart(db),port=getPaperPortfolioProjection(db),trades=readClosedLifecycles(db).filter(t=>t.closedAt>=since);
    const metrics=computeRealizedTradeMetrics(db,since),equity=computeEquityMetrics(db,since,port.initialVirtualEquityUsd,port.totalEquityUsd);
    const cycles=db.prepare("SELECT brain_used,COUNT(*) AS cycles,SUM(orders_executed) AS orders FROM paper_ai_agent_cycles WHERE run_at>=? GROUP BY brain_used").all(since);
    const latest=db.prepare("SELECT MAX(run_at) AS latest FROM paper_ai_agent_cycles").get();
    const range=db.prepare("SELECT interval,COUNT(*) AS bars,MIN(open_time) AS first,MAX(open_time) AS last FROM crypto_bars GROUP BY interval").all();
    const blocked=db.prepare(`SELECT json_extract(features_json,'$._replayPlan.blockReason') AS reason,COUNT(*) AS n FROM paper_ml_experiences WHERE json_valid(features_json) AND json_extract(features_json,'$._replayPlan.blockReason') IS NOT NULL GROUP BY reason ORDER BY n DESC`).all();
    console.log(JSON.stringify({source:cloud?"cloud-read-only":"local-read-only",metadata,integrity:db.pragma("quick_check",{simple:true}),latest,since,portfolio:port,metrics,equity,lifecycles:trades.length,byDirection:aggregate(trades,x=>x.direction),byBrain:aggregate(trades,x=>x.brain),byAsset:aggregate(trades,x=>x.symbol),byExitBrain:aggregate(trades,x=>x.exitBrain??"UNKNOWN"),byExitCategory:aggregate(trades,x=>x.exitCategory??"UNKNOWN"),byDirectionAndEntryBrain:aggregate(trades,x=>`${x.direction}/${x.brain}`),byExitDay:aggregate(trades,x=>x.closedAt.slice(0,10)),allClosedTrades:trades,worst:[...trades].sort((a,b)=>a.netUsd-b.netUsd).slice(0,15),cycles,blocked,range},null,2));
  }finally{db.close();}
}
main().catch(error=>{console.error("Audit interrompu (aucune Ã©criture cloud) :",error?.code??error?.name??"erreur");process.exitCode=1;});


