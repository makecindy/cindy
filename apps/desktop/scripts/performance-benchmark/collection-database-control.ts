// Reuses A's isolated WorkerThreadTransport harness; synthetic tables never touch a client DB.
// Real SQLite/worker/queue/clone boundaries, not a production message-list or renderer receipt.
import fs from 'node:fs';
import path from 'node:path';
import { WorkerThreadTransport } from '../../src/main/localDb/client/WorkerThreadTransport';
import { withDbCollection, noteDbSnapshot } from '../../src/main/localDb/collection';
import { setCollectionSink } from '../../src/main/performance-trace/collection-context';
const out=process.argv[2],enabled=process.env.CINDY_CONTROL_ENABLED==='1';
const records:unknown[]=[],results:unknown[]=[];
setCollectionSink(enabled?e=>records.push(e):undefined);
async function main(){
  const db=new WorkerThreadTransport({workerScriptPath:process.env.CINDY_CONTROL_DB_WORKER!,betterSqliteModulePath:process.env.CINDY_CONTROL_SQLITE!,maxInFlightRpcs:1});
  try{
    await db.send('exec',{sql:'CREATE TABLE collection_sessions(id INTEGER PRIMARY KEY)'});
    await db.send('exec',{sql:'CREATE TABLE collection_messages(id INTEGER PRIMARY KEY, sessionId INTEGER, text TEXT)'});
    for(const count of [191,500,1000]){
      await db.send('exec',{sql:'DELETE FROM collection_sessions'});
      await db.send('exec',{sql:'DELETE FROM collection_messages'});
      await db.send('exec',{sql:`INSERT INTO collection_sessions WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<${count}) SELECT x FROM n`});
      await db.send('exec',{sql:`INSERT INTO collection_messages WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<140000) SELECT x,(x%${count})+1,'synthetic-bounded-message' FROM n`});
      const blocked=db.send('sleep',{ms:40});
      const start=performance.now();
      const page=withDbCollection('collection-control.synthetic-page',{before:'synthetic-cursor'},'db:1000000000000:1',()=>{
        noteDbSnapshot('synthetic-snapshot-'+count);
        return db.send('query',{sql:'SELECT * FROM collection_messages WHERE id > ? ORDER BY id LIMIT 1000',params:[139000]});
      });
      await blocked;const rows=await page as unknown[];
      if(rows.length!==1000)throw Error('synthetic-page-count');
      results.push({sessions:count,messages:140000,returned:rows.length,durationMs:performance.now()-start});
    }
    let failed=false;try{await db.send('query',{sql:'SELECT * FROM absent_table'});}catch{failed=true;}
    if(!failed)throw Error('expected-query-failure');
  }finally{await db.close();setCollectionSink(undefined);}
  fs.mkdirSync(out,{recursive:true});
  fs.writeFileSync(path.join(out,'observations.jsonl'),records.map(record=>JSON.stringify(record)).join('\n')+(records.length?'\n':''));
  fs.writeFileSync(path.join(out,'result.json'),JSON.stringify({enabled,results,scope:'actual file worker and SQLite; synthetic schema/page; no client messages.list/render claim'},null,2));
}
main().catch(error=>{console.error(error);process.exitCode=1;});
