import assert from 'node:assert/strict';
import test from 'node:test';
import {samplerEvidence} from './collection-observer-accounting.mjs';

function record(inventory,window,sequence,signature=String(sequence),name='resource.main-js') {
  const row={runId:'r',buildId:'b',scenarioId:'s',eventName:name,source:'desktop.main',
    processInstanceId:'process',clockDomain:'main',sequence,monotonicMs:sequence,quality:{tier:'sample'},
    attributes:{producerId:'main',captureWindowId:window,sinkId:window},measurements:[]};
  inventory.add(row,{file:window,line:sequence},signature);
}

test('independent windows retain identical records in either selection order',()=>{
  for(const windows of [['a'],['a','b'],['b','a']]){
    const inventory=samplerEvidence(2,2);
    for(const w of windows){record(inventory,w,1);record(inventory,w,2);record(inventory,w,1);}
    const result=inventory.finish();
    assert.equal(result.complete,true);assert.equal(result.uniqueRecords,2*windows.length);
    assert.equal(result.duplicates,windows.length);
    assert.deepEqual(result.scopes.map(s=>[s.captureWindowId,s.inventoryComplete,s.records]),windows.map(w=>[w,true,2]));
  }
});
test('overflow and conflicting duplicate evidence flag only the affected window and global receipt',()=>{
  for(const reason of ['record-budget','stop-conflict','record-conflict','window-budget']){
    const inventory=samplerEvidence(2,2);
    for(const w of ['a','b']){record(inventory,w,1);record(inventory,w,2);}
    if(reason==='record-budget') record(inventory,'b',3);
    if(reason==='stop-conflict'){record(inventory,'b',3,'s1','collector.stop');record(inventory,'b',3,'s2','collector.stop');}
    if(reason==='record-conflict') record(inventory,'b',2,'conflict');
    if(reason==='window-budget') record(inventory,'c',1);
    const result=inventory.finish();assert.equal(result.complete,false);
    assert.equal(result.conflicts+result.omitted,1);assert.equal(result.uniqueRecords,4);
    assert.equal(result.scopes[0].inventoryComplete,true);
    assert.equal(result.scopes[1].inventoryComplete,reason==='window-budget');
  }
});
