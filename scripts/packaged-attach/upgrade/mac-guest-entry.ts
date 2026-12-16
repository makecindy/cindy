import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { serveMeasurements, unixSocketChannel, type GuestSources } from './guest-measure-core.ts';
import { guestEffectTool } from './mac-guest-tool.ts';
import { rounds, type MacRound } from './mac-round.ts';

export type { GuestSources };
const macProfile = { rounds, faultRounds: ['updater-retry','manual-reopen'], fault: 'native-open-fault', tool: guestEffectTool,
  capabilities: ['native-launch-events','renderer-inspector','original-invocation','click-correlation','synthetic-owner','model-queue-latches'] };
export const serveGuestMeasurements = (socket: string, run: string, round: MacRound, sources?: GuestSources, waitMs?: number) =>
  serveMeasurements(unixSocketChannel(socket), run, round, macProfile, sources, waitMs);

type Emit = Parameters<GuestSources['arm']>[1];
type Reply = { seq: number; ok: boolean; value: unknown };
type Supervision = { onReply(cb: (reply: Reply) => void): void; onEvent(cb: Emit): void;
  request(seq: number, method: string, input: unknown): void };
export function imageMeasurements(channel: Supervision, signal: AbortSignal): GuestSources {
  let sequence = 0;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  channel.onReply(reply => {
    const call = pending.get(reply.seq);
    if (!call) return;
    pending.delete(reply.seq);
    if (reply.ok === true) call.resolve(reply.value);
    else call.reject(Error('image measurement failed'));
  });
  signal.addEventListener('abort', () => {
    for (const call of pending.values()) call.reject(Error('image disconnected'));
    pending.clear();
  }, { once:true });
  function read<T>(method: string, input?: unknown): Promise<T> {
    signal.throwIfAborted();
    assert.ok(pending.size < 32);
    const seq = ++sequence;
    return new Promise<T>((resolve,reject) => {
      pending.set(seq,{resolve: value => resolve(value as T), reject});
      try { channel.request(seq,method,input); } catch (error) { pending.delete(seq); reject(error); }
    });
  }
  return {
    capabilities: () => read('capabilities'),
    arm: (scope,emit) => { channel.onEvent(emit); return read('subscribe-before-open',scope); },
    nextLaunch: oldPid => read('next-launch',oldPid), subscription: pid => read('subscription',pid),
    prepare: (round,pid) => read('prepare',{round,pid}), bannerState: () => read('banner-state'),
    observeClick: (id,pid) => read('arm-click',{id,pid}), resolve: input => read('resolve',input),
    snapshot: () => read('business-snapshot'), latch: input => read('model-latch',input),
    requestPermission: input => read('permission',input), waitPending: input => read('wait-pending',input),
    seal: () => read('seal'),
  };
}

export async function startImageObserver(socket: string, run: string, round: MacRound, ports: GuestSources) {
  const child = fork(new URL(import.meta.url), ['--image-child',socket,run,round],
    { execArgv:['--import','tsx'], stdio:['ignore','ignore','inherit','ipc'] });
  const exit = once(child,'exit');
  const operations = {
    capabilities: () => ports.capabilities(),
    'subscribe-before-open': (scope: Parameters<GuestSources['arm']>[0]) =>
      ports.arm(scope, event => { if (child.connected) child.send({run,event}); }),
    'next-launch': ports.nextLaunch.bind(ports), subscription: ports.subscription.bind(ports),
    prepare: (input: {round:MacRound; pid:number}) => ports.prepare(input.round,input.pid),
    'banner-state': () => ports.bannerState(), 'arm-click': (input: {id:string; pid:number}) => ports.observeClick(input.id,input.pid),
    resolve: ports.resolve.bind(ports), 'business-snapshot': () => ports.snapshot(), 'model-latch': ports.latch.bind(ports),
    permission: ports.requestPermission.bind(ports), 'wait-pending': ports.waitPending.bind(ports), seal: () => ports.seal(),
  };
  const ready = once(child,'message',{signal:AbortSignal.timeout(15_000)});
  child.on('message', async (msg: {run:string; seq:number; method: keyof typeof operations; input:never}) => {
    if (msg.run !== run || !Number.isSafeInteger(msg.seq) || !Object.hasOwn(operations,msg.method)) return;
    let reply: Reply;
    try { reply = {seq:msg.seq,ok:true,value:await operations[msg.method](msg.input)}; }
    catch { reply = {seq:msg.seq,ok:false,value:null}; }
    if (child.connected) child.send({run,reply});
  });
  async function close() {
    if (child.connected) child.disconnect();
    await exit;
  }
  try {
    const [first] = await Promise.race([ready,exit]);
    assert.ok(first?.run === run && first.ready === true);
  } catch (error) { await close(); throw error; }
  return close;
}

async function main() {
  const [mode,socket,run,round] = process.argv.slice(2);
  if (mode !== '--image-child' || !process.send || !process.connected || !rounds.includes(round as MacRound)) {
    process.stdout.write(JSON.stringify({status:'blocked',reason:'dedicated-image-supervisor-missing'}) + '\n');
    process.exitCode = 4;
    return;
  }
  let reply: (r: Reply) => void = () => {}, event: Emit | undefined;
  const alive = new AbortController();
  process.once('disconnect', () => alive.abort());
  process.on('message', (message: { run: string; reply?: Reply; event?: Parameters<Emit>[0] }) => {
    if (message.run !== run) return;
    if (message.reply) reply(message.reply);
    else if (message.event) event?.(message.event);
  });
  const source = imageMeasurements({ onReply:cb => { reply = cb; }, onEvent:cb => { event = cb; },
    request:(seq,method,input) => process.send!({run,seq,method,input}) }, alive.signal);
  const close = await serveGuestMeasurements(socket,run,round as MacRound,source);
  try {
    alive.signal.throwIfAborted();
    const disconnected = once(process,'disconnect');
    process.send({run,ready:true});
    await disconnected;
  } finally { await close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { process.stderr.write('guest observer failed\n'); process.exitCode = 5; });
}
