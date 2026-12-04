import { app, contentTracing } from 'electron';
import { mkdir, lstat, rename, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { acquireChromiumTrace } from './chromium-trace-owner';

export const NATIVE_MEMORY_STAGES = ['baseline', 'loaded', 'left-idle', 'archived-idle'] as const;
type Stage = typeof NATIVE_MEMORY_STAGES[number];
type Identity = {runId?: string; buildId?: string; scenarioId?: string; windowId?: string};
type ProcessIdentity = {pid: number; creationTime: number | null; role: string};
interface TracingPort {
  enableHeapProfiling?(options: {mode: 'all'; samplingRate: number; stackMode: 'native'}): Promise<void>;
  startRecording(options: Electron.TraceConfig): Promise<void>;
  stopRecording(file: string): Promise<string>;
  getTraceBufferUsage(): Promise<{percentage: number}>;
}
export interface NativeMemoryPorts {
  tracing: TracingPort;
  processes(): ProcessIdentity[];
  virtualMemory(processes: ProcessIdentity[]): Promise<unknown>;
  wait(ms: number): Promise<void>;
}

// No addresses, module paths, working-set trimming or allocator mutation. Hold
// each process handle and compare its OS creation instant before and after walking.
// These are disjoint virtual address classes, not resident bytes or allocator sizes.
export const WINDOWS_VIRTUAL_MEMORY_SCRIPT = `
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CindyNativeMemory {
 [StructLayout(LayoutKind.Sequential)] public struct Region {
  public IntPtr BaseAddress; public IntPtr AllocationBase; public uint AllocationProtect;
  public UIntPtr RegionSize; public uint State; public uint Protect; public uint Type;
 }
 [DllImport("kernel32.dll",SetLastError=true)] public static extern IntPtr OpenProcess(uint access,bool inherit,int id);
 [DllImport("kernel32.dll",SetLastError=true)] public static extern bool CloseHandle(IntPtr handle);
 [DllImport("kernel32.dll",SetLastError=true)] public static extern UIntPtr VirtualQueryEx(IntPtr handle,IntPtr address,out Region region,UIntPtr length);
 public static long[] Walk(IntPtr handle) {
  long[] totals=new long[7]; long address=0; int limit=1000000;
  for(int i=0;i<limit;i++) {
   Region r; var bytes=VirtualQueryEx(handle,new IntPtr(address),out r,new UIntPtr((uint)Marshal.SizeOf(typeof(Region))));
   if(bytes.ToUInt64()==0) { if(address==0 || Marshal.GetLastWin32Error()!=87) throw new Exception("query-incomplete"); return totals; }
   long size=checked((long)r.RegionSize.ToUInt64()); if(size<=0) throw new Exception("invalid-region");
   if(r.State==0x1000) { totals[0]+=size; if(r.Type==0x20000)totals[1]+=size;else if(r.Type==0x40000)totals[2]+=size;else if(r.Type==0x1000000)totals[3]+=size;else totals[4]+=size; }
   else if(r.State==0x2000)totals[5]+=size;
   totals[6]++;long next=checked(r.BaseAddress.ToInt64()+size);if(next<=address)throw new Exception("invalid-region-order");address=next;
  }
  throw new Exception("region-limit");
 }
}
'@
$result=@()
foreach($entry in ($env:CINDY_NATIVE_MEMORY_PIDS | ConvertFrom-Json)) {
 $handle=[IntPtr]::Zero;$p=$null
 try {
  $p=[Diagnostics.Process]::GetProcessById([int]$entry.pid)
  $born=$p.StartTime.ToUniversalTime();$bornMs=([DateTimeOffset]$born).ToUnixTimeMilliseconds()
  if($null -eq $entry.creationTime -or [Math]::Abs($bornMs-[double]$entry.creationTime) -gt 5 -or $p.HasExited){throw 'identity-unavailable'}
  $handle=[CindyNativeMemory]::OpenProcess(0x400,$false,[int]$entry.pid)
  if($handle -eq [IntPtr]::Zero){throw 'query-unavailable'}
  $values=[CindyNativeMemory]::Walk($handle)
  $p.Refresh();if($p.HasExited -or $p.StartTime.ToUniversalTime() -ne $born){throw 'generation-changed'}
  $result+=@{pid=$entry.pid;role=$entry.role;status='collected';birthUtc=$born.ToString('o');birthTicks=$born.Ticks.ToString();committedBytes=$values[0];privateCommittedBytes=$values[1];mappedCommittedBytes=$values[2];imageCommittedBytes=$values[3];otherCommittedBytes=$values[4];reservedBytes=$values[5];regionCount=$values[6]}
 } catch {$result+=@{pid=$entry.pid;role=$entry.role;status='unavailable';missingReason='identity-or-virtual-query-failed'}}
 finally {if($handle -ne [IntPtr]::Zero){[CindyNativeMemory]::CloseHandle($handle)|Out-Null};if($p){$p.Dispose()}}
}
ConvertTo-Json -Depth 5 -Compress -InputObject @($result)
`;

export async function sampleNativeVirtualMemory(processes: ProcessIdentity[]): Promise<unknown> {
  if (process.platform !== 'win32') return {status: 'unsupported', reason: 'windows-virtual-query-only'};
  if (!processes.length || processes.length > 128 || processes.some(p => !Number.isSafeInteger(p.pid) || p.pid <= 0))
    throw new Error('Invalid owned process inventory');
  return new Promise((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_VIRTUAL_MEMORY_SCRIPT], {
    windowsHide: true, timeout: 20_000, maxBuffer: 1024 * 1024,
    env: {...process.env, CINDY_NATIVE_MEMORY_PIDS: JSON.stringify(processes)},
  }, (error, stdout) => {
    if (error) return reject(new Error('native-virtual-query-failed'));
    try { resolve({status: 'collected', processes: JSON.parse(stdout), scope: 'VirtualQueryEx committed address-space classes; not resident or allocator bytes'}); }
    catch { reject(new Error('native-virtual-query-invalid-receipt')); }
  }));
}

const defaults: NativeMemoryPorts = {
  tracing: contentTracing,
  processes: () => app.getAppMetrics().map(p => ({pid: p.pid, creationTime: p.creationTime ?? null, role: p.type})),
  virtualMemory: sampleNativeVirtualMemory,
  wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
};
let profiling: Promise<'enabled' | 'unavailable'> | undefined;

/** Explicit private diagnostic only. Caller owns a newly isolated anonymous
 * profile and absolute output parent. Native sampling stays enabled until this
 * diagnostic application's exit; Electron exposes no disableHeapProfiling API.
 * Normal captures never call this function. Per-stage trace ownership is released
 * only after Chromium's actual start/stop settles, including a late timeout.
 */
export async function captureNativeMemory(
  {directory, stage, identity}: {directory: string; stage: Stage; identity: Identity},
  ports: NativeMemoryPorts = defaults,
) {
  if (!path.isAbsolute(directory) || !NATIVE_MEMORY_STAGES.includes(stage)) throw new Error('Invalid private native capture target');
  const release = acquireChromiumTrace();
  if (!release) throw new Error('chromium-trace-busy');
  const folder = path.join(directory, stage), file = path.join(folder, 'native-memory.json');
  const partialFile = path.join(folder, 'native-memory.partial.json');
  let started = false, startPending = false, stopPending = false, released = false;
  const releaseOnce = () => { if (!released) { released = true; release(); } };
  const startedAt = new Date().toISOString(), start = performance.now();
  let before: ProcessIdentity[] = [];
  let heapProfiling: 'enabled' | 'unavailable' = 'unavailable';
  const deadline = async <T>(work: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([work, new Promise<never>((_, reject) => {timer=setTimeout(()=>reject(new Error('native-capture-deadline')),ms);})]); }
    finally {if(timer)clearTimeout(timer);}
  };
  try {
    await mkdir(folder, {recursive: false, mode: 0o700});
    const enable = () => ports.tracing.enableHeapProfiling
      ? ports.tracing.enableHeapProfiling({mode:'all',samplingRate:100_000,stackMode:'native'}).then(()=>'enabled' as const,()=>'unavailable' as const)
      : Promise.resolve('unavailable' as const);
    // Injected test ports are isolated; production only enables native sampling once.
    const ready = ports === defaults ? profiling ??= enable() : enable();
    heapProfiling = await deadline(ready, 15_000);
    // Heap profiling may create its own service process. Inventory after enable
    // so it receives a genuine generation binding rather than an inferred role.
    before = ports.processes();
    const starting = ports.tracing.startRecording({
      recording_mode: 'record-until-full', trace_buffer_size_in_kb: 32 * 1024,
      included_categories: ['disabled-by-default-memory-infra'],
      memory_dump_config: {triggers: [{mode: 'detailed', periodic_interval_ms: 1000}]},
    });
    startPending = true;
    try {await deadline(starting, 15_000); started = true; startPending = false;}
    catch(error) {
      // Do not release the lease while a late start can still turn tracing on.
      void starting.then(()=>ports.tracing.stopRecording(path.toNamespacedPath(partialFile))).catch(()=>{}).finally(releaseOnce);
      throw error;
    }
    await ports.wait(2200);
    const buffer = await deadline(ports.tracing.getTraceBufferUsage(), 5_000);
    stopPending = true;
    const stopping = ports.tracing.stopRecording(path.toNamespacedPath(partialFile)).finally(releaseOnce);
    const returned = await deadline(stopping, 45_000); started = false; stopPending = false;
    if (path.toNamespacedPath(path.resolve(returned)) !== path.toNamespacedPath(path.resolve(partialFile))) throw new Error('native-trace-path-mismatch');
    const info = await lstat(partialFile);
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > 128 * 1024 * 1024) throw new Error('native-trace-size-invalid');
    const hash = createHash('sha256');for await(const chunk of createReadStream(partialFile))hash.update(chunk);
    await rename(partialFile, file);
    const after = ports.processes();
    const stable = before.filter(p=>p.creationTime !== null && after.some(q=>p.pid===q.pid && p.creationTime===q.creationTime));
    const virtualMemory = await ports.virtualMemory(stable).catch(()=>({status:'unavailable',reason:'virtual-query-failed'}));
    const receipt = {schema:'cindy-private-native-memory-v1',...identity,stage,status:'collected',
      mainPid:process.pid,startedAt,endedAt:new Date().toISOString(),wallMs:performance.now()-start,
      file,bytes:info.size,sha256:hash.digest('hex'),before,after,stableProcessIdentities:stable,
      bufferUsage:buffer.percentage,bufferFull:!Number.isFinite(buffer.percentage)||buffer.percentage>=0.99,
      heapProfiling:{status:heapProfiling,samplingRate:100_000,stackMode:'native',scope:'sampled native allocations since enable; instrumentation persists until owned app exit'},
      virtualMemory,
      limitations:['allocator dumps overlap; ownership edges and effective_size are authoritative within Chromium graph',
        'virtual committed classes are not RSS or independent additional allocations',
        'unsymbolicated sampled stacks need matching Electron symbols; unknown allocator ownership stays unknown',
        'trace may contain private paths and stays outside normal logs and uploads'],};
    await writeFile(path.join(folder,'receipt.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx',mode:0o600});
    return receipt;
  } finally {
    if (started && !stopPending) {
      // Always stop only our own session. A failed capture retains its partial file.
      void ports.tracing.stopRecording(path.toNamespacedPath(partialFile)).catch(()=>{}).finally(releaseOnce);
    } else if (!startPending && !stopPending) releaseOnce();
  }
}
