import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { GuestSources } from './guest-measure-core.ts';
import { rollbackReceipt, lockedTarget, overwriteTarget, releaseOnFailure, windowsUpdateLog } from './windows-update-log.ts';

const ps = () => {
  assert.equal(process.platform,'win32','blocked: Windows required');
  return path.join(process.env.SystemRoot!,'System32/WindowsPowerShell/v1.0/powershell.exe');
};
const args = ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',fileURLToPath(new URL('windows-observe.ps1',import.meta.url))];
const run = async (...params: string[]) => (await promisify(execFile)(ps(),[...args,...params],{ windowsHide:true,timeout:15000,maxBuffer:32768 })).stdout.trim();
export const interactiveDesktop = async () => process.platform === 'win32' && await run('Desktop') === '1';
export type Proc = { pid:number; birth:string; parent:number; image:string; command:string; windowPid:number };
export async function observeProcess(pid: number): Promise<Proc> {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const row = JSON.parse(await run('Process','-ProcessId',String(pid)));
  assert.equal(row.pid,pid); return { ...row,image:await realpath(row.image) };
}
async function witness(params: string[]) {
  const child = spawn(ps(),[...args,...params],{windowsHide:true});
  const exited = once(child,'close');
  void exited.catch(() => {});
  child.stderr.resume();
  const lines = createInterface({ input:child.stdout })[Symbol.asyncIterator]();
  const timer = setTimeout(() => child.kill(), 200000);
  void exited.finally(() => clearTimeout(timer)).catch(() => {});
  async function line() { const row = await lines.next(); assert.ok(!row.done,'blocked: probe unavailable'); return String(row.value); }
  return { child, line, exited };
}
type Exit = {pid:number; birth:string; code:number; exitAt:string};
export async function armOldExit(old: Proc) {
  const probe = await witness(['WaitOld','-ProcessId',String(old.pid)]);
  try { assert.equal(await probe.line(),old.birth); } catch (e) { probe.child.kill(); throw e; }
  return async () => {
    const result: Exit = JSON.parse(await probe.line()); assert.equal((await probe.exited)[0],0);
    assert.ok(result.pid === old.pid && result.birth === old.birth && result.code === 0); return result;
  };
}
export async function holdOverwrite(root: string, old: Record<string,string>, next: Record<string,string>, exe: string, log: string, signal: AbortSignal) {
  const name = overwriteTarget(old,next,exe), file = await lockedTarget(root,name), read = await windowsUpdateLog(log);
  const probe = await witness(['Hold','-File',file,'-Hash',old[name]]);
  try { assert.equal(await probe.line(),'held'); } catch (e) { probe.child.kill(); throw e; }
  const released = releaseOnFailure(read,async () => {
    probe.child.stdin.end('\n'); assert.equal(await probe.line(),'released'); assert.equal((await probe.exited)[0],0);
  },signal);
  void released.catch(() => {});
  return { file,read,released };
}

type Observer = { pid:number; image:string; cwd:string };
type Host = Observer & { birth:string; instance:string; owner:string; generation:number };
export async function observerLocation(pid: number, registeredWorkingDirectory: string): Promise<Observer> {
  return { pid,image:(await observeProcess(pid)).image,cwd:await realpath(registeredWorkingDirectory) };
}
function externalObservers(install: string, host: Observer, probes: Observer[]) {
  const outside = (p: string) => path.win32.isAbsolute(p) && /^(?:\.\.(?:\\|$)|[A-Z]:\\)/i.test(path.win32.relative(install,p));
  return path.win32.isAbsolute(install) && probes.length > 0 && [host,...probes].every(p => outside(p.image) && outside(p.cwd));
}
export function windowsPreflight(input: {packages:boolean; gui:boolean; privateAccount:boolean; prerequisites:boolean; pipeVerified:boolean;
  install:string; host:Observer; probes:Observer[]}, platform = process.platform) {
  if (platform !== 'win32' || !input.packages || !input.gui || !input.privateAccount || !input.prerequisites || !input.pipeVerified)
    return {status:'blocked',reason:'Windows packages, isolated desktop or pipe evidence unavailable'};
  if (!externalObservers(input.install,input.host,input.probes))
    return {status:'blocked',reason:'observer location unproven'};
  return {status:'ready'};
}
export { fileHash as updaterHash } from './windows-update-log.ts';
type Attempt = { number:number; pid:number; birth:string; after:string };
export function bindWindowsLaunch(e: {old:Proc; updater:Proc; successor?:Proc; exit:Exit; attempts:Attempt[]; attempt:number;
  temp:string; installExe:string; updaterHash:string; pinnedHash:string; version:string; expectedVersion:string; sameHost:[Host,Host]; probes:Observer[]; lines:string[]}) {
  const {old,updater,successor:w} = e, win = path.win32;
  assert.ok(externalObservers(win.dirname(e.installExe),e.sameHost[0],e.probes),'blocked: observer location');
  assert.ok(e.sameHost[0].owner && e.sameHost[0].instance && e.sameHost[0].birth && Number.isSafeInteger(e.sameHost[0].generation));
  assert.ok(e.exit.code === 0 && e.exit.pid === old.pid && e.exit.birth === old.birth,'old exit not witnessed');
  const sweep = e.lines.filter(s => s.startsWith('[proc-sweep]'));
  const protectedPids = [old.pid,e.sameHost[0].pid,...e.probes.map(p => p.pid)];
  for (const s of sweep.filter(s => s.startsWith('[proc-sweep] kill '))) {
    const m = / \(pid (\d+)\) → (true|false)$/.exec(s);
    if (!m || protectedPids.includes(+m[1])) throw Error('blocked: protected or unknown sweep');
  }
  const rel = win.relative(e.temp,updater.image);
  assert.match(rel,/^cindy-update-(\d+)\\cindy-updater-\1\.exe$/i);
  assert.ok(updater.parent === old.pid && BigInt(updater.birth) >= BigInt(old.birth) && BigInt(updater.birth) <= BigInt(e.exit.exitAt));
  assert.deepEqual([...updater.command.matchAll(/(?:^|\s)--pid\s+"?(\d+)"?(?=\s|$)/g)].map(m => +m[1]),[old.pid]);
  assert.match(e.pinnedHash,/^[0-9a-f]{64}$/); assert.equal(e.updaterHash,e.pinnedHash);
  assert.ok(w && w.parent === updater.pid && w.pid !== old.pid && w.pid === w.windowPid && BigInt(w.birth) > BigInt(e.exit.exitAt),'unbound successor');
  assert.equal(win.relative(e.installExe,old.image),''); assert.equal(win.relative(e.installExe,w.image),'');
  const attempt = e.attempts.at(-1);
  assert.ok(attempt && e.attempts.length === e.attempt && e.attempts.every((a,i) => a.number === i+1) && attempt.pid === w.pid &&
    attempt.birth === w.birth && BigInt(w.birth) >= BigInt(attempt.after),'wrong launch attempt');
  assert.equal(e.version,e.expectedVersion); assert.deepEqual(...e.sameHost);
  return {pid:w.pid,birth:w.birth,sweep};
}
export function windowsLaunchSource(first: Awaited<ReturnType<GuestSources['nextLaunch']>>,
  observe: () => Promise<Parameters<typeof bindWindowsLaunch>[0]>, inspector: (pid:number) => Promise<number>): Pick<GuestSources,'nextLaunch'> {
  return { async nextLaunch(oldPid) {
    if (!oldPid) return {...first};
    const e = await observe(); assert.equal(e.old.pid,first.pid); assert.equal(e.old.birth,first.birth); assert.equal(oldPid,first.pid);
    const {pid,birth} = bindWindowsLaunch(e); return {pid,birth,inspectorPort:await inspector(pid)};
  } };
}

export function recoveryLaunch(receipt: ReturnType<typeof rollbackReceipt>, e: Parameters<typeof bindWindowsLaunch>[0],
  trigger: {at:string; zip?:string}, versions: {old:string; next:string}) {
  const retry = receipt.action === 'retry';
  if (retry) assert.equal(path.win32.relative(path.win32.join(path.win32.dirname(e.updater.image),'retry.zip'),trigger.zip ?? ''),'');
  assert.ok(versions.old && versions.next && versions.old !== versions.next && BigInt(trigger.at) >= BigInt(e.exit.exitAt));
  assert.ok(e.successor && BigInt(e.successor.birth) > BigInt(trigger.at));
  const launch = bindWindowsLaunch({...e,attempt:retry ? 2 : 1,expectedVersion:retry ? versions.next : versions.old});
  return {...launch,status:retry ? 'updated-after-retry' : 'abandoned-old-relaunched'};
}
