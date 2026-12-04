import assert from 'node:assert/strict';
import test from 'node:test';
import {lookupPrompt, nativeLookupCall} from './experience-task.mjs';
import {digest, joinLookup} from './lookup-probe.mjs';

const marker = 'aaaaaaaaaaaaaaaa1111111111111111';
const code = 'bbbbbbbbbbbbbbbb2222222222222222';
const ticket = 'batchscope-test-ticket';
const alias = 'c_123456789abc_lookup_batch_12345678';

test('Pi discovers the imported lookup alias and receives no service answer in the prompt', () => {
  const pi = lookupPrompt('pi', ticket, marker);
  for (const part of [ticket, 'cindy_mcp_list_tools', 'server=companion_connections', 'query=lookup_batch',
    'cindy_mcp_call_tool', marker.slice(0,16), marker.slice(16)]) assert(pi.includes(part));
  for (const hidden of [alias, marker, code]) assert(!pi.includes(hidden));
  const usual = lookupPrompt('codex',ticket,marker);
  assert.equal(lookupPrompt('claude-code',ticket,marker), usual);
  assert(!usual.includes('companion_connections'));
});

function nativeLines({server='companion_connections',tool=alias,rpcId='call1',isError=false,answer=code}={}) {
  return [
    {role:'user',content:lookupPrompt('pi',ticket,marker)},
    {role:'assistant',content:[{type:'toolCall',id:'call1',name:'cindy_mcp_call_tool',
      arguments:{server,tool,args:{ticket}}}]},
    {role:'toolResult',toolCallId:rpcId,isError,content:[{type:'text',text:'VALIDATION='+answer}]},
    {role:'assistant',content:[{type:'text',text:marker+'\n\nVALIDATION='+code}]},
  ].map(message=>JSON.stringify({message}));
}
test('a matching final reply only qualifies with the exact imported tool, same-call result and service lookup', () => {
  assert.equal(nativeLookupCall(nativeLines(),'pi',ticket,code).call.tool,alias);
  for (const invalid of [{server:'cindy',tool:'ghost_list'},{rpcId:'other'}, {isError:true},{answer:'wrong'}]) {
    assert.throws(()=>nativeLookupCall(nativeLines(invalid),'pi',ticket,code));
  }
  const discovery = [{instance:'service',id:1,method:'tools/list',phase:'sent',at:1}];
  assert.throws(()=>joinLookup(discovery,ticket,code));
  const events = [...discovery,
    {instance:'service',id:2,method:'tools/call',phase:'received',at:2},
    {instance:'service',id:2,phase:'lookup',ticket,codeHash:digest(code),at:3},
    {instance:'service',id:2,method:'tools/call',phase:'sent',at:4}];
  assert.equal(joinLookup(events,ticket,code).rpcId,2);
  assert.throws(()=>joinLookup(events,ticket,'incorrect-code'));
});
