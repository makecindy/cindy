import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execute, main} from './suite.mjs';

// Integration regression: execute must isolate measurements, overlap only the two
// functional contracts, and persist a failed contract without losing its sibling.
// Other suite tests do not exercise this worker/checkpoint interleaving. Two
// contracts plus one measurement are the smallest input for both worker modes.
for(const workers of ['1','2'])test('exclusive measurement and two functional contracts with workers='+workers,async(t)=>{
  const ids=['tool-identity-contracts','upstream-byte-boundaries'];
  const selection=await main(['list','--physical-scenes',ids.join(',')]);
  // The injected dispatcher never runs the Windows-only tools. Test the scheduler after preflight.
  selection.scenes=selection.scenes.map(scene=>({...scene,dependencies:scene.dependencies.filter(id=>id!=='win32')}));
  const temp=await mkdtemp(path.join(tmpdir(),'cindy-contracts-'));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  const out=path.join(temp,'run');
  const third={...selection.scenes[0],id:'exclusive',contractCheck:undefined};
  selection.scenes.push(third);
  selection.physicalSelection.contracts[third.id]={sampling:false,account:null,specialists:[]};
  let active=0,peak=0;
  const bothContractsStarted=Promise.withResolvers();
  await execute(selection,{out,'contract-workers':workers},async(scene,ctx)=>{
    if(scene.id===third.id)assert.equal(active,0);
    assert.ok(ctx.deliveryDir.includes('delivery-calls'));
    assert.equal(active>0 && scene.id===third.id,false);
    active++;peak=Math.max(peak,active);
    try{
      if(workers==='2' && ids.includes(scene.id)){
        if(active===2)bothContractsStarted.resolve();
        await bothContractsStarted.promise;
      }
      if(scene.id===ids[0])throw Error('controlled contract failure');
      return {blocked:'completed instrumented dispatch'};
    }finally{active--;}
  });
  assert.equal(peak,Number(workers));
  const run=JSON.parse(await readFile(path.join(out,'run.json')));
  assert.equal(run.scenarios.find(s=>s.id===ids[0]).status,'failed');
  assert.equal(run.scenarios.find(s=>s.id===ids[1]).status,'blocked');
  assert.equal(run.scenarios.find(s=>s.id===third.id).status,'blocked');
});
