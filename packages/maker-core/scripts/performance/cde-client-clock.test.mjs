import test from 'node:test';
import assert from 'node:assert/strict';
import {channel} from 'node:diagnostics_channel';
import {EventEmitter} from 'node:events';
import {withClientClock} from './cde-client-clock.mjs';
test('client transport clocks only the requested call and restores the original methods', async()=>{
  const event={callId:'a'}; let tick=0;
  const send=async()=>{}, onmessage=()=>{};
  const transport={send,onmessage};
  const client={transport,async callTool(){
    await transport.send({method:'tools/call',id:2,params:{arguments:{callId:'a'}}});
    transport.onmessage({id:9,result:{}});
    transport.onmessage({id:2,result:{isError:true}});
    return {isError:true};
  }};
  const result=await withClientClock(event,'fixture','raw',async invoke=>{
    for(const args of [['other'],['fixture','raw']]){
      const child=Object.assign(new EventEmitter(),{spawnargs:args,pid:42});
      channel('child_process').publish({process:child});child.emit('spawn');
    }
    return invoke(client,{});
  },()=>++tick);
  assert.equal(result.isError,true);assert.deepEqual(event.clientProcessCreate,{pid:42,at:2});
  assert.deepEqual(event.clientCall,{start:3,end:6});
  assert.deepEqual(event.clientFrames.map(f=>[f.phase,f.at,f.id]),[['send',4,2],['receive',5,2]]);
  assert.equal(event.clientFrames[1].businessError,true);assert.equal(event.clock.pid,process.pid);
  assert.deepEqual(transport,{send,onmessage});
});
test('transport hooks are restored if client rejects',async()=>{
  const transport={send:async()=>{},onmessage:()=>{}},original={...transport},event={};
  await assert.rejects(withClientClock(event,'f','r',invoke=>invoke({transport,callTool:async()=>{throw Error('failed');}},{})),/failed/);
  assert.deepEqual(transport,original);assert.equal(event.clientCall,undefined);
});
