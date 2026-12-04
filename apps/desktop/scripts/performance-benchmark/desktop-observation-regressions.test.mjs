import test from 'node:test';
import assert from 'node:assert/strict';
import {instrumentHistoryCalls} from './history-call-observation.mjs';
import {sampleRecovery} from './resource-soak-sampling.mjs';
import {requirePackageForeground,packageForegroundFailure} from './packaged-foreground-gate.mjs';

test('history interceptor executes both branches and preserves exact response objects',async()=>{
 const result={items:[],hasMore:false},receipt={result,operationId:'actual'},seen=[];
 const window={electronAPI:{localDb:{messages:{historyView:async()=>result,historyViewObserved:async()=>receipt}}},__f2Call:async(id,opts,call,observed)=>{seen.push(observed);return call();}};
 const original='return Promise.all([window.electronAPI.localDb.messages.historyView(sessionId, args[1]),window.electronAPI.localDb.messages.historyViewObserved(sessionId, args[1])]);';
 const body=instrumentHistoryCalls(original);
 const values=await Function('window','sessionId','args',body)(window,'owned',[null,{}]);assert.equal(values[0],result);assert.equal(values[1],receipt);assert.deepEqual(seen,[false,true]);
 assert.throws(()=>instrumentHistoryCalls(original.replace('historyView(sessionId, args[1])','unrecognized(sessionId, args[1])')),/call-site/);
});

test('prepared setup explicitly reacquires pre-dispatch focus but never excuses post-DOM focus loss',async()=>{
 let focused=false,calls=0,saved;const read=async()=>({native:{visible:true,focused,minimized:false},domFocused:focused});
 const result=await requirePackageForeground({read,focus:async()=>{calls++;focused=true;},save:async r=>{saved=r;}});
 assert.equal(result.focused,true);assert.equal(calls,1);assert.equal(saved.confirmed,true);
 focused=false;calls=0;await assert.rejects(requirePackageForeground({read,focus:async()=>{calls++;},save:async r=>{saved=r;}}),/foreground-before-dispatch/);
 assert.equal(calls,2);assert.equal(saved.confirmed,false);
 assert.equal(packageForegroundFailure({focusAtDom:true,inViewport:true,visibleAtDom:true,nativeAfterDom:{focused:false}}),'native-focus-lost-after-dispatch');
});

test('early wake and sampling cost crossing recovery deadline still capture an actual final boundary',async()=>{
 let time=0;const samples=[];
 const elapsed=await sampleRecovery({durationMs:30000,sampleMs:60000,now:()=>time,
  wait:async ms=>{time+=Math.max(1,ms-1);},sample:async(phase,planned)=>{samples.push({phase,planned,start:time});time+=5;},stopped:()=>false});
 assert(samples.some(s=>s.phase==='idle-end'&&s.planned>=30000&&s.start>=30000));assert(elapsed>=30000);
});

test('cancelled recovery does not invent final elapsed or sample',async()=>{
 let time=0,stop=false;const samples=[];
 const elapsed=await sampleRecovery({durationMs:30000,sampleMs:60000,now:()=>time,
  wait:async()=>{time=100;stop=true;},sample:async(...s)=>samples.push(s),stopped:()=>stop});
 assert.equal(elapsed,100);assert.deepEqual(samples,[['idle-start',0]]);
});
