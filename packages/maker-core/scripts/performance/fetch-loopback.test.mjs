import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import test from 'node:test';
import {listenFetchLoopback} from './fetch-loopback.mjs';

test('archived port 1720 is rejected by Fetch before TCP', async () => {
  await assert.rejects(fetch('http://127.0.0.1:1720/'), e=>e.cause?.message === 'bad port');
});

test('bind retry, owned Fetch handshake, and three engines leave workload counting intact', async t => {
  const requests=[];
  const server=createServer((req,res)=>{requests.push(req.url);res.writeHead(400).end();});
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const original=server.listen.bind(server);
  let calls=0;
  t.mock.method(server,'listen',function(...args) {
    if (++calls===1) {
      queueMicrotask(()=>server.emit('error',Object.assign(Error('busy'),{code:'EADDRINUSE'})));
      return this;
    }
    return original(...args);
  });
  const port=await listenFetchLoopback(server);
  assert(port>=49152 && port<=65535);
  assert.deepEqual(server.address(),{address:'127.0.0.1',family:'IPv4',port});
  assert(calls>=2);
  assert.deepEqual(requests,[]);
  for (const engine of ['codex','pi','claude-code']) {
    const res=await fetch('http://127.0.0.1:'+port+'/'+engine,{method:'POST'});
    assert.equal(res.status,400);
    await res.text();
  }
  assert.deepEqual(requests,['/codex','/pi','/claude-code']);
});

test('wrong-listener response cannot start a workload or leak a bound socket',async t=>{
  const handler=()=>assert.fail('health probe reached workload');
  const server=createServer(handler);
  const listeningHandlers=server.rawListeners('listening');
  let fetches=0;
  t.mock.method(globalThis,'fetch',async()=>{fetches++;return new Response(null,{status:204});});
  await assert.rejects(listenFetchLoopback(server),/No Fetch-reachable/);
  assert(fetches>1 && fetches<=12);
  assert.equal(server.listening,false);
  assert.deepEqual(server.rawListeners('request'),[handler]);
  assert.deepEqual(server.rawListeners('listening'),listeningHandlers);
});
