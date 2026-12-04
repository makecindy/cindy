import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { configureEngineObservation } from '@cindy/maker-core/observability';
import { observeFetch } from '@cindy/maker-core/request-observation';
import { validatePerformanceObservation, type PerformanceObservation } from '@cindy/maker-shared/performance-observation';
import { createOutboundTransport } from '../outbound-fetch';
import { createUtilityRequestObservation } from '../../utility-model/requestObservation';

it('counts the utility final object and the actual outbound JSON independently on the same attempt', async () => {
  const records: PerformanceObservation[] = [];
  const received: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    received.push(Buffer.concat(chunks).toString('utf8'));
    res.end('ok');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const stop = configureEngineObservation({sink:e=>records.push(e),processInstanceId:'d09-test',tier:'fixture',allowUnregisteredFixture:true});
  const transport = createOutboundTransport(()=>null,{warn(){},debug(){}},observeFetch);
  try {
    const url='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1/chat/completions';
    const cases: [Record<string,unknown>, number|null][] = [
      [{},0], [{tools:[]},0], [{tools:[{type:'function',function:{name:'private-tool'}}]},1],
      [{tools:null},null], [{functions:[{name:'private-tool'}]},null],
    ];
    for(const [fields,expected] of cases){
      const body={model:'test-model',messages:[{role:'user',content:'private-prompt'}],...fields};
      const json=JSON.stringify(body), start=records.length;
      const observation=createUtilityRequestObservation()!;
      const response=await observation.dispatch('chat-completions','omit',body,()=>transport.outboundFetch(url,{
        method:'POST',body:json,headers:{'content-type':'application/json'},
      }));
      expect(await response.text()).toBe('ok');
      expect(received.at(-1)).toBe(json);
      const pair=records.slice(start).filter(e=>e.eventName==='request.cache-conditions');
      expect(pair.map(e=>e.source)).toEqual(['utility.final-body','desktop.outbound-fetch']);
      expect(pair[0].attemptId).toBeTruthy();
      expect(pair[1].attemptId).toBe(pair[0].attemptId);
      for(const e of pair)expect(e.measurements.find(m=>m.name==='toolCount')).toMatchObject({
        value:expected,status:expected===null?'unavailable':'collected',
      });
    }
    expect(records.flatMap(validatePerformanceObservation)).toEqual([]);
    expect(JSON.stringify(records)).not.toMatch(/private-prompt|private-tool/);
  }finally{
    stop();
    server.closeAllConnections();
    await new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve()));
  }
});
