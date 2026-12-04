import assert from 'node:assert/strict';
import test from 'node:test';
import {installCadenceProbe,waitForCadenceVisibility} from './s2-cadence-probe.mjs';

test('split ingress and coalesced DOM retain request and row identity', t=>{
  const marker='a'.repeat(32),key='b'.repeat(32);
  const tag=n=>marker+'X'+key+'N'+n+'Z';
  let notify,observe,currentRows=[];
  const env={window:{electronAPI:{maker:{onEvent:f=>{notify=f;return ()=>{};}}}},
    location:{hash:'#/cc-agent/session'},document:{querySelectorAll:()=>currentRows,visibilityState:'visible',body:{}},innerHeight:100,innerWidth:100,
    MutationObserver:class{constructor(fn){observe=fn;} observe(){} disconnect(){}}};
  for(const [k,value] of Object.entries(env)){globalThis[k]=value;t.after(()=>{delete globalThis[k];});}
  const box=()=>({top:0,left:0,right:60,bottom:60,width:60,height:60});
  const send=(text,id='row',sid='session')=>notify({sessionId:sid,persistId:id,event:{type:'text',source:'pi',data:{text}}});
  const install=()=>installCadenceProbe({sessionId:'session',engine:'pi',marker});
  install();
  send(tag(8),'wrong','another-session');
  send(tag(1).slice(0,50));send(tag(1).slice(50)+tag(2));
  currentRows=[{textContent:tag(1)+tag(2),innerText:tag(1)+tag(2),checkVisibility:()=>true,dataset:{messageClientId:'row'},getBoundingClientRect:box,
    closest:s=>s==='[data-scroll-container]'?{getBoundingClientRect:box}:null}];
  observe();
  const result=window.__s2Cadence.finish();
  assert.equal(result.duplicateIngressOrdinals,0);
  assert.equal(result.persistId,'row');assert.equal(result.requestKey,key);
  assert.deepEqual(result.received.map(x=>x.ordinal),[1,2]);
  assert.deepEqual(result.visible.map(x=>x.ordinal),[1,2]);
  assert.equal(result.visible[0].atMs,result.visible[1].atMs);
  currentRows=[];install();send(tag(1));send(' ');send(tag(1));
  assert.equal(window.__s2Cadence.finish().duplicateIngressOrdinals,1);
  install();send(tag(1));send(tag(2),'different-row');
  assert.equal(window.__s2Cadence.finish().requestKey,null);
});

test('after terminal only actual in-view owner markers count, preserving coalesced observation times',t=>{
  const marker='a'.repeat(32),key='c'.repeat(32);
  const tags=n=>Array.from({length:n},(_,i)=>marker+'X'+key+'N'+(i+1)+'Z ').join('');
  let notify,mutate,rows=[],offscreen=false;
  const bounds=()=>({top:0,bottom:80,left:0,right:80,width:80,height:80});
  const row={dataset:{messageClientId:'owned'},getBoundingClientRect:()=>offscreen?{...bounds(),top:200,bottom:280}:bounds(),
    closest:s=>s==='[data-scroll-container]'?{getBoundingClientRect:bounds}:null,checkVisibility:()=>true,
    innerText:tags(4),textContent:tags(8)};
  const env={location:{hash:'#/cc-agent/current'},window:{electronAPI:{maker:{onEvent:f=>{notify=f;return ()=>{};}}}},
    document:{querySelectorAll:()=>rows,visibilityState:'visible',body:{}},innerHeight:100,innerWidth:100,
    MutationObserver:class{constructor(fn){mutate=fn;} observe(){} disconnect(){}}};
  for(const [name,value] of Object.entries(env)){globalThis[name]=value;t.after(()=>{delete globalThis[name];});}
  const install=()=>installCadenceProbe({sessionId:'current',engine:'pi',marker});
  const send=text=>notify({sessionId:'current',persistId:'owned',event:{type:'text',source:'pi',data:{text}}});
  install();send(tags(8));rows=[row];mutate();
  const p=window.__s2Cadence;
  assert.equal(p.status(),'pending');
  row.innerText=tags(8);offscreen=true;
  assert.equal(p.status(),'pending');
  offscreen=false;document.visibilityState='hidden';
  assert.equal(p.status(),'pending');
  document.visibilityState='visible';location.hash='#/cc-agent/other';
  assert.equal(p.status(),'pending');
  location.hash='#/cc-agent/current';row.dataset.messageClientId='other';
  assert.equal(p.status(),'pending');
  row.dataset.messageClientId='owned';
  assert.equal(p.status(),'complete'); // viewport changed without a text mutation
  const result=p.finish();
  assert.deepEqual(result.visible.map(x=>x.ordinal),[1,2,3,4,5,6,7,8]);
  assert.equal(new Set(result.visible.slice(4).map(x=>x.atMs)).size,1);
  assert.deepEqual(result.finalRow,{reason:'in-viewport',textLength:tags(8).length,matchingOrdinals:[1,2,3,4,5,6,7,8]});
  rows=[];install();send(tags(8));rows=[row];offscreen=true;
  const hidden=window.__s2Cadence.finish();
  assert.deepEqual(hidden.visible,[]);
  assert.equal(hidden.finalRow.reason,'offscreen');
  assert.equal(hidden.finalRow.matchingOrdinals.length,8);
  rows=[];install();send(tags(8));send(tags(1));
  assert.equal(window.__s2Cadence.status(),'invalid-observation');
  window.__s2Cadence.finish();
  install();send(tags(8).slice(tags(1).length));
  assert.equal(window.__s2Cadence.status(),'invalid-observation');
  window.__s2Cadence.finish();
});

test('wait uses a finite host timeout, preserves incomplete evidence and handles non-success terminal',async t=>{
  let status='pending',disposed=0,calls=0;
  globalThis.window={__s2Live:{signals:['success']},__s2Cadence:{status:()=>status}};
  t.after(()=>delete globalThis.window);
  const page={async waitForFunction(fn,arg,options){
    calls++;
    assert.equal(arg,undefined);assert.equal(options.timeout,10000);assert.equal(options.polling,100);
    const result=fn();
    if(!result)throw Object.assign(new Error(),{name:'TimeoutError'});
    return {jsonValue:async()=>result,dispose:async()=>{disposed++;}};
  }};
  assert.equal((await waitForCadenceVisibility(page)).status,'deadline-expired');
  status='complete';
  assert.equal((await waitForCadenceVisibility(page)).status,'complete');
  window.__s2Live.signals=['failed'];
  assert.equal((await waitForCadenceVisibility(page)).status,'invalid-terminal');
  assert.equal(calls,3);assert.equal(disposed,2);
});
