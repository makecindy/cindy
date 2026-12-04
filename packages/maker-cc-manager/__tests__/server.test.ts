/**
 * Server smoke tests: hello handshake + unknown method + initialized gate.
 *
 * Uses an in-memory pair of net.Socket via net.createServer + net.connect to a
 * Unix socket in OS temp dir. Skipped if the platform can't create unix sockets
 * (rare; Windows since build 17063 supports them).
 */

import * as net from 'node:net';
import { Duplex } from 'node:stream';
import * as path from 'node:path';
import * as os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RpcClient, RpcClientError } from '../src/client.js';
import { ManagerServer } from '../src/server.js';
import { PROTOCOL_VERSION } from '../src/protocol.js';

interface Ctx {
  server: ManagerServer;
  socketPath: string;
  socket: net.Socket;
  client: RpcClient;
}

let ctx: Ctx | null = null;

/**
 * Cross-platform IPC path:
 *   - posix: unix socket file under os.tmpdir()
 *   - win32: named pipe under \\.\pipe\ (unix sockets in tmpdir get EACCES)
 *
 * Node's net.createServer.listen() accepts both formats transparently.
 */
function makeIpcPath(): string {
  const uniq = `cc-mgr-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\${uniq}`;
  }
  return path.join(os.tmpdir(), `${uniq}.sock`);
}

beforeEach(async () => {
  const socketPath = makeIpcPath();
  const server = new ManagerServer({
    socketPath,
    managerVersion: 'test-0.0.0',
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  });
  await server.start();
  const socket = net.connect(socketPath);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  const client = new RpcClient(socket);
  ctx = { server, socketPath, socket, client };
});

afterEach(async () => {
  if (!ctx) return;
  ctx.client.dispose();
  ctx.socket.destroy();
  await ctx.server.stop();
  ctx = null;
});

describe('ManagerServer Phase 1 skeleton', () => {
  it('returns hello response with server version', async () => {
    const res = await ctx!.client.hello();
    expect(res.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(res.managerVersion).toBe('test-0.0.0');
  });

  it('rejects mismatched protocol version', async () => {
    await expect(
      ctx!.client.request('protocol/hello', { protocolVersion: 999 }),
    ).rejects.toBeInstanceOf(RpcClientError);
    try {
      await ctx!.client.request('protocol/hello', { protocolVersion: 999 });
    } catch (err) {
      expect((err as RpcClientError).rpcError.code).toBe('INVALID_PROTOCOL_VERSION');
    }
  });

  it('returns NOT_INITIALIZED for any method before hello', async () => {
    try {
      await ctx!.client.request('query/start', { sessionId: 'x' });
      throw new Error('expected rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(RpcClientError);
      expect((err as RpcClientError).rpcError.code).toBe('NOT_INITIALIZED');
    }
  });

  it('returns UNKNOWN_METHOD for an unregistered method (after hello)', async () => {
    await ctx!.client.hello();
    try {
      await ctx!.client.request('totally/made-up', {});
      throw new Error('expected rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(RpcClientError);
      expect((err as RpcClientError).rpcError.code).toBe('UNKNOWN_METHOD');
    }
  });

  it('honors setHandler for custom methods', async () => {
    ctx!.server.setHandler('echo/test', async (params) => ({ echoed: params }));
    await ctx!.client.hello();
    const result = await ctx!.client.request<{ echoed: unknown }>('echo/test', { hello: 'world' });
    expect(result.echoed).toEqual({ hello: 'world' });
  });
});

// Production RpcClient + ManagerServer protocol extension (integration, existing socket tier).
// Missing coverage: negotiated timing, old peers, rejected handlers and observer failure.
// Minimal input: one registered method called with/without timing capability.
describe('optional handler timing', () => {
  it.each([true, false])('preserves business results with handlerTiming support=%s', async supported => {
    const {server,socket}=ctx!;
    ctx!.client.dispose();
    const rows: Array<{method:string;ok:boolean;remoteHandlerDurationMs?:number}>=[];
    ctx!.client=new RpcClient(socket,{observeRequest:method=>o=>{rows.push({method,...o});}});
    if(!supported)server.setHandler('protocol/hello', (_params, context)=>{
      context.initialized=true;return {protocolVersion:PROTOCOL_VERSION};
    });
    server.setHandler('query/send',()=>({accepted:true}));
    server.setHandler('session/kill',()=>{throw Object.assign(Error('missing'),{code:'SESSION_NOT_FOUND'});});
    await ctx!.client.hello();
    await expect(ctx!.client.request('query/send',{})).resolves.toEqual({accepted:true});
    await expect(ctx!.client.request('session/kill',{})).rejects.toBeInstanceOf(RpcClientError);
    expect(rows.map(r=>[r.method,r.ok])).toEqual([['protocol/hello',true],['query/send',true],['session/kill',false]]);
    expect(rows[0].remoteHandlerDurationMs).toBeUndefined();
    for(const row of rows.slice(1)){
      if(supported)expect(row.remoteHandlerDurationMs).toBeGreaterThanOrEqual(0);
      else expect(row.remoteHandlerDurationMs).toBeUndefined();
    }
  });

  it('omits diagnostics without a recording observer and tolerates observer failures', async () => {
    const {server,socket}=ctx!;const wire: any[]=[];
    const capture=(chunk:Buffer)=>{for(const line of chunk.toString().trim().split('\n'))wire.push(JSON.parse(line));};
    socket.on('data',capture);
    server.setHandler('query/send',()=>({accepted:true}));
    await ctx!.client.hello();await ctx!.client.request('query/send',{});
    expect(wire.at(-1).diagnostics).toBeUndefined();
    ctx!.client.dispose();
    ctx!.client=new RpcClient(socket,{observeRequest:()=>()=>{throw Error('observer failed');}});
    await ctx!.client.hello();
    await expect(ctx!.client.request('query/send',{})).resolves.toEqual({accepted:true});
    socket.off('data',capture);
  });
});

// RpcClient lifecycle gap: EOF on an allowHalfOpen stream previously left pending
// RPC/diagnostic work unresolved. In-memory unit boundary, no real timed waits.
it('closes pending observation exactly once on EOF, ignoring subsequent close', async () => {
  const rows:boolean[]=[];let closes=0;
  const stream=new Duplex({read(){},write(_chunk,_enc,cb){cb();}});
  const client=new RpcClient(stream,{onClose:()=>{closes++;},observeRequest:()=>o=>{rows.push(o.ok);}});
  const pending=client.request('query/send',{});const rejected=expect(pending).rejects.toThrow('closed');
  stream.push(null);await rejected;
  stream.emit('close');client.dispose();stream.destroy();
  expect(rows).toEqual([false]);expect(closes).toBe(1);
});

it('pairs out-of-order diagnostic replies and ignores invalid or unsolicited timing', async () => {
  const requests:any[]=[];const rows:Array<{method:string;ok:boolean;remoteHandlerDurationMs?:number}>=[];
  const stream=new Duplex({read(){},write(chunk,_enc,cb){requests.push(JSON.parse(chunk.toString()));cb();}});
  const client=new RpcClient(stream,{observeRequest:method=>o=>{rows.push({method,...o});}});
  const reply=(id:number,duration:unknown,result:unknown={})=>stream.push(JSON.stringify({type:'response',id,result,diagnostics:{handlerDurationMs:duration}})+'\n');
  try{
    const hello=client.hello();reply(requests.at(-1).id,42,{protocolVersion:PROTOCOL_VERSION,capabilities:{handlerTiming:true}});await hello;
    const a=client.request('query/send',{});const aid=requests.at(-1).id;
    const b=client.request('session/list',{});const bid=requests.at(-1).id;
    expect(requests.at(-1).diagnostics).toEqual({handlerTiming:true});
    reply(bid,3);reply(aid,-1);await Promise.all([a,b]);
    expect(rows).toEqual([{method:'protocol/hello',ok:true},{method:'session/list',ok:true,remoteHandlerDurationMs:3},{method:'query/send',ok:true}]);
  }finally{client.dispose();stream.destroy();}
});

it('settles diagnostic timeout once and ignores late responses', async () => {
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  const requests:any[]=[];const outcomes:boolean[]=[];
  const stream=new Duplex({read(){},write(chunk,_enc,cb){requests.push(JSON.parse(chunk.toString()));cb();}});
  const client=new RpcClient(stream,{observeRequest:()=>o=>{outcomes.push(o.ok);}});
  try{
    const pending=client.request('query/send',{}, {timeoutMs:10});const rejection=expect(pending).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(10);await rejection;
    stream.push(JSON.stringify({type:'response',id:requests[0].id,result:{}})+'\n');await Promise.resolve();
    client.dispose();expect(outcomes).toEqual([false]);
  }finally{client.dispose();stream.destroy();vi.useRealTimers();}
});

it('settles encoding failure and ignores observer-start exceptions', async () => {
  const outcomes:boolean[]=[];const requests:any[]=[];
  const stream=new Duplex({read(){},write(chunk,_enc,cb){requests.push(JSON.parse(chunk.toString()));cb();}});
  const client=new RpcClient(stream,{observeRequest:method=>{
    if(method==='session/list')throw Error('diagnostic start failed');
    return o=>{outcomes.push(o.ok);};
  }});
  try{
    const cycle:{self?:unknown}={};cycle.self=cycle;
    await expect(client.request('query/send',cycle)).rejects.toThrow();
    expect(outcomes).toEqual([false]);
    const request=client.request('session/list',{});
    expect(requests.at(-1).diagnostics).toBeUndefined();
    stream.push(JSON.stringify({type:'response',id:requests.at(-1).id,result:{sessions:[]}})+'\n');
    await expect(request).resolves.toEqual({sessions:[]});
    expect(outcomes).toEqual([false]);
  }finally{client.dispose();stream.destroy();}
});
