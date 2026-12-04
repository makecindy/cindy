import test from 'node:test';import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {parseArgs,findBrowser,measureScenario,SCENARIOS} from './runner-helpers.mjs';
test('requires valid independent sample counts and anonymous hardware label',()=>{
 assert.throws(()=>parseArgs(['--runs','2','--hardware-id','anon']),/runs/);
 assert.throws(()=>parseArgs(['--warmups','0','--hardware-id','anon']),/warmups/);
 assert.throws(()=>parseArgs(['--hardware-id','user@example.com']),/anonymous/);
 assert.throws(()=>parseArgs(['--preview','true','--hardware-id','anon']),/Invalid/);
 assert.throws(()=>parseArgs(['--runs','3','--runs','4','--hardware-id','anon']),/Invalid/);
 assert.deepEqual(parseArgs(['--hardware-id','anon']).scenarios,SCENARIOS);
});
test('explicit unavailable browser does not silently use another or visible fallback',()=>{
 assert.throws(()=>findBrowser('/nonexistent-cindy-test-browser',process.execPath),/No download or visible fallback/);
});

// Exercise the function serialized by Playwright, with a controlled frame clock.
// In a busy frame, a callback's timestamp can precede the current performance.now().
async function simulatePage(scenario,{monitorLimit=Infinity,invalidMount=false}={}) {
  const pending=new Map(),timers=[];
  let frameTime=0,sequence=0,count=0,monitorTicks=0,stopped=false,result,error;
  const fixture={
    mount(n){count=invalidMount?0:n;},unmount(){count=0;},stream(){count=1;},
  };
  const env={
    scenario,window:{__performanceFixture:fixture},
    document:{
      visibilityState:'visible',body:{innerText:'Measured increment 24.'},
      querySelector:()=>({scrollHeight:200,clientHeight:100}),querySelectorAll:()=>({length:count}),
    },
    performance:{now:()=>frameTime+20},
    requestAnimationFrame(cb){const id=++sequence;pending.set(id,cb);return id;},
    cancelAnimationFrame(id){pending.delete(id);},
    setTimeout(cb,ms){if(ms===0)queueMicrotask(cb);else timers.push(cb);},
  };
  const promise=runInNewContext('('+measureScenario.toString()+')(scenario)',env);
  promise.then(x=>{result=x;},e=>{error=e;}).finally(()=>{stopped=true;});
  for(let step=0;!stopped && step<120;step++) {
    await new Promise(resolve=>setImmediate(resolve));
    if(stopped)break;
    frameTime+=16;
    for(const [id,cb] of [...pending]) {
      if(cb.name==='tick') {
        if(monitorTicks>=monitorLimit)continue;
        monitorTicks++;
      }
      pending.delete(id);cb(frameTime);
    }
    for(const cb of timers.splice(0))cb();
  }
  assert(stopped,'page scenario failed to settle');
  assert.equal(pending.size,0,'frame observer must be cancelled when the workload stops');
  if(error)throw error;
  return {intervals:[...result.frameIntervalsMs],monitorTicks,operations:result.operationDurationsMs.length};
}

for (const [scenario,operations] of [['long-scroll',24],['component-mount',1],['stream-deltas',24],['mount-cycles',8]]) {
  test(scenario+' records only intervals between successive animation callbacks',async()=>{
    const r=await simulatePage(scenario);
    assert.equal(r.operations,operations);
    assert(r.monitorTicks>=2);
    assert.deepEqual(r.intervals,Array(r.monitorTicks-1).fill(16));
  });
}
for(const limit of [0,1])test(limit+' delivered frame callbacks leave the interval unmeasured',async()=>{
  const r=await simulatePage('component-mount',{monitorLimit:limit});
  assert.equal(r.monitorTicks,limit);assert.deepEqual(r.intervals,[]);
});
test('an unsuccessful workload also cancels its pending frame observer',async()=>{
  await assert.rejects(simulatePage('component-mount',{invalidMount:true}),/message component count mismatch/);
});
