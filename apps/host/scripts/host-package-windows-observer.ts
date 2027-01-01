import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { ProcessBirth, SealedTrace } from './host-package-process-tree.ts';

const run = promisify(execFile);
const powershell = 'powershell.exe';
const args = (body: string) => ['-NoProfile', '-NonInteractive', '-EncodedCommand',
  Buffer.from("$ErrorActionPreference='Stop';\n" + body, 'utf16le').toString('base64')];

export async function holdOriginal(pid: number, env: NodeJS.ProcessEnv, cleanable = false) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const child = spawn(powershell, args(`
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class OriginalProcess {
  [DllImport("kernel32.dll",SetLastError=true)]
  static extern SafeProcessHandle OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll",SetLastError=true)]
  static extern bool GetProcessTimes(SafeProcessHandle h,out long birth,out long end,out long kernel,out long user);
  [DllImport("kernel32.dll",SetLastError=true)]
  static extern bool GetExitCodeProcess(SafeProcessHandle h,out uint code);
  [DllImport("kernel32.dll",SetLastError=true)]
  static extern bool TerminateProcess(SafeProcessHandle h,uint code);
  public static void Observe(int pid, bool owned) {
    using(var h=OpenProcess(0x00101000u | (owned ? 1u : 0u),false,pid)) {
      if(h.IsInvalid) throw new Win32Exception();
      long birth,end,kernel,user;
      if(!GetProcessTimes(h,out birth,out end,out kernel,out user)) throw new Win32Exception();
      Console.WriteLine(birth);
      var stop=new System.Threading.ManualResetEvent(false);
      bool terminate=false;
      if(owned) System.Threading.ThreadPool.QueueUserWorkItem(_ => { terminate=Console.ReadLine()=="cleanup"; stop.Set(); });
      using(var done=new System.Threading.ManualResetEvent(false)) {
        done.SafeWaitHandle=new SafeWaitHandle(h.DangerousGetHandle(),false);
        int i=System.Threading.WaitHandle.WaitAny(new System.Threading.WaitHandle[]{done,stop},owned ? 1500000 : 180000);
        if(i==1 && !terminate) return;
        if(i==1 && !done.WaitOne(0) && !TerminateProcess(h,1) && !done.WaitOne(0)) throw new Win32Exception();
        if(i==258 || !done.WaitOne(5000)) throw new Exception("Original handle did not signal");
      }
      uint code;
      if(!GetExitCodeProcess(h,out code)) throw new Win32Exception();
      Console.WriteLine(code);
    }
  }
}
'@
    [OriginalProcess]::Observe(${pid},$${cleanable})
  `), { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stderr.resume();
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`Handle observer exited ${code}`)));
  });
  void done.catch(() => {});
  const first = await lines.next();
  assert.ok(!first.done, 'Could not open original process');
  assert.match(first.value, /^\d+$/);
  const identity: ProcessBirth = { pid, birth: first.value };
  const exited = (async () => {
    const last = await lines.next();
    assert.ok(!last.done && /^-?\d+$/.test(last.value), 'Missing original handle exit code');
    await done;
    return Number(last.value);
  })();
  void exited.catch(() => {});
  const deadline = (ms: number) => new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Handle deadline')), ms).unref());
  child.stdin.on('error', () => {});
  return { identity, detach: () => child.stdin.end(), get exited() { return Promise.race([exited, deadline(180_000)]); }, cleanup: async () => {
    assert.ok(cleanable); child.stdin.end('cleanup\n');
    await Promise.race([exited, deadline(7000)]);
  } };
}
type Owned = { cleanup(): Promise<unknown> };
export async function cleanupFailedRun(error: unknown, owned: Owned[], save: (results?: string[]) => Promise<void>): Promise<never> {
  try { await save(); } catch (e) { console.error('Saving failed lifecycle receipt', e); }
  const results = await Promise.allSettled(owned.map(p => p.cleanup()));
  try { await save(results.map(r => r.status)); } catch (e) { console.error('Saving cleanup results', e); }
  throw error;
}

const sealScript = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TraceStop {
  [StructLayout(LayoutKind.Sequential)]
  struct Props {
    public uint size, provider; public ulong historical, timestamp; public Guid guid; public uint clock, flags;
    public uint bufferKB, minimum, maximum, maxFile, mode, flush, enableFlags, age;
    public uint buffers, free, eventsLost, written, logLost, realtimeLost;
    public IntPtr loggerThread; public uint fileOffset, nameOffset;
  }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, EntryPoint="ControlTraceW")]
  static extern uint ControlTrace(ulong handle, string name, IntPtr properties, uint control);
  public static uint[] Seal(string name) {
    int n=Marshal.SizeOf(typeof(Props));
    var p=new Props { size=(uint)(n+8192), nameOffset=(uint)n, fileOffset=(uint)(n+4096) };
    var mem=Marshal.AllocHGlobal((int)p.size);
    try {
      Marshal.Copy(new byte[p.size],0,mem,(int)p.size);
      Marshal.StructureToPtr(p,mem,false);
      uint err=ControlTrace(0,name,mem,1);
      if(err!=0) throw new System.ComponentModel.Win32Exception((int)err);
      p=(Props)Marshal.PtrToStructure(mem,typeof(Props));
      return new uint[] {p.eventsLost,p.logLost,p.realtimeLost};
    } finally { Marshal.FreeHGlobal(mem); }
  }
}
'@
$lost=[TraceStop]::Seal($env:CINDY_TRACE_NAME)
$records=@(Get-WinEvent -Path $env:CINDY_TRACE_FILE -Oldest | ForEach-Object {
  if ($_.ProviderName -eq 'Microsoft-Windows-Kernel-Process' -and $_.Id -in 1,2) {
    $id=$_.Id
    $data=@{}
    ([xml]$_.ToXml()).Event.EventData.Data | ForEach-Object { $data[$_.Name]=$_.InnerText }
    $r=@{pid=[int]$data.ProcessID;birth=[string]([Xml.XmlConvert]::ToDateTimeOffset($data.CreateTime).UtcDateTime.ToFileTimeUtc())}
    if ($id -eq 1) { $r.parent=[int]$data.ParentProcessID }
    else { $r.exit=[string]([Xml.XmlConvert]::ToDateTimeOffset($data.ExitTime).UtcDateTime.ToFileTimeUtc()) }
    $r
  }
})
$ids=@{}
$ids[[int]$env:CINDY_OUTSIDE_PID]=$true
$records | ForEach-Object { $ids[$_.pid]=$true }
$live=@(Get-Process | Where-Object { $ids.ContainsKey($_.Id) } | ForEach-Object {
  $proc=$_
  try {
    $born=$proc.StartTime
    if ($null -eq $born) { throw 'Cannot verify creation time' }
    @{pid=$_.Id;birth=[string]$born.ToUniversalTime().ToFileTimeUtc()}
  } catch { if (Get-Process -Id $proc.Id -ErrorAction SilentlyContinue) { @{pid=$proc.Id;birth='unknown'} } }
})
@{lost=$lost;records=$records;live=$live;eof=$true} | ConvertTo-Json -Depth 5 -Compress
`;

export async function startProcessTrace(dir: string, env: NodeJS.ProcessEnv) {
  const name = 'CindyLifecycle-' + randomUUID();
  const etl = path.join(dir, name + '.etl');
  await run('logman.exe', ['start', name, '-ets', '-p', 'Microsoft-Windows-Kernel-Process', '0x10', '5', '-o', etl],
    { env, timeout: 15_000, windowsHide: true });
  let sealed = false;
  return {
    async seal(outsidePid: number): Promise<SealedTrace> {
      const { stdout } = await run(powershell, args(sealScript), {
        env: { ...env, CINDY_TRACE_NAME: name, CINDY_OUTSIDE_PID: String(outsidePid), CINDY_TRACE_FILE: etl }, timeout: 60_000, windowsHide: true, maxBuffer: 32 << 20,
      });
      sealed = true;
      return JSON.parse(stdout);
    },
    async close() {
      if (!sealed) await run('logman.exe', ['stop', name, '-ets'], { env, timeout: 15_000, windowsHide: true }).catch(() => {});
    },
  };
}
