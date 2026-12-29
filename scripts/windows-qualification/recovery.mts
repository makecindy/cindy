import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { connect } from 'node:net';
import type { ProcessId } from './run-contract.ts';

export type Holder = ProcessId & {runId:string;nonce:string;path:string;inode:string};
export type Endpoint = {pid:number;instanceId:string;baseUrl:string};
export type Host = {process:ProcessId;wrapper:ProcessId;launcher:string;fileId:string;endpoint:Endpoint};
export async function until(check: () => Promise<boolean>) {
  const end = Date.now() + 30000;
  while (!await check()) { assert.ok(Date.now() < end,'receipt-timeout'); await delay(100); }
}
export async function release(h:Holder, held:Holder, signal:()=>void, receipt:()=>Promise<Holder|null>, exited:()=>Promise<boolean>) {
  assert.deepEqual(held,h,'holder-changed');
  if (!await receipt()) signal();
  await until(async () => {
    const result = await receipt(); if (!result) return false;
    assert.deepEqual(result,h,'release-receipt-changed'); return exited();
  });
}
export async function stopHost(h:Host, current:()=>Promise<Endpoint|null>, stop:()=>string|Promise<string>, gone:()=>Promise<boolean>, accepted = false) {
  const active = await current();
  if (active) assert.deepEqual(active,h.endpoint,'host-instance-changed');
  if (!accepted) { assert.ok(active,'missing-host-stop'); assert.equal((await stop()).trim(),'Cindy Host is stopping.'); }
  await until(async () => !(await current()) && await gone());
}
export async function portClosed(endpoint:string) {
  const u = new URL(endpoint);
  assert.ok(u.protocol === 'http:' && ['127.0.0.1','[::1]'].includes(u.hostname) && u.origin === endpoint && u.port);
  return new Promise<boolean>((resolve,reject) => {
    const socket = connect(Number(u.port),u.hostname.replace(/[\[\]]/g,''));
    socket.once('connect',() => { socket.destroy(); resolve(false); });
    socket.setTimeout(1500,() => socket.destroy(Error('endpoint-timeout')));
    socket.once('error',e => (e as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? resolve(true) : reject(e));
  });
}
