import assert from 'node:assert/strict';
import test from 'node:test';
import {verifyLoginIdle} from './h1-login-idle-verify.mjs';
// Public receipt gate: reject hidden middle-window activity, missing coverage or process changes.
// Existing before/after snapshots do not cover these cases. Minimal inputs are one changed midpoint.
// Tier: unit; pure counters and timestamps, no browser/process launches or real waits.
function fixture(){
 const created='2026-11-23T00:00:00.000Z';
 const samples=Array.from({length:6},(_,i)=>({phase:i===0?'idle-start':i===5?'idle-end':'idle-minute',plannedMs:i*60000,resource:{startedAtMs:i*60000,endedAtMs:i*60000+10,processes:[{role:'main',pid:10,createdAt:created,receipt:'sampled',cpuSeconds:i/100,workingSetBytes:100}]},nodeWorker:{status:'not-observed',cpuSeconds:null,heapBytes:null,workingSetBytes:null},nativeAgents:{status:'absent-at-snapshot',pids:[]}}));
 const heartbeats=Array.from({length:150},(_,i)=>({atMs:i*300000/149,elapsedMs:i*300000/149,token:'same-observer',ticks:i+1,visible:true,loginLost:false,routeChanges:0,counts:{}}));
 const windowDenominator={attempted:1,completed:1,rejected:0};
 const report={status:'completed',eligible:true,durationPlannedMs:300000,observedMs:300000,windowDenominator,modelRequestsIssued:0,uiActionsIssued:0,restartIssued:false,windowRetained:true,observerRemoved:true,closedTargetWindow:false,expectedMainCreatedAt:created,identity:{mainPid:10},samples,heartbeats};
 const records=[{type:'start',data:{identity:report.identity,durationMs:300000}},...heartbeats.map(data=>({type:'heartbeat',data})),...samples.map(data=>({type:'resource',data})),{type:'end',data:{status:report.status,eligible:report.eligible,denominator:windowDenominator}}].map((e,i)=>({...e,sequence:i+1}));return {report,records};
}
test('complete declared login-idle coverage passes',()=>{const d=fixture();assert(verifyLoginIdle(d.report,d.records).passed);});
for(const [name,mutate,issue] of [
 ['middle interaction despite clean final snapshot',d=>{d.report.heartbeats[70].counts.keydown=1;},'interaction-or-login-change'],
 ['middle login loss despite restored final snapshot',d=>{d.report.heartbeats[70].loginLost=true;},'interaction-or-login-change'],
 ['missing monitoring interval',d=>{d.report.heartbeats[70].atMs+=10000;},'heartbeat-gap'],
 ['same PID with different creation time',d=>{d.report.samples[2].resource.processes[0].createdAt='2026-11-23T01:00:00.000Z';},'process-identity-change'],
 ['end receipt disagrees with final report',d=>{d.records.at(-1).data.eligible=false;},'journal-identity-or-outcome'],
])test(name,()=>{const d=fixture();mutate(d);const v=verifyLoginIdle(d.report,d.records);assert(!v.passed);assert(v.issues.includes(issue));});
test('incomplete journal tail is rejected',()=>{const d=fixture();assert(verifyLoginIdle(d.report,d.records,{completeTail:false}).issues.includes('incomplete-journal-tail'));});
