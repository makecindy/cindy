import webSocket from '@ohos.net.webSocket';
import http from '@ohos.net.http';
import util from '@ohos.util';
import engine from 'libcindy_agent_net.so';
import { accountUrl, readSession, request, saveSession } from './platform';
import { bindAgentNetGuest } from './protocol.generated';

// The invitation's network receives only requests prepared by the shared Agent-Net client.
// The signed-in Cindy account is used exclusively with the configured identity endpoint.
async function sharingFetch(url, init={}) {
  if (!String(url).startsWith('https://') || init.signal?.aborted) throw Error('AGENT_NET_REQUEST_UNAVAILABLE');
  const client=http.createHttp();
  let closed=false;
  const cancel=()=>{if(!closed){closed=true;client.destroy();}};
  init.signal?.addEventListener('abort',cancel);
  try {
    const response=await client.request(String(url),{
      method:init.method || 'GET',header:init.headers || {},extraData:init.body,
      maxRedirects:0,usingCache:false,connectTimeout:10000,readTimeout:15000,
      expectDataType:http.HttpDataType.ARRAY_BUFFER,maxLimit:2*1024*1024
    });
    const status=response.responseCode;
    if(closed || (status>=300 && status<400)) throw Error('AGENT_NET_REQUEST_UNAVAILABLE');
    const headers=new Map(Object.entries(response.header || {}).map(([k,v])=>[k.toLowerCase(),String(v)]));
    const raw=response.result || new ArrayBuffer(0);
    const text=async()=>typeof raw==='string' ? raw : util.TextDecoder.create('utf-8').decodeWithStream(new Uint8Array(raw));
    return {status,ok:status>=200 && status<300,redirected:false,headers:{get:k=>headers.get(k.toLowerCase()) ?? null},
      text,json:async()=>JSON.parse(await text()),arrayBuffer:async()=>raw};
  } finally {init.signal?.removeEventListener('abort',cancel);cancel();}
}

function sharingSocket(url,headers) {
  if (!url.startsWith('wss://')) throw Error('AGENT_NET_SOCKET_UNAVAILABLE');
  const ws=webSocket.createWebSocket();
  const finish=(code)=>{
    if (port.readyState===3) return;
    port.readyState=3;
    port.onclose?.({code:code || 1006});
  };
  const port={
    binaryType:'arraybuffer',readyState:0,bufferedAmount:0,
    send(data) {
      if (port.readyState!==1) throw Error('AGENT_NET_SOCKET_CLOSED');
      const bytes=typeof data==='string' || data instanceof ArrayBuffer ? data : data.slice().buffer;
      const size=typeof bytes==='string' ? bytes.length : bytes.byteLength;
      port.bufferedAmount+=size;
      ws.send(bytes).catch(()=>port.close()).finally(()=>{port.bufferedAmount-=size;});
    },
    close() {
      if (port.readyState>=2) return;
      port.readyState=2;
      ws.close().catch(()=>{}).finally(()=>finish(1000));
    }
  };
  ws.on('open',()=>{if(port.readyState===0){port.readyState=1;port.onopen?.({});}});
  ws.on('message',(_,data)=>{if(port.readyState===1)port.onmessage?.({data});});
  ws.on('close',(_,result)=>finish(result?.code));
  ws.on('error',()=>port.onerror?.({message:'AGENT_NET_SOCKET_FAILED'}));
  ws.connect(url,{header:headers}).catch(()=>finish(1006));
  return port;
}

export function connectGuestNetwork(app,client,options) {
  const accountId=app.session.id, generation=app.authEpoch, id=app.id;
  const cache=app.localCache;
  const key=name=>[accountId,id,'agent-net-guest',name];
  let closed=false, runtime;
  const current=()=>!closed && app.session?.id===accountId && app.authEpoch===generation && app.client===client;
  const guard=()=>{if(!current())throw Error('AGENT_NET_OWNER_CHANGED');};
  const ports={
    id,current,engine,fetch:sharingFetch,socket:sharingSocket,
    owner:{accountId,accountKey:'cn/'+accountId,generation},
    relay:app.settings.relays.route,
    readSecret:readSession,writeSecret:saveSession,
    readBook:name=>cache.read(key(name)),writeBook:(name,value)=>cache.write(key(name),value),
    async apiFetch(path,init) {
      if (path!=='/api/me/identity-card' || init.baseUrl!==accountUrl || init.method!=='POST') throw Error('AGENT_NET_IDENTITY_UNAVAILABLE');
      guard();
      const token=await app.token();
      guard();
      init.assertCurrent();
      const result=await request(accountUrl+path,init.body,token,'POST');
      guard();
      return result;
    }
  };
  const enable=()=>{
    guard();
    runtime ??= bindAgentNetGuest(ports,client,options);
    return runtime;
  };
  const ready=cache.read(key('active'));
  ready.catch(()=>{});
  return {
    async join(input,name) {
      guard();
      await cache.write(key('active'),true);
      return enable().join(input,name);
    },
    async request(path,params,legacy) {
      const enabled=await ready;
      guard();
      return runtime || enabled ? enable().request(path,params,legacy) : legacy();
    },
    mediaTarget(peer) {guard();return runtime?.mediaTarget(peer);},
    close() { closed=true; runtime?.close(); runtime=undefined; }
  };
}
