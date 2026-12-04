/** Offline strict H1 login-idle receipt verification. */
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
export function verifyLoginIdle(r,records,options={}){
 const issues=new Set(),bad=x=>issues.add(x);if(options.completeTail===false)bad('incomplete-journal-tail');const hearts=records.filter(e=>e.type==='heartbeat').map(e=>e.data),samples=records.filter(e=>e.type==='resource').map(e=>e.data);
 if(!isDeepStrictEqual(records[0]?.data?.identity,r.identity)||!isDeepStrictEqual(records.at(-1)?.data,{status:r.status,eligible:r.eligible,denominator:r.windowDenominator}))bad('journal-identity-or-outcome');
 if(records.some((e,i)=>e.sequence!==i+1)||records[0]?.type!=='start'||records.at(-1)?.type!=='end')bad('journal-boundaries');
 if(!isDeepStrictEqual(hearts,r.heartbeats)||!isDeepStrictEqual(samples,r.samples))bad('report-journal-mismatch');
 if(r.status!=='completed'||!r.eligible||r.durationPlannedMs!==300000||r.observedMs<300000)bad('duration-or-outcome');
 if(r.windowDenominator?.attempted!==1||r.windowDenominator?.completed!==1||r.windowDenominator?.rejected!==0)bad('window-denominator');
 if(r.modelRequestsIssued!==0||r.uiActionsIssued!==0||r.restartIssued!==false||!r.windowRetained||!r.observerRemoved||r.closedTargetWindow!==false)bad('read-only-lifecycle');
 if(hearts.length<140||hearts[0]?.elapsedMs>4500||hearts.at(-1)?.elapsedMs<300000)bad('heartbeat-coverage');
 let previous,token;
 for(const h of hearts){if(!h.token||token&&token!==h.token)bad('observer-token');token=h.token;if(h.loginLost||h.routeChanges!==0||!h.visible||Object.values(h.counts??{}).some(n=>n!==0))bad('interaction-or-login-change');if(!Number.isFinite(h.ticks)||h.ticks<1)bad('observer-ticks');if(previous&&(h.atMs<=previous.atMs||h.atMs-previous.atMs>4500||h.ticks<previous.ticks||(h.atMs-previous.atMs>=1000&&h.ticks===previous.ticks)))bad('heartbeat-gap');previous=h;}
 if(samples.length!==6||samples[0]?.phase!=='idle-start'||samples.at(-1)?.phase!=='idle-end')bad('resource-coverage');
 const first=samples[0]?.resource.processes??[],identities=first.map(p=>[p.role,p.pid,p.createdAt]);let prev;
 for(let i=0;i<samples.length;i++){const s=samples[i],items=s.resource?.processes??[];if(!Number.isFinite(s.plannedMs)||Math.abs(s.plannedMs-i*60000)>1)bad('resource-cadence');if(!isDeepStrictEqual(items.map(p=>[p.role,p.pid,p.createdAt]),identities))bad('process-identity-change');
  const main=items.filter(p=>p.role==='main');if(!Number.isFinite(Date.parse(r.expectedMainCreatedAt))||main.length!==1||main[0].pid!==r.identity?.mainPid||Math.abs(Date.parse(main[0].createdAt)-Date.parse(r.expectedMainCreatedAt))>2)bad('main-ownership');
  for(const p of items){if(!Number.isFinite(Date.parse(p.createdAt))||p.receipt!=='sampled'||!Number.isFinite(p.cpuSeconds)||p.cpuSeconds<0||!Number.isFinite(p.workingSetBytes)||p.workingSetBytes<0)bad('process-values');const old=prev?.resource.processes.find(o=>o.pid===p.pid);if(old&&p.cpuSeconds<old.cpuSeconds)bad('cpu-counter-reset');}
  if(!s.nodeWorker)bad('worker-state-missing');if(s.nodeWorker?.status==='not-observed'&&[s.nodeWorker.cpuSeconds,s.nodeWorker.heapBytes,s.nodeWorker.workingSetBytes].some(v=>v!==null))bad('unknown-worker-not-null');
  if(s.nativeAgents?.status==='absent-at-snapshot'&&s.nativeAgents.pids.length!==0)bad('native-absence');prev=s;
 }
 const last=samples.at(-1),cpu=[];
 if(last&&samples[0]){const a=samples[0].resource,b=last.resource,wallSeconds=((b.startedAtMs+b.endedAtMs)-(a.startedAtMs+a.endedAtMs))/2000;if(!(wallSeconds>=295&&wallSeconds<=310))bad('cpu-window-coverage');for(const p of first){const end=b.processes.find(q=>q.pid===p.pid&&q.createdAt===p.createdAt);cpu.push({role:p.role,pid:p.pid,createdAt:p.createdAt,wallSeconds,cpuDeltaSeconds:end?end.cpuSeconds-p.cpuSeconds:null,oneCorePercent:end?100*(end.cpuSeconds-p.cpuSeconds)/wallSeconds:null});}}
 return {schema:'cindy-h1-login-idle-verification',passed:issues.size===0,issues:[...issues],windowDenominator:r.windowDenominator,observedMs:r.observedMs,heartbeats:hearts.length,resourcePoints:samples.length,maxHeartbeatGapMs:hearts.length>1?Math.max(...hearts.slice(1).map((h,i)=>h.atMs-hearts[i].atMs)):null,cpu,worker:{status:'not-observed',cpuSeconds:null,heapBytes:null,workingSetBytes:null},nativeAgents:{absenceSnapshots:samples.filter(s=>s.nativeAgents?.status==='absent-at-snapshot').length,cpuSeconds:null,heapBytes:null,workingSetBytes:null},scope:'same owned CN login page; trusted event/state monitoring within declared coverage; not logged-in task steady idle',coverageLimits:r.observationCoverage?.limitations??[]};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){const [dir,out]=process.argv.slice(2);const rb=await readFile(path.join(dir,'report.json')),jb=await readFile(path.join(dir,'journal.jsonl'));const records=jb.toString('utf8').trim().split('\n').map(JSON.parse),result=verifyLoginIdle(JSON.parse(rb),records,{completeTail:jb.toString('utf8').endsWith('\n')}),sha=b=>createHash('sha256').update(b).digest('hex');result.fingerprints={reportSha256:sha(rb),journalSha256:sha(jb)};await writeFile(out,JSON.stringify(result,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify({...result,verificationSha256:sha(await readFile(out))}));if(!result.passed)process.exitCode=1;}
