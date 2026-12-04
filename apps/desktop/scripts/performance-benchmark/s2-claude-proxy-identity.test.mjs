import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { require as tsRequire } from 'tsx/cjs/api';

const { createAnthropicCompatProxy } = tsRequire('../../../../packages/anthropic-compat-proxy/src/server.ts', import.meta.url);

test('real loopback proxy preserves session headers but cannot distinguish generations on the same handle', async () => {
  const enrolled = randomUUID(), foreign = randomUUID(), retired = randomUUID();
  const observations = [];
  let bound = false;
  const upstream = createServer((req,res) => {
    const header = req.headers['x-claude-code-session-id'];
    observations.push({present:typeof header==='string',matchesBoundHandle:bound && header===enrolled});
    req.resume();
    res.writeHead(200, {'content-type':'application/json'});
    res.end('{"ok":true}');
  });
  upstream.listen(0,'127.0.0.1');
  await once(upstream,'listening');
  let proxy;
  try {
    const url='http://127.0.0.1:'+upstream.address().port;
    proxy=await createAnthropicCompatProxy({upstream:url,transformRequest:[],routingTransform:()=>({upstreamOverride:url})});
    // Case labels are known only to the test client. The upstream cannot use them as proof.
    const cases=[
      ['before-binding',enrolled,false,false],['missing-header',null,true,false],
      ['retired-handle',retired,true,false],['foreign-session',foreign,true,false],
      ['enrolled-foreground',enrolled,true,true],['enrolled-auxiliary',enrolled,true,true],
      ['late-generation-same-handle',enrolled,true,true],
    ];
    for(const [label,id,hasBinding,expected] of cases){
      bound=hasBinding;
      const headers={'content-type':'application/json'};
      if(id) headers['x-claude-code-session-id']=id;
      const r=await fetch(proxy.url+'/v1/messages',{method:'POST',headers,
        body:JSON.stringify({model:'local-fixture',max_tokens:1,messages:[{role:'user',content:'fixture'}]})});
      assert.equal(r.status,200);
      await r.text();
      assert.deepEqual(observations.at(-1),{present:id!==null,matchesBoundHandle:expected},label);
    }
    assert.equal(observations.length,cases.length);
    assert.deepEqual(observations[4],observations[5]);
    assert.deepEqual(observations[4],observations[6]);
    if(process.env.S2_PROXY_ID_EVIDENCE) await writeFile(process.env.S2_PROXY_ID_EVIDENCE,
      JSON.stringify(cases.map(([label],i)=>({label,...observations[i],actualDesktopGeneration:null})),null,2),{flag:'wx'});
  } finally {
    try {await proxy?.dispose();} finally {
      const closed=once(upstream,'close');upstream.close();upstream.closeAllConnections();await closed;
    }
  }
});
