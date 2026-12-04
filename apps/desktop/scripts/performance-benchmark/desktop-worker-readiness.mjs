/** Full Desktop worker-observation readiness audit. Uses existing refusal guard; never bypasses it. */
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,stat} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {main} from './full-desktop-startup.mjs';
import {collectDesktopWhoamiReport} from '../../../../scripts/desktop-whoami.mjs';
import {defaultIsolatedUserDataDir} from '../../../../scripts/restart-desktop-remote.mjs';
const repo=path.resolve(fileURLToPath(new URL('../../../..',import.meta.url)));
const [preArg,outArg]=process.argv.slice(2);assert(preArg&&outArg,'Expected RETAINED_CN_STARTUP_REPORT NEW_AUDIT_DIRECTORY');
const raw=path.resolve(repo,'../../outputs/cindy-performance-benchmark'),out=path.resolve(outArg),rel=path.relative(raw,out);assert(rel&&!rel.startsWith('..')&&!path.isAbsolute(rel));await mkdir(out);
const p=JSON.parse(await readFile(preArg,'utf8'));assert(p.region==='cn'&&p.windowRetained&&Number.isInteger(p.pid));
const sha=b=>createHash('sha256').update(b).digest('hex');const scan=()=>collectDesktopWhoamiReport({rootDir:repo,userDataDir:p.profile,env:{...process.env,CINDY_AUTH_REGION:'cn'}});
const before=scan();assert(before.processScan.ok&&before.instances.some(i=>i.pid===p.pid&&i.isolated&&i.commitVerified&&path.resolve(i.userDataDir).toLowerCase()===path.resolve(p.profile).toLowerCase()),'retained-CN-ownership-not-confirmed');
const created=()=>execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`(Get-Process -Id ${p.pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],{encoding:'utf8',windowsHide:true}).trim();
const sandbox='workerobs_'+randomBytes(6).toString('hex'),profile=defaultIsolatedUserDataDir(sandbox,'global'),attemptOut=path.join(out,'new-mock-attempt');
const report={schema:'cindy-full-desktop-worker-readiness',startedUtc:new Date().toISOString(),out,retainedCN:{pid:p.pid,profileSha256:sha(Buffer.from(p.profile.toLowerCase())),createdBefore:created()},knownExistingMainPids:before.instances.map(i=>i.pid),newSandbox:sandbox,newProfileExistedBefore:existsSync(profile),newDesktopLaunches:0,modelRequests:0,closedRetainedWindow:false,observedWorkerCpu:null,observedWorkerHeap:null,sources:[]};
assert(!report.newProfileExistedBefore);
const command=['--profile','fresh','--sandbox',sandbox,'--hardware-id','local-anonymous','--observe-ms','5000','--out',attemptOut];report.command={program:process.execPath,cwd:repo,collector:'full-desktop-startup.main',args:command};
let observed=false;
try{const startup=await main(command,async identity=>{observed=true;return {scope:'owned new mock readiness only; no Worker public resource getter',pid:identity.pid};});report.status='mock-bootstrap-only';report.newDesktopLaunches=1;report.startupEligible=startup.eligible;}
catch(e){report.errorCode=e.message==='checkout-dev-already-running'?e.message:'unexpected-precondition-error';report.status=e.message==='checkout-dev-already-running'?'blocked-by-instance-guard':'precondition-failed';}
report.ownedReadyCallbackReached=observed;report.newProfileExistsAfter=existsSync(profile);report.attemptOutputExists=existsSync(attemptOut);
const after=scan();report.retainedCN.createdAfter=created();report.retainedCN.presentAfter=after.instances.some(i=>i.pid===p.pid&&i.isolated&&path.resolve(i.userDataDir).toLowerCase()===path.resolve(p.profile).toLowerCase());report.retainedCN.sameIdentity=report.retainedCN.presentAfter&&report.retainedCN.createdBefore===report.retainedCN.createdAfter;
for(const file of ['apps/desktop/scripts/performance-benchmark/full-desktop-startup.mjs','scripts/desktop-whoami.mjs','apps/desktop/src/main/bootstrap-electron.ts','apps/desktop/src/main/localDb/client/lifecycleDbClient.ts','apps/desktop/src/main/localDb/client/DbClient.ts','apps/desktop/src/main/localDb/client/DbTransport.ts','apps/desktop/src/main/localDb/client/WorkerThreadTransport.ts','apps/desktop/src/main/localDb/worker/dbWorker.ts','apps/desktop/src/main/localDb/worker/dispatcher.ts','apps/desktop/src/main/process-monitor/codex-process-registry.ts','apps/desktop/src/main/performance-trace/capture.ts'])report.sources.push({path:file,sha256:sha(await readFile(path.join(repo,file)))});
report.expectedGuardBehaviorConfirmed=report.status==='blocked-by-instance-guard'&&!observed&&!report.newProfileExistsAfter&&!report.attemptOutputExists&&report.retainedCN.sameIdentity;
report.workerResourceEntry={fullDesktop:'not exposed through current DbClient/transport public interface',fixture:'resource-worker-fixture.mjs already exposes held Worker reference; module-only validation',workingSet:'shared Main process, never independent Worker RSS',getters:'Electron runtime supports Worker.cpuUsage / getHeapStatistics when actual Worker object is held',browserTargets:'cannot prove Node worker absence'};
report.rerunConditions=['CN window must be voluntarily released through its existing user/coordinator workflow, never closed by this collector','No same-checkout dev instance may remain when running existing safe mock entry','Coordinate read-only Worker registration hook before editing bootstrap/lifecycle/DbClient/transport shared modules','Bind same actual Main PID+creation time, Node threadId, database ownership, Worker restart generations and exit event','Use brand-new profile/output, sample getters if exposed, otherwise null; no new DB RPC or optimization required'];
report.finishedUtc=new Date().toISOString();await writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify({status:report.status,errorCode:report.errorCode,guardConfirmed:report.expectedGuardBehaviorConfirmed,newDesktopLaunches:report.newDesktopLaunches,newProfileCreated:report.newProfileExistsAfter,retainedCN:report.retainedCN,reportSha256:sha(await readFile(path.join(out,'report.json')))}));if(!report.expectedGuardBehaviorConfirmed&&report.status!=='mock-bootstrap-only')process.exitCode=1;
