// Integration: real Windows Get-Process/CIM, exact owned root and child.
// A bounded file gate makes the real child exit after its identity read, before
// metrics, proving production error classification without timing lotteries.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createOwnedTreeSampler,observeOwnedRun,summarizeObservation} from './observation-overhead.mjs';

async function ps(script){
 const child=spawn('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{windowsHide:true,stdio:['ignore','pipe','pipe']});
 let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
 const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});assert.equal(code,0,stderr);return JSON.parse(stdout.replace(/^\uFEFF/,''));
}
async function ownedFixture(){
 const source=`const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','process.stdin.resume()'],{windowsHide:true,stdio:['pipe','ignore','ignore']});console.log(JSON.stringify({pid:process.pid,childPid:c.pid}));process.stdin.on('data',()=>c.stdin.end());process.stdin.on('end',()=>{c.stdin.end();c.once('exit',()=>process.exit(0));if(c.exitCode!==null)process.exit(0)});c.on('exit',()=>console.log('child-exited'));`;
 const child=spawn(process.execPath,['-e',source],{windowsHide:true,stdio:['pipe','pipe','pipe']});
 const lines=createInterface({input:child.stdout});let onLine;const queued=[];lines.on('line',line=>onLine?(onLine(line),onLine=null):queued.push(line));
 const line=()=>queued.length?Promise.resolve(queued.shift()):new Promise(resolve=>onLine=resolve);
 const ids=JSON.parse(await line()),meta=await ps(`$p=Get-Process -Id ${ids.pid}; @{pid=$p.Id;exe=$p.Path;createdUtc=$p.StartTime.ToUniversalTime().ToString('o')}|ConvertTo-Json -Compress`);
 let closing;
 return {ids,launch:{pid:meta.pid,exe:meta.exe,processIdentity:{createdUtc:meta.createdUtc}},exitChild:async()=>{child.stdin.write('exit-child');assert.equal(await line(),'child-exited');},close:()=>closing??=(async()=>{const exit=new Promise(resolve=>child.once('exit',resolve));child.stdin.end();await exit;lines.close();})()};
}
async function waitForFile(file){for(let i=0;i<500;i++){try{await readFile(file);return;}catch(e){if(e.code!=='ENOENT')throw e;}await delay(10);}throw Error('Owned integration gate deadline');}

test('real PowerShell child-exit race records a safe gap then resumes; wrong root birth is fatal and cannot be adopted',{skip:process.platform!=='win32',timeout:60000},async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-sampler-integration-')),fixture=await ownedFixture();
 const ready=path.join(dir,'ready'),resume=path.join(dir,'resume');let sampler;
 try{
  sampler=createOwnedTreeSampler({testBeforeMetrics:{pid:fixture.ids.childPid,ready,resume}});
  const first=sampler.read(fixture.launch);await waitForFile(ready);await fixture.exitChild();await writeFile(resume,'resume');
  const partial=await first;assert.equal(partial.attemptStatus,'partial');assert.equal(partial.fatal,false);
  const d=partial.diagnostics.find(d=>d.pid===fixture.ids.childPid);assert.equal(d.stage,'process-metrics');assert.equal(d.reasonCode,'process-exited-during-read');assert.equal(d.processRole,'owned-descendant');
  assert.deepEqual(Object.keys(d).sort(),['exceptionClass','pid','processRole','reasonCode','stage']);
  assert.equal(partial.rows.some(r=>r.pid===fixture.ids.pid),true);assert.equal(partial.rows.some(r=>r.pid===fixture.ids.childPid),false);
  const next=await sampler.read(fixture.launch);assert.equal(next.attemptStatus,'complete');assert.equal(next.rows.some(r=>r.pid===fixture.ids.pid),true);
  const last=await sampler.read(fixture.launch);assert.equal(last.attemptStatus,'complete');
  // Feed real OS responses through the production loop, without fabricating rows.
  const snapshots=[partial,next,last];let n=0,time=0;
  const observed=await observeOwnedRun({readLaunch:async()=>fixture.launch,sampler:{read:async()=>snapshots[n++],close:async()=>{}},finished:()=>false,intervalMs:1000,maxSamples:3,now:()=>time,wait:async ms=>{time+=ms;}});
  const summary=summarizeObservation(observed);assert.equal(summary.valid,false);assert.equal(observed.samples.length,3);assert.ok(summary.cpuIntervals.every(i=>i.fromAttempt===2&&i.toAttempt===3));
  await sampler.close();sampler=createOwnedTreeSampler();
  const wrong=await sampler.read({...fixture.launch,processIdentity:{createdUtc:'2000-01-01T00:00:00Z'}});assert.equal(wrong.attemptStatus,'failed');assert.equal(wrong.fatal,true);assert.equal(wrong.diagnostics[0].stage,'root-identity');assert.equal(wrong.diagnostics[0].reasonCode,'root-generation-mismatch');
  assert.throws(()=>sampler.read(fixture.launch),/identity lost/);
  await sampler.close();sampler=createOwnedTreeSampler();const wrongPath=await sampler.read({...fixture.launch,exe:fixture.launch.exe+'.wrong'});assert.equal(wrongPath.fatal,true);assert.equal(wrongPath.diagnostics[0].reasonCode,'root-path-mismatch');
  // Synthetic expired-history identities exercise real OS lookups, not fake
  // process rows: absent historical slots must not count as live-process budget.
  await sampler.close();sampler=createOwnedTreeSampler({known:Array.from({length:130},(_,i)=>({pid:2000000000+i,birth:'1'}))});
  const historical=await sampler.read(fixture.launch);assert.equal(historical.attemptStatus,'complete');assert.equal(historical.rootPresent,true);assert.ok(historical.rows.some(p=>p.pid===fixture.ids.pid));assert.ok(historical.rows.every(p=>p.pid<2000000000));assert.ok(historical.rows.length<=128);
  await sampler.close();await fixture.close();sampler=createOwnedTreeSampler();const exited=await sampler.read(fixture.launch);assert.equal(exited.attemptStatus,'complete');assert.equal(exited.rootPresent,false);assert.deepEqual(exited.rows,[]);assert.deepEqual(exited.diagnostics,[]);
 }finally{await sampler?.close();await fixture.close();assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir())+path.sep));await rm(dir,{recursive:true,force:true});}
});

test('real root exits between identity and metrics without false generation mismatch or resurrection',{skip:process.platform!=='win32',timeout:60000},async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-root-race-')),fixture=await ownedFixture(),ready=path.join(dir,'ready'),resume=path.join(dir,'resume');let sampler;
 try{
  await fixture.exitChild();sampler=createOwnedTreeSampler({testBeforeMetrics:{pid:fixture.ids.pid,ready,resume}});
  const reading=sampler.read(fixture.launch);await waitForFile(ready);await fixture.close();await writeFile(resume,'resume');const gap=await reading;
  assert.equal(gap.attemptStatus,'partial');assert.equal(gap.rootState,'exited');assert.equal(gap.rootPresent,false);assert.equal(gap.fatal,false);assert.equal(gap.diagnostics[0].reasonCode,'process-exited-during-read');assert.equal(gap.diagnostics[0].processRole,'root');
  const exited=await sampler.read(fixture.launch);assert.equal(exited.attemptStatus,'complete');assert.equal(exited.rootPresent,false);
  let index=0,time=0;const observed=await observeOwnedRun({readLaunch:async()=>fixture.launch,sampler:{read:async()=>[gap,exited][index++],close:async()=>{}},finished:()=>index>=2,maxSamples:3,intervalMs:1000,now:()=>time,wait:async ms=>{time+=ms;}});
  assert.equal(observed.samples.length,2);assert.equal(observed.issues.some(r=>r==='Root generation mismatch'),false);assert.equal(summarizeObservation(observed).cleanupConfirmed,true);assert.equal(summarizeObservation(observed).valid,false);
 }finally{await sampler?.close();await fixture.close();assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir())+path.sep));await rm(dir,{recursive:true,force:true});}
});

test('real CIM child birth and parent generation are required before first adoption',{skip:process.platform!=='win32',timeout:60000},async()=>{
 const fixture=await ownedFixture();let sampler;
 try{
  sampler=createOwnedTreeSampler();const valid=await sampler.read(fixture.launch);assert.equal(valid.attemptStatus,'complete');assert.ok(valid.rows.some(p=>p.pid===fixture.ids.childPid));await sampler.close();
  for(const kind of ['cim-birth','parent-birth','parent-enumeration']){
   sampler=createOwnedTreeSampler({testChildIdentity:{pid:fixture.ids.childPid,kind}});const rejected=await sampler.read(fixture.launch);
   assert.equal(rejected.attemptStatus,'partial');assert.equal(rejected.rows.some(p=>p.pid===fixture.ids.childPid),false);assert.ok(rejected.rows.some(p=>p.pid===fixture.ids.pid));
   assert.ok(rejected.diagnostics.some(d=>d.pid===(kind==='parent-enumeration'?fixture.ids.pid:fixture.ids.childPid)&&d.reasonCode===(kind==='cim-birth'?'child-generation-unconfirmed':kind==='parent-birth'?'child-parent-generation-unconfirmed':'parent-generation-unconfirmed')));
   const again=await sampler.read(fixture.launch);assert.equal(again.rows.some(p=>p.pid===fixture.ids.childPid),false);await sampler.close();
  }
 }finally{await sampler?.close();await fixture.close();}
});
