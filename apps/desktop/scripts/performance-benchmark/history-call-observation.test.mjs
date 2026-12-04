import test from 'node:test';
import assert from 'node:assert/strict';
import {instrumentHistoryCalls} from './history-call-observation.mjs';
// Driver unit regression: enabling the SDK bypassed the sole plain-call hook.
// Execute the transformed Vite response, preserving both API return identities.
// No existing test exercises either instrumentation branch; no real IO/waits.
const source=`return sdk
 ? await window.electronAPI.localDb.messages.historyViewObserved(sessionId, args[1])
 : await window.electronAPI.localDb.messages.historyView(sessionId, args[1]);`;
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
for(const sdk of [false,true])test('history instrumentation observes '+(sdk?'SDK receipt':'plain result')+' without replacing it',async()=>{
 const page={items:[],hasMore:false},receipt={result:page,operationId:'op'};const calls=[];
 const window={electronAPI:{localDb:{messages:{historyView:async()=>page,historyViewObserved:async()=>receipt}}},
  __f2Call:async(sid,opts,call,wrapped)=>{calls.push({sid,opts,wrapped});return call();}};
 const run=new AsyncFunction('window','sdk','sessionId','args',instrumentHistoryCalls(source));
 assert.equal(await run(window,sdk,'s',['s',{lazyDetails:true}]),sdk?receipt:page);
 assert.deepEqual(calls,[{sid:'s',opts:{lazyDetails:true},wrapped:sdk}]);
});
test('instrumented history retains behavior when observation is not armed',async()=>{
 const value={items:[]};const window={electronAPI:{localDb:{messages:{historyView:async()=>value}}}};
 const run=new AsyncFunction('window','sdk','sessionId','args',instrumentHistoryCalls(source));
 assert.equal(await run(window,false,'s',[]),value);
});
test('unknown or duplicated call sites cannot silently report coverage',()=>{
 assert.throws(()=>instrumentHistoryCalls('return other();'),/contract changed/);
 assert.throws(()=>instrumentHistoryCalls(source+source),/contract changed/);
});
