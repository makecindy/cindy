import test from 'node:test';
import assert from 'node:assert/strict';
import {resourceWindow} from './resource-window.mjs';

test('the Windows collector keeps one probe identity and closes its owned process', {skip:process.platform!=='win32'},async()=>{
  const saved=[];
  const target={send:async method=>method==='Performance.getMetrics'?{metrics:[{name:'JSHeapUsedSize',value:0}]}:{},
    detach:async()=>{}};
  const cdp={send:async()=>({processInfo:[{id:process.pid,type:'renderer'}]}),detach:async()=>{}};
  const page={context:()=>({newCDPSession:async()=>target})};
  const result=await resourceWindow({page,browser:{newBrowserCDPSession:async()=>cdp},
    save:(name,value)=>saved.push({name,value})},async()=>'unit-receipt');
  assert.equal(result,'unit-receipt');
  const {first,last}=saved[0].value;
  assert.equal(first.probe.id,last.probe.id);
  assert.equal(first.probe.started,last.probe.started);
  assert(last.probe.cpu>=first.probe.cpu);
  assert(last.probe.sampledAtMs>first.probe.sampledAtMs);
  assert.equal(first.rows[0].id,process.pid);
  assert.equal(first.rows[0].role,'renderer');
  assert.throws(()=>process.kill(last.probe.id,0));
});
