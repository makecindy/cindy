import { mkdtemp,writeFile,mkdir,stat,rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn,execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createAsyncQueue } from '../../../../packages/maker-core/src/agents/shared/async-queue.ts';
import { observeSerializedRequest } from '../../../../packages/maker-core/src/request-observation.ts';
import { observeViteBuild } from './build-observation-vite.mjs';
const exec=promisify(execFile),desktop=fileURLToPath(new URL('../../',import.meta.url)),require=createRequire(new URL('../../package.json',import.meta.url));
async function productionTest(args,out,env={}){
  const result=await exec(process.execPath,[require.resolve('vitest/vitest.mjs'),...args],{cwd:desktop,windowsHide:true,timeout:120000,maxBuffer:2*1024*1024,env:{...process.env,...env}});
  await writeFile(out,result.stdout+result.stderr);return {exitCode:0,log:out,command:args,scope:'production entry exercised by existing isolated test; tier and mocks remain as declared by that test'};
}

export async function runTriggerLoad(driver,{out,runId,enabled}){
  if(driver==='outbound'){
    if(!enabled)return {status:'not-measured',reason:'real outbound harness itself includes on/off baselines with wire hash equivalence'};
    const target=path.join(out,'outbound'),script=fileURLToPath(new URL('./collection-outbound-control.mts',import.meta.url));
    const result=await exec(process.execPath,['--import',new URL('../../../../node_modules/tsx/dist/loader.mjs',import.meta.url).href,script,target],{cwd:desktop,windowsHide:true,timeout:120000,maxBuffer:1024*1024,env:{...process.env,CINDY_PERFORMANCE_RUN_ID:runId}});
    await writeFile(path.join(out,'outbound.log'),result.stdout+result.stderr);
    return {scope:'production createOutboundTransport direct/proxy + real local receiver; synthetic valid PNGs, no native provider',receipts:path.join(target,'B-gateway-receipts.json'),observations:path.join(target,'B-outbound-real-path.jsonl')};
  }
  if(driver==='markdown'){
    if(!enabled)return {status:'not-measured',reason:'existing renderer tests own observer configuration'};
    return productionTest(['run','src/renderer/components/chat/__tests__/streamingMarkdownChunks.test.tsx','src/renderer/lib/__tests__/continuousCollection.test.ts','--maxWorkers=1'],path.join(out,'markdown.log'));
  }
  if(driver==='database'){
    const target=path.join(out,enabled?'database-on':'database-off');await mkdir(target);
    const {build}=require('esbuild'),worker=path.join(target,'dbWorker.mjs'),script=path.join(target,'control.cjs');
    await build({entryPoints:[path.join(desktop,'src/main/localDb/worker/dbWorker.ts')],outfile:worker,bundle:true,platform:'node',format:'esm',banner:{js:"import {createRequire as __createNodeRequire} from 'node:module';const require=__createNodeRequire(import.meta.url);"}});
    await build({entryPoints:[fileURLToPath(new URL('./collection-database-control.ts',import.meta.url))],outfile:script,bundle:true,platform:'node',format:'cjs'});
    const result=await exec(process.execPath,[script,target],{cwd:desktop,windowsHide:true,timeout:120000,maxBuffer:1024*1024,env:{...process.env,CINDY_CONTROL_ENABLED:enabled?'1':'0',CINDY_CONTROL_DB_WORKER:worker,CINDY_CONTROL_SQLITE:require.resolve('better-sqlite3'),CINDY_PERFORMANCE_RUN_ID:runId}});
    await writeFile(path.join(target,'execution.log'),result.stdout+result.stderr);
    return {scope:'actual file worker SQLite, synthetic schema 191/500/1000 sessions and140k messages; queue/cursor/clone, no production message-list/render claim',observations:path.join(target,'observations.jsonl'),receipt:path.join(target,'result.json')};
  }
  if(driver==='queue'){
    const q=createAsyncQueue();for(let i=0;i<20000;i++)q.push(i);q.end();let consumed=0,sum=0;for await(const i of q){consumed++;sum+=i;}
    const cancelled=createAsyncQueue();cancelled.push(1);cancelled.clear();cancelled.end();
    return {produced:20000,consumed,sum,cancelledPending:cancelled.pending,entry:'createAsyncQueue'};
  }
  if(['prompt','reasoning'].includes(driver)){
    const sizes=driver==='prompt'?[1,10,100]:[1];let calls=0,bytes=0;
    for(const size of sizes)for(const variant of driver==='reasoning'?['off','low','high']:['A','B','A']){
      const body={model:'synthetic',system:[{type:'text',text:variant.repeat(size),cache_control:{type:'ephemeral'}}],tools:Array.from({length:size},(_,i)=>({name:'synthetic'+i,input_schema:{type:'object'}})),messages:[{role:'user',content:[{type:'text',text:'controlled'}]}],reasoning_effort:driver==='reasoning'?variant:'low'};
      const serialized=JSON.stringify(body);bytes+=Buffer.byteLength(serialized);calls++;
      observeSerializedRequest(serialized,{source:'collection-trigger',operationId:driver,attemptId:driver+'-'+calls,route:'local',requestedReasoning:variant,selection:'explicit'});
    }
    return {calls,serializedBytes:bytes,entry:'observeSerializedRequest'};
  }
  if(driver==='memory'){const before=process.memoryUsage();let js=Array.from({length:1024*1024},(_,i)=>i),native=Buffer.alloc(8*1024*1024,1);const during=process.memoryUsage();const check=js.at(-1)+native[0];js=null;native=null;return {before,during,check,releasedReferences:true,gcForced:false};}
  if(driver==='schema'){if(!enabled)return {status:'not-measured',reason:'existing MCP test owns observer config; no off/on overhead comparison'};return productionTest(['run','src/main/mcp-integrations/__tests__/computer.test.ts','--maxWorkers=1','-t','preserves a structured driver error after discovering output schemas'],path.join(out,'mcp-compile.log'));}
  if(driver==='files'){if(!enabled)return {status:'not-measured',reason:'existing isolated Git harness owns observer config; no off/on overhead comparison'};return productionTest(['run','src/main/git-snapshot/__tests__/collection.git-integration.test.ts','--project=git-integration','--maxWorkers=1'],path.join(out,'git.log'),{CINDY_COLLECTION_B_EVIDENCE_DIR:path.join(out,'git')});}
  if(driver==='lifecycle'){const exits=[];for(const code of [0,3,0]){const child=spawn(process.execPath,['-e','process.exitCode='+code],{windowsHide:true,stdio:'ignore'});const pid=child.pid;const [exitCode,signal]=await once(child,'exit');exits.push({pid,exitCode,signal});}return {exits,scope:'real Node children; not native engines'};}
  if(driver==='build'){if(!enabled)return {status:'not-measured',reason:'Vite adapter observer enabled run only; no paired baseline claim'};return observeViteBuild({entry:fileURLToPath(new URL('../../../../packages/maker-shared/src/performanceObservation.ts',import.meta.url)),out:path.join(out,'build'),runId});}
  if(driver==='integrity'){
    const {scanObservationFiles}=await import('./collection-observations.mjs');const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-trigger-integrity-'));
    try{await writeFile(path.join(dir,'events.jsonl'),'invalid\n'+JSON.stringify({schemaVersion:'collection-v1'})+'\n{}\n{}\n');const result=await scanObservationFiles({raw:dir,files:['events.jsonl'],runId});return {invalid:result.files[0].invalid,issues:result.collectionIssuesByKind,entry:'scanObservationFiles'};}finally{await rm(dir,{recursive:true,force:true});}
  }
  throw Error('No bounded load for '+driver);
}
