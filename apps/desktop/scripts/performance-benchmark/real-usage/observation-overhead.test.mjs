import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {overheadPlan,validateLaunch,observeOwnedRun,summarizeObservation,verifyModeEvidence,compareOverhead,cleanupOwnedRecording,validateSamplerDiagnostics} from './observation-overhead.mjs';

// 测试价值：生产入口 observeOwnedRun/verifyModeEvidence/compareOverhead 的比较资格、
// owned身份及释放语义；工程规范§3.2，不把SDK开关标签或重复采样当真实对照。
// 现有resource-window测试不覆盖跨模式runner、PID复用、off证据与独立recording。
// 最小失败输入：相同PID换birth、缺实际policy、同录制复制三次、采样异常。
// tier: unit（依赖注入，无进程/网络/真实等待）；实测约0.08秒。
const build={packageDir:path.resolve('candidate'),exeSha256:'a'.repeat(64),asarSha256:'b'.repeat(64)};
const launch={id:'11111111-1111-4111-8111-111111111111',pid:1,mode:'open-local',exe:path.join(build.packageDir,'Cindy.exe'),marker:'suite-11111111-1111-4111-8111-111111111111',exeSha256:build.exeSha256,asarSha256:build.asarSha256,privateMemoryDiagnostics:false,processIdentity:{pid:1,createdUtc:'2026-12-03T00:00:00.000Z',processInstanceId:'c'.repeat(64)}};
const proc=(cpuSeconds=0,extra={})=>({pid:1,birth:'ticks-1',createdUtc:launch.processIdentity.createdUtc,cpuSeconds,privateBytes:100,...extra});
const sample=(atMs,cpuSeconds,extra={})=>({atMs,rootPresent:true,rows:[proc(cpuSeconds)],probe:proc(cpuSeconds/10,{pid:99,birth:'probe'}),readWallMs:2,...extra});
const fingerprint={observerProtocol:'owned-tree-observation-v2'};

test('recoverable sample failure stays visible while later samples resume without bridging CPU gaps',async()=>{
 let calls=0,time=0;
 const sampler={read:async()=>{const n=calls++;if(n===1)return {attemptStatus:'failed',diagnostics:[{stage:'child-enumeration',reasonCode:'cim-query-failed',exceptionClass:'CimException',processRole:'root',pid:1}],fatal:false};return sample(n*1000,n,{attemptStatus:'complete',fatal:false,diagnostics:[],rootPresent:n<4,rows:n<4?[proc(n)]:[]});},close:async()=>{}};
 const observed=await observeOwnedRun({readLaunch:async()=>launch,sampler,finished:()=>calls>=5,intervalMs:1000,maxSamples:6,now:()=>time,wait:async ms=>{time+=ms;}});
 assert.equal(observed.samples.length,4);assert.equal(observed.attempts.length,5);assert.equal(observed.attempts[1].status,'failed');
 const summary=summarizeObservation(observed);assert.equal(summary.valid,false);assert.equal(summary.cpuSecondsObservedLowerBound,1);assert.equal(summary.actualIntervals.maxMs,2000);
});
test('zero samples remain unknown and invalid recordings never enter complete comparison medians',()=>{
 const empty=summarizeObservation({samples:[]});assert.equal(empty.sampledPeakPrivateBytes,null);assert.equal(empty.cpuSecondsObservedLowerBound,null);
 const plan=overheadPlan({manifest:'m',profileSource:'p'}),good=summarizeObservation({samples:[sample(0,0),sample(1000,1),sample(2000,2,{rootPresent:false,rows:[]})]});
 const records=plan.entries.map((e,i)=>({...e,...fingerprint,run:'r'+i,launch:{processIdentity:{processInstanceId:'p'+i}},summary:good,driverWallMs:100+i,wrapperCpuSeconds:.1,evidence:{verdict:{valid:true,reasons:[]}}}));records[0].summary=empty;
 const report=compareOverhead(records,plan,fingerprint),off=report.groups.find(g=>g.mode==='off');assert.equal(report.comparisonValid,false);assert.equal(off.validRecordings,2);assert.equal(off.invalidRecordings.length,1);assert.equal(off.metricCounts.sampledPeakPrivateBytesMedian,2);assert.equal(off.sampledPeakPrivateBytesMedian,100);
});

test('complete samples after process exit do not turn missing live memory into zero',()=>{
 const summary=summarizeObservation({samples:[
  sample(0,4,{attemptStatus:'partial'}),
  sample(1000,5,{attemptStatus:'complete',rootPresent:false,rows:[]}),
 ]});
 assert.equal(summary.cleanupConfirmed,true);
 assert.equal(summary.sampledPeakPrivateBytes,null);
 assert.equal(summary.cpuSecondsObservedLowerBound,null);
});
test('diagnostics reject free text and oversized envelopes; partial sampling cannot confirm cleanup',async()=>{
 const raw={attemptStatus:'partial',fatal:false,diagnostics:[{stage:'process-metrics',reasonCode:'process-exited-during-read',exceptionClass:'InvalidOperationException',processRole:'owned-descendant',pid:2}]};
 assert.doesNotThrow(()=>validateSamplerDiagnostics(raw));
 for(const corrupt of [r=>r.diagnostics[0].message='private-path',r=>r.diagnostics[0].reasonCode='arbitrary-error',r=>r.diagnostics=Array(129).fill(r.diagnostics[0]),r=>r.attemptStatus='complete']){const copy=structuredClone(raw);corrupt(copy);assert.throws(()=>validateSamplerDiagnostics(copy));}
 const result=await cleanupOwnedRecording({launch,sampler:{read:async()=>({...raw,rootPresent:false,rows:[]}),close:async()=>{}},close:()=>assert.fail('must not act on partial identity'),wait:async()=>{}});assert.equal(result.confirmed,false);
});

test('fixed memory plan rotates three real policies without mutating the source or accepting fewer repeats',()=>{
 const config={manifest:'m',profileSource:'p',messageRows:100,collectionEnabled:true,privateMemoryDiagnostics:true};
 const plan=overheadPlan(config);
 assert.equal(plan.entries.length,9);assert.equal(config.privateMemoryDiagnostics,true);
 assert.deepEqual(plan.entries.map(r=>r.mode),['off','normal','deep','normal','deep','off','deep','off','normal']);
 for(const e of plan.entries){assert.deepEqual(e.config.drivers,['memory']);assert.equal(e.config.messageRows,100);assert.equal(e.config.collectionEnabled,e.mode!=='off');assert.equal(e.config.collectionConfig.enabled,e.mode!=='off');assert.equal(e.config.privateMemoryDiagnostics,e.mode==='deep');}
 assert.throws(()=>overheadPlan(config,{repeats:2}),/three/);assert.throws(()=>overheadPlan({...config,drivers:['cancel']}),/fixed memory/);
 assert.throws(()=>overheadPlan({...config,collectionConfigByScene:{}}),/confound/);
});

test('launch acceptance binds anonymous marker, build and exact process generation before OS sampling',()=>{
 assert.equal(validateLaunch(launch,build),launch);
 for(const bad of [{...launch,accountHome:'foreign'},{...launch,marker:'other'},{...launch,exeSha256:'d'.repeat(64)},{...launch,processIdentity:{...launch.processIdentity,pid:2}},{...launch,processIdentity:{...launch.processIdentity,createdUtc:null}}])assert.throws(()=>validateLaunch(bad,build));
});

test('collector is single-flight and drains its sampler after verified root exit',async()=>{
 let calls=0,closed=0,active=0,time=0;
 const sampler={read:async()=>{assert.equal(++active,1);const i=calls++;await Promise.resolve();active--;return sample(i*1000,i,{rootPresent:i<2,rows:i<2?[proc(i)]:[]});},close:async()=>{assert.equal(active,0);closed++;}};
 const observed=await observeOwnedRun({readLaunch:async()=>launch,sampler,finished:()=>calls===3,intervalMs:1000,maxSamples:5,now:()=>time,wait:async ms=>{time+=ms;}});
 assert.equal(observed.samples.length,3);assert.deepEqual(observed.issues,[]);assert.equal(closed,1);assert.equal(summarizeObservation(observed).cleanupConfirmed,true);
});

test('sampling failure, owner resurrection and bounded exhaustion retain issues and close the observer',async()=>{
 for(const kind of ['failure','resurrection','budget']){let calls=0,closed=false,time=0;const sampler={read:async()=>{calls++;if(kind==='failure')throw Error('test-failure');return sample(calls*1000,calls,{rootPresent:kind!=='resurrection'||calls>1,rows:kind==='resurrection'&&calls===1?[]:[proc(calls)]});},close:async()=>{closed=true;}};
  const observed=await observeOwnedRun({readLaunch:async()=>launch,sampler,finished:()=>false,intervalMs:1000,maxSamples:2,now:()=>time,wait:async ms=>{time+=ms;}});
  assert.equal(closed,true);assert(observed.issues.some(x=>x.includes(kind==='failure'?'sampler-transport-or-validation-failed':kind==='resurrection'?'reappeared':'budget')));assert.equal(summarizeObservation(observed).valid,false);
 }
});

test('resource summary counts only observed CPU deltas and rejects birth/counter/clock drift',()=>{
 const samples=[sample(0,4),sample(1000,5,{rows:[proc(5),proc(2,{pid:2,birth:'ticks-2',privateBytes:50})]}),sample(2000,6,{rootPresent:false,rows:[]})];
 const r=summarizeObservation({samples});assert.equal(r.valid,true);assert.equal(r.cpuSecondsObservedLowerBound,1);assert.equal(r.sampledPeakPrivateBytes,150);assert.equal(r.wallMs,2000);assert.equal(r.completeness,'sampled-window-only');assert(Math.abs(r.externalObserver.cpuSeconds-0.2)<1e-12);
 const drift=structuredClone(samples);drift[1].rows[0].birth='new';assert(summarizeObservation({samples:drift}).issues.includes('pid-reused'));
 const counter=structuredClone(samples);counter[1].rows[0].cpuSeconds=3;assert(summarizeObservation({samples:counter}).issues.includes('cpu-counter-regressed'));
 const clock=structuredClone(samples);clock[1].atMs=0;assert(summarizeObservation({samples:clock}).issues.includes('nonmonotonic-clock'));
});

test('mode validation distinguishes off composite proof from runtime acknowledgement and enforces actual deep work',()=>{
 const evidence={launch,requests:[{collectionPolicy:{enabled:true}}],runtimePolicies:[{enabled:true}],driver:{results:[{completed:true,deep:false,gcPerturbed:false,providerRequest:false}]},closed:{released:true,exited:true,processInstanceId:launch.processIdentity.processInstanceId}};
 assert.equal(verifyModeEvidence('normal',evidence).valid,true);assert.equal(verifyModeEvidence('normal',{...evidence,runtimePolicies:[]}).valid,false);
 const off={...evidence,requests:[{collectionPolicy:{enabled:false,absoluteOff:true}}],runtimePolicies:[],offContract:{verified:true}};
 const verified=verifyModeEvidence('off',off);assert.equal(verified.valid,true);assert.equal(verified.runtimeAck,false);assert.equal(verified.proofLevel,'launch-policy-and-runtime-absence');
 assert.equal(verifyModeEvidence('off',{...off,collectorArtifacts:[{}]}).valid,false);assert.equal(verifyModeEvidence('off',{...off,offContract:null}).valid,false);
 assert.equal(verifyModeEvidence('deep',{...evidence,launch:{...launch,privateMemoryDiagnostics:true}}).valid,false);
 assert.equal(verifyModeEvidence('normal',{...evidence,closed:{...evidence.closed,processInstanceId:'foreign'}}).valid,false);
});

test('comparison needs three independent owned recordings per mode; incomplete evidence cannot produce deltas',()=>{
 const plan=overheadPlan({manifest:'m',profileSource:'p'}),summary=summarizeObservation({samples:[sample(0,0),sample(1000,1),sample(2000,2,{rootPresent:false,rows:[]})]});
 const records=plan.entries.map((e,i)=>({...e,...fingerprint,run:'run-'+i,launch:{processIdentity:{processInstanceId:'owner-'+i}},summary,driverWallMs:100+i,wrapperCpuSeconds:0.1,evidence:{verdict:{reasons:[]}}}));
 assert.equal(compareOverhead(records,plan,fingerprint).comparisonValid,true);
 const duplicate=structuredClone(records);duplicate[3].run=duplicate[0].run;const r=compareOverhead(duplicate,plan,fingerprint);assert.equal(r.comparisonValid,false);assert.equal(r.deltas[0].driverWallMs,null);
 const incomplete=structuredClone(records);incomplete[0].summary.valid=false;assert.equal(compareOverhead(incomplete,plan,fingerprint).comparisonValid,false);
 for(const protocol of [undefined,'owned-tree-observation-v1']){const changed=structuredClone(records);changed[0].observerProtocol=protocol;const result=compareOverhead(changed,plan,fingerprint);assert.equal(result.comparisonValid,false);assert.ok(result.groups[0].issues.includes('observer-protocol-unknown-or-mixed'));assert.equal(result.deltas[0].driverWallMs,null);}
 assert.equal(compareOverhead(records,plan,{}).comparisonValid,false);
});

test('failed driver cleanup only closes verified live root and drains known descendants; natural-close failure stays failed',async()=>{
 for(const kind of ['clean','close-failed','already-gone','identity-error','descendant-remains']){
  let reads=0,closes=0,disposed=0;
  const sampler={read:async()=>{reads++;if(kind==='identity-error')throw Error('generation-mismatch');return {rootPresent:reads===1&&kind!=='already-gone',rows:kind==='descendant-remains'?[proc(0,{pid:2})]:reads===1&&kind!=='already-gone'?[proc()]:[]};},close:async()=>{disposed++;}};
  const result=await cleanupOwnedRecording({launch,sampler,close:async()=>{closes++;return {released:kind!=='close-failed',exited:true,processInstanceId:launch.processIdentity.processInstanceId};},wait:async()=>{}});
  assert.equal(disposed,1);assert.equal(result.confirmed,['clean','already-gone'].includes(kind));assert.equal(closes,['already-gone','identity-error'].includes(kind)?0:1);
 }
});
