/** Read-only replay of centralized S4/S5 originals; write a fresh verification artifact. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {readFile,writeFile,readdir,realpath} from 'node:fs/promises';
import path from 'node:path';
import {validateResourceTrial} from './process-resource-observation.mjs';
const [rootArg,outputArg]=process.argv.slice(2);assert(rootArg&&outputArg,'Expected BATCH_DIRECTORY NEW_VERIFICATION.json');
const root=await realpath(rootArg);const json=async f=>JSON.parse(await readFile(f,'utf8'));
const hashBytes=b=>createHash('sha256').update(b).digest('hex');const hash=async f=>{const h=createHash('sha256');for await(const b of createReadStream(f))h.update(b);return h.digest('hex');};
const inside=async(parent,f)=>{const p=await realpath(f),rel=path.relative(parent,p);assert(rel&&!rel.startsWith('..')&&!path.isAbsolute(rel),'path outside evidence');return p;};
const rows=b=>{const s=b.toString('utf8');assert(!s||s.endsWith('\n'));return s.trim()?s.trim().split('\n').map(JSON.parse):[];};
const execution=await json(path.join(root,'short-execution.json'));assert(execution.finishedUtc,'Batch unfinished');
const result={schema:'cindy-s4-s5-central-verification',executionSha256:await hash(path.join(root,'short-execution.json')),jobs:[],issues:[],files:[],denominator:{planned:44,dispatched:execution.jobs.length,passed:0,failed:0,warmup:0,measured:0,growthTurns:0,resourceSessions:0,resourceCompleted:0,resourceFailed:0,resourceTimeout:0},growthSummary:[],resourceSummary:[]};
async function bind(file,kind){result.files.push({file:path.relative(root,file).replaceAll('\\','/'),kind,sha256:await hash(file)});}
const growth=[],resources=[];
for(const j of execution.jobs){const v={id:j.id,role:j.role,engine:j.engine,passed:false};result.jobs.push(v);try{
 const dir=await inside(root,j.outputDirectory),file=path.join(dir,'report.json'),r=await json(file);await bind(file,'report');assert.equal(await hash(file),j.reportSha256);assert(j.passed&&r.passed,'Collector rejected');assert(j.sourcesStable);assert.equal(r.sourceBefore,r.sourceAfter);assert.equal(r.binaryBefore,r.binaryAfter);
 if(j.group==='S4'){
  assert.equal(r.turnsPlanned,50);assert.equal(r.turns.length,50);assert(r.cleanupSucceeded&&r.processesExited&&r.closePrefixPreserved);assert(r.processes.length&&r.processes.every(p=>p.unregistered));assert.equal(r.compactionEvents,0);assert.equal(r.failureEvents,0);
  const native=await inside(dir,r.sessionFile),bytes=await readFile(native);await bind(native,'synthetic-native-original');assert.equal(hashBytes(bytes),r.afterCloseSha256);let cursor=r.initialBytes;const ids=new Set();
  for(let i=0;i<50;i++){const t=r.turns[i],turnFile=path.join(dir,`turn-${i+1}.json`);assert.deepEqual(await json(turnFile),t);await bind(turnFile,'turn-metadata');assert.equal(t.turn,i+1);assert.equal(t.beforeBytes,cursor);assert.equal(t.afterBytes-t.beforeBytes,t.deltaBytes);assert.equal(t.terminal,'completed');assert.equal(t.compactionEntries,0);const delta=bytes.subarray(t.beforeBytes,t.afterBytes);assert.equal(hashBytes(delta),t.deltaSha256);assert.equal(hashBytes(bytes.subarray(0,t.afterBytes)),t.fileSha256);
   const entries=rows(delta);const assistants=entries.filter(e=>r.engine==='codex'?e.type==='response_item'&&e.payload?.role==='assistant':e.type==='assistant');assert.equal(assistants.length,1);assert.equal((r.engine==='codex'?assistants[0].payload:assistants[0].message).id,t.providerMessageId);assert(!ids.has(t.providerMessageId));ids.add(t.providerMessageId);cursor=t.afterBytes;
  }
  assert.equal(hashBytes(bytes.subarray(0,cursor)),r.beforeCloseSha256);assert.equal(bytes.length-cursor,r.closeAddedBytes);assert.equal(r.requests.filter(q=>q.kind==='model').length,50);result.denominator.growthTurns+=50;growth.push({job:j,r});v.nativeIdentity=r.sdkSessionId;v.checkpoints=Object.fromEntries([1,10,50].map(n=>[n,{bytes:r.turns[n-1].afterBytes,delta:r.turns[n-1].deltaBytes}]));v.closeAddedBytes=r.closeAddedBytes;v.nativePids=r.processes;
 }else{
  const validation=validateResourceTrial(r);assert(validation.receiptsComplete,validation.issues.join(','));assert.equal(r.sessionsPlanned,j.plannedSessions);assert.equal(r.denominator.completed,j.plannedSessions);assert.equal(r.denominator.failed+r.denominator.timeout+r.denominator.cancelled,0);assert.equal(r.gatewayMaxActive,j.plannedSessions);
  const sessionIDs=r.sessions.map(s=>s.sdkSessionId);assert.equal(new Set(sessionIDs).size,r.sessionsPlanned);
  for(const sample of r.resourceSamples){const phaseFile=path.join(dir,`resources-${sample.phase}.json`);assert.deepEqual(await json(phaseFile),sample);await bind(phaseFile,'process-resource-phase');}
  result.denominator.resourceSessions+=r.denominator.attempted;result.denominator.resourceCompleted+=r.denominator.completed;result.denominator.resourceFailed+=r.denominator.failed;result.denominator.resourceTimeout+=r.denominator.timeout;
  v.identity=r.sessions.map(s=>({sessionId:s.id,sdkSessionId:s.sdkSessionId,processes:s.processes,terminal:s.terminal}));v.denominator=r.denominator;resources.push({job:j,r});
 }
 v.passed=true;result.denominator.passed++;result.denominator[j.role]++;
 }catch(error){v.error=error.message;result.issues.push({id:j.id,error:error.message});result.denominator.failed++;}}
const stats=values=>{const a=values.toSorted((x,y)=>x-y);return {n:a.length,min:a[0]??null,median:a.length?a.length%2?a[(a.length-1)/2]:(a[a.length/2-1]+a[a.length/2])/2:null,max:a.at(-1)??null};};
for(const engine of ['codex','claude']){const runs=growth.filter(x=>x.job.engine===engine&&x.job.role==='measured');result.growthSummary.push({engine,measuredProfiles:runs.length,checkpoints:Object.fromEntries([1,10,50].map(n=>[n,{fileBytes:stats(runs.map(x=>x.r.turns[n-1].afterBytes)),turnDeltaBytes:stats(runs.map(x=>x.r.turns[n-1].deltaBytes))}])),afterCloseBytes:stats(runs.map(x=>x.r.afterCloseBytes)),closeAddedBytes:stats(runs.map(x=>x.r.closeAddedBytes))});}
for(const engine of ['codex','claude','pi'])for(const n of [1,2,4]){const runs=resources.filter(x=>x.job.engine===engine&&x.job.role==='measured'&&x.r.sessionsPlanned===n);result.resourceSummary.push({engine,sessions:n,trials:runs.length,phases:['before-send','all-model-requests-held','streams-open-at-loopback','after-terminals'].map(phase=>{const samples=runs.map(x=>x.r.resourceSamples.find(s=>s.phase===phase));return {phase,driverWorkingSetBytes:stats(samples.map(s=>s.processes.find(p=>p.role==='driver-node-host').workingSetBytes)),nativeTotalWorkingSetBytes:stats(samples.map(s=>s.processes.filter(p=>p.role==='native-engine-child').reduce((sum,p)=>sum+p.workingSetBytes,0))),nativeTotalCpuSeconds:stats(samples.map(s=>s.processes.filter(p=>p.role==='native-engine-child').reduce((sum,p)=>sum+p.cpuSeconds,0))),nativeHeap:null};}),sendToTerminalMsIncludesFixtureHold:stats(runs.flatMap(x=>x.r.sessions.map(s=>s.sendToTerminalMs)))});}
result.passed=result.issues.length===0&&result.denominator.dispatched===44&&result.denominator.growthTurns===400&&result.denominator.resourceSessions===84;
result.boundaries=['measured 6 growth profiles/300 turns plus 2 warmup/100 turns','measured 27 resource trials/63 sessions plus 9 warmup/21 sessions','Pi 50-turn group separately reused under historical version','JSONL logical bytes are not physical disk I/O or fsync','OS cumulative CPU seconds and working set bytes, native heap null','Resource response interval includes artificial hold and sampler overhead','Offline PID check uses live-run original registration/StartTime/exit receipts'];
await bind(path.join(root,'short-journal.jsonl'),'execution-journal');await writeFile(outputArg,JSON.stringify(result,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify({passed:result.passed,denominator:result.denominator,issues:result.issues,sha256:await hash(outputArg),growthSummary:result.growthSummary}));if(!result.passed)process.exitCode=1;
