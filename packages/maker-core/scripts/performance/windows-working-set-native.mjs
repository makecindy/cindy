// Research-only helper source. Loaded once in an isolated PowerShell process;
// no production wiring, package installation, timer-resolution or privilege changes.
export const nativeSource = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
public static class CindyWsProbe {
  [StructLayout(LayoutKind.Sequential)] struct MemoryCounters {
    public uint cb, pageFaults;
    public UIntPtr peakWorkingSet, workingSet, peakPaged, paged, peakNonPaged, nonPaged, pagefile, peakPagefile, privateUsage;
  }
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint GetProcessId(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr handle, out long birth, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool K32GetProcessMemoryInfo(IntPtr handle, ref MemoryCounters counters, uint size);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
  [DllImport("kernel32.dll")] static extern void GetSystemTimePreciseAsFileTime(out long value);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateWaitableTimerEx(IntPtr attributes, string name, uint flags, uint access);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetWaitableTimer(IntPtr timer, ref long dueTime, int period, IntPtr callback, IntPtr arg, bool resume);
  public class Row {
    public int pid, slot, errorCode;
    public string status, reason, createdAt, birthFileTime100ns, startedFileTime100ns, endedFileTime100ns, memoryReason;
    public double startedMs, endedMs, nativeReadWallMs, schedulingLatenessMs;
    public double? cpuSeconds;
    public ulong? workingSetBytes, peakWorkingSetBytes, privateBytes;
  }
  public class Result {
    public int pid, requestedSlots, attemptedSlots, skippedSlots, sampled, failed;
    public double periodMs, wallMs, helperCpuSeconds;
    public string mode, availabilityReason;
    public Row[] rows;
  }
  static double Ms(long ticks) { return 1000.0 * ticks / Stopwatch.Frequency; }
  static Row Read(IntPtr handle, int pid, string expected) {
    var r = new Row(); r.pid=pid; r.status="unavailable";
    long start=Stopwatch.GetTimestamp(), utc, birth, exit, kernel, user;
    GetSystemTimePreciseAsFileTime(out utc); r.startedFileTime100ns=utc.ToString();
    if (handle==IntPtr.Zero) { r.errorCode=Marshal.GetLastWin32Error(); r.reason=r.errorCode==5?"permission-denied":"open-process-failed-or-exited"; }
    else if (WaitForSingleObject(handle,0)!=258) { r.status="not-running"; r.reason="process-exited-or-wait-failed"; }
    else if (GetProcessId(handle)!=(uint)pid || !GetProcessTimes(handle,out birth,out exit,out kernel,out user)) {
      r.errorCode=Marshal.GetLastWin32Error(); r.reason="pid-or-birth-query-failed";
    } else {
      r.createdAt=DateTime.FromFileTimeUtc(birth).ToString("o"); r.birthFileTime100ns=birth.ToString();
      if (!String.IsNullOrEmpty(expected) && expected!=r.createdAt) { r.status="identity-mismatch"; r.reason="expected-birth-mismatch"; }
      else {
        r.status="sampled"; r.cpuSeconds=(kernel+user)/10000000.0;
        var m=new MemoryCounters(); m.cb=(uint)Marshal.SizeOf(typeof(MemoryCounters));
        if (K32GetProcessMemoryInfo(handle,ref m,m.cb)) { r.workingSetBytes=m.workingSet.ToUInt64(); r.peakWorkingSetBytes=m.peakWorkingSet.ToUInt64(); r.privateBytes=m.privateUsage.ToUInt64(); }
        else { r.errorCode=Marshal.GetLastWin32Error(); r.memoryReason=r.errorCode==5?"permission-denied":"memory-query-failed"; }
        long afterBirth, afterExit, afterKernel, afterUser;
        if (!GetProcessTimes(handle,out afterBirth,out afterExit,out afterKernel,out afterUser) || afterBirth!=birth || WaitForSingleObject(handle,0)!=258) {
          r.status="identity-unverified-or-exited"; r.reason="birth-or-liveness-changed-during-read";
          r.cpuSeconds=null; r.workingSetBytes=null; r.peakWorkingSetBytes=null; r.privateBytes=null;
        }
      }
    }
    GetSystemTimePreciseAsFileTime(out utc); r.endedFileTime100ns=utc.ToString();
    r.startedMs=Ms(start); r.endedMs=Ms(Stopwatch.GetTimestamp()); r.nativeReadWallMs=r.endedMs-r.startedMs;
    return r;
  }
  public static Result Run(int pid, string mode, int slots, double periodMs, string expected) {
    if (pid<=0 || slots<1 || slots>1000 || (mode!="burst" && mode!="paced" && mode!="paced-highres") || (mode!="burst" && (periodMs<1 || periodMs>20))) throw new ArgumentException("invalid-probe-bounds");
    long start=Stopwatch.GetTimestamp();
    long cb, ce, ck, cu; GetProcessTimes(new IntPtr(-1),out cb,out ce,out ck,out cu); long cpuStart=ck+cu;
    IntPtr handle=OpenProcess(0x00100000|0x0400|0x0010,false,pid);
    IntPtr timer=mode=="paced-highres"?CreateWaitableTimerEx(IntPtr.Zero,null,2,0x001F0003):IntPtr.Zero;
    string availabilityReason=null;
    var rows=new List<Row>(); int skipped=0, next=0;
    try {
      if(mode=="paced-highres" && timer==IntPtr.Zero) { skipped=slots; next=slots; availabilityReason="high-resolution-waitable-timer-unavailable"; }
      while (next<slots) {
        int slot=next;
        if (mode!="burst") {
          double elapsed=Ms(Stopwatch.GetTimestamp()-start), deadline=next*periodMs;
          if (elapsed<deadline) {
            if(mode=="paced-highres") {
              long due=-Math.Max(1,(long)Math.Ceiling((deadline-elapsed)*10000));
              if(!SetWaitableTimer(timer,ref due,0,IntPtr.Zero,IntPtr.Zero,false) || WaitForSingleObject(timer,0xFFFFFFFF)!=0) {
                availabilityReason="high-resolution-wait-failed"; skipped+=slots-next; break;
              }
            } else Thread.Sleep(Math.Max(1,(int)Math.Floor(deadline-elapsed)));
            continue;
          }
          slot=(int)Math.Floor(elapsed/periodMs);
          if (slot>=slots) { skipped+=slots-next; break; }
          skipped+=slot-next;
        }
        var row=Read(handle,pid,expected); row.slot=slot;
        row.schedulingLatenessMs=mode!="burst"?Math.Max(0,row.startedMs-Ms(start)-slot*periodMs):0;
        rows.Add(row); next=slot+1;
      }
    } finally { if(handle!=IntPtr.Zero) CloseHandle(handle); if(timer!=IntPtr.Zero) CloseHandle(timer); }
    var result=new Result(); result.pid=pid; result.mode=mode; result.requestedSlots=slots; result.periodMs=periodMs;
    result.attemptedSlots=rows.Count; result.skippedSlots=skipped; result.rows=rows.ToArray(); result.wallMs=Ms(Stopwatch.GetTimestamp()-start);
    GetProcessTimes(new IntPtr(-1),out cb,out ce,out ck,out cu); result.helperCpuSeconds=(ck+cu-cpuStart)/10000000.0;
    result.availabilityReason=availabilityReason;
    foreach(var row in rows) { if(row.status=="sampled") result.sampled++; else result.failed++; }
    return result;
  }
}
`;

export function helperScript() {
  return `$ErrorActionPreference='Stop'
$compile=[Diagnostics.Stopwatch]::StartNew()
Add-Type -TypeDefinition @'
${nativeSource}
'@
[Console]::WriteLine((@{type='ready';compileWallMs=$compile.Elapsed.TotalMilliseconds;pid=$PID}|ConvertTo-Json -Compress))
while($null -ne ($line=[Console]::ReadLine())) {
  $request=$line|ConvertFrom-Json
  if($request.op -eq 'stop'){break}
  $result=[CindyWsProbe]::Run([int]$request.pid,[string]$request.mode,[int]$request.slots,[double]$request.periodMs,[string]$request.expectedBirth)
  [Console]::WriteLine(($result|ConvertTo-Json -Depth 8 -Compress))
}
`;
}

export function summarizeProbe(result) {
  const rows = result.rows ?? [];
  const finite = values => values.filter(Number.isFinite).sort((a, b) => a - b);
  const stats = values => { const sorted = finite(values); return { count: sorted.length,
    min: sorted[0] ?? null, p50: sorted[Math.floor(sorted.length * 0.5)] ?? null,
    p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? null, max: sorted.at(-1) ?? null }; };
  const intervals = rows.slice(1).map((r, i) => r.startedMs - rows[i].startedMs);
  const issues = [];
  if (result.requestedSlots !== rows.length + result.skippedSlots || result.attemptedSlots !== rows.length ||
      result.sampled + result.failed !== rows.length || new Set(rows.map(r => r.slot)).size !== rows.length ||
      !Number.isInteger(result.skippedSlots) || result.skippedSlots < 0 ||
      rows.some((r, i) => !Number.isInteger(r.slot) || r.slot < 0 || r.slot >= result.requestedSlots ||
        (i > 0 && r.slot <= rows[i - 1].slot))) issues.push('slot-denominator-mismatch');
  if (rows.some(r => !Number.isFinite(r.startedMs) || !Number.isFinite(r.endedMs) || r.endedMs < r.startedMs ||
      !Number.isFinite(r.nativeReadWallMs) || r.nativeReadWallMs < 0) || intervals.some(n => n < 0)) issues.push('read-bounds-invalid');
  const births = [...new Set(rows.filter(r => r.status === 'sampled').map(r => r.createdAt))];
  if (births.some(b => !b) || births.length > 1) issues.push('birth-continuity-invalid');
  if (rows.some(r => r.status === 'sampled' && !Number.isFinite(r.workingSetBytes))) issues.push('working-set-field-unavailable');
  return { issues, requestedSlots: result.requestedSlots, attemptedSlots: rows.length, skippedSlots: result.skippedSlots,
    failed: result.failed, birthIdentities: births, nativeReadWallMs: stats(rows.map(r => r.nativeReadWallMs)),
    actualStartIntervalMs: stats(intervals), schedulingLatenessMs: stats(rows.map(r => r.schedulingLatenessMs)),
    intervalsOver5ms: intervals.filter(n => n > 5).length, intervalsOver20ms: intervals.filter(n => n > 20).length,
    rawRowsRetained: rows.length, nativeHeap: null };
}
