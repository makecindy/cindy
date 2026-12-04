import { nativeSource } from './windows-working-set-native.mjs';

// Same read-only APIs as the source probe, now on one bounded background thread.
const extension = String.raw`
  public class ClockStamp { public double qpcMs; public long frequency; public bool highResolution; }
  public static ClockStamp Clock() { return new ClockStamp { qpcMs=Ms(Stopwatch.GetTimestamp()), frequency=Stopwatch.Frequency, highResolution=Stopwatch.IsHighResolution }; }
  public class BufferReceipt {
    public int pid, capacity, attempted, retained, overflowDropped, skippedSlots, logicalSlots, failed;
    public double periodMs, armedMs, stopRequestedMs, stoppedMs;
    public string createdAt, reason;
    public bool armed, stopCompleted;
    public Row[] rows;
  }
  class Buffered {
    public readonly BufferReceipt Receipt=new BufferReceipt();
    readonly List<Row> rows=new List<Row>(); readonly object sync=new object();
    readonly ManualResetEvent ready=new ManualResetEvent(false);
    readonly IntPtr processHandle, timer;
    readonly Thread thread; readonly int maxDurationMs;
    volatile bool stopping; long started, stopRequested; int next;
    public Buffered(int pid,string birth,double periodMs,int capacity,int durationMs) {
      Receipt.pid=pid; Receipt.createdAt=birth; Receipt.periodMs=periodMs; Receipt.capacity=capacity;
      maxDurationMs=durationMs;
      processHandle=OpenProcess(0x00100000|0x0400|0x0010,false,pid);
      timer=CreateWaitableTimerEx(IntPtr.Zero,null,2,0x001F0003);
      thread=new Thread(new ThreadStart(Loop)); thread.IsBackground=true; thread.Start();
    }
    void Loop() {
      started=Stopwatch.GetTimestamp(); Receipt.armedMs=Ms(started);
      try {
        if(processHandle==IntPtr.Zero || timer==IntPtr.Zero) { Receipt.reason="process-or-highres-timer-unavailable"; return; }
        while(!stopping) {
          double elapsed=Ms(Stopwatch.GetTimestamp()-started);
          if(elapsed>=maxDurationMs) { Receipt.reason="automatic-duration-limit"; break; }
          double deadline=next*Receipt.periodMs;
          if(elapsed<deadline) {
            long due=-Math.Max(1,(long)Math.Ceiling((deadline-elapsed)*10000));
            if(!SetWaitableTimer(timer,ref due,0,IntPtr.Zero,IntPtr.Zero,false) || WaitForSingleObject(timer,0xFFFFFFFF)!=0) { Receipt.reason="wait-failed"; break; }
            continue;
          }
          int slot=(int)Math.Floor(elapsed/Receipt.periodMs);
          Receipt.skippedSlots+=slot-next;
          var row=Read(processHandle,Receipt.pid,Receipt.createdAt); row.slot=slot;
          row.schedulingLatenessMs=Math.Max(0,row.startedMs-Ms(started)-slot*Receipt.periodMs);
          lock(sync) { Receipt.attempted++; if(row.status!="sampled") Receipt.failed++;
            if(rows.Count<Receipt.capacity) rows.Add(row); else Receipt.overflowDropped++; }
          next=slot+1;
          if(!Receipt.armed) { Receipt.armed=row.status=="sampled"; ready.Set(); }
          if(row.status!="sampled") { Receipt.reason="target-identity-or-liveness-failed"; break; }
        }
      } finally {
        if(processHandle!=IntPtr.Zero) CloseHandle(processHandle);
        if(timer!=IntPtr.Zero) CloseHandle(timer);
        if(stopRequested==0) stopRequested=Stopwatch.GetTimestamp();
        Receipt.stopRequestedMs=Ms(stopRequested); Receipt.stoppedMs=Ms(Stopwatch.GetTimestamp());
        int dueSlots=(int)Math.Floor(Ms(stopRequested-started)/Receipt.periodMs)+1;
        Receipt.skippedSlots+=Math.Max(0,dueSlots-next);
        Receipt.logicalSlots=Receipt.attempted+Receipt.skippedSlots;
        Receipt.reason=Receipt.reason??"requested-stop"; Receipt.stopCompleted=true; ready.Set();
      }
    }
    public BufferReceipt Armed() {
      if(!ready.WaitOne(2000)) Receipt.reason="arm-timeout";
      return Snapshot();
    }
    BufferReceipt Snapshot() {
      lock(sync) {
        return new BufferReceipt { pid=Receipt.pid,createdAt=Receipt.createdAt,capacity=Receipt.capacity,periodMs=Receipt.periodMs,
          armedMs=Receipt.armedMs,armed=Receipt.armed,attempted=Receipt.attempted,retained=rows.Count,
          overflowDropped=Receipt.overflowDropped,skippedSlots=Receipt.skippedSlots,logicalSlots=Receipt.logicalSlots,
          failed=Receipt.failed,stopRequestedMs=Receipt.stopRequestedMs,stoppedMs=Receipt.stoppedMs,
          stopCompleted=Receipt.stopCompleted,reason=Receipt.reason,rows=rows.ToArray() };
      }
    }
    public BufferReceipt Stop() {
      if(stopRequested==0) stopRequested=Stopwatch.GetTimestamp(); stopping=true;
      if(!thread.Join(3000)) { Receipt.reason="stop-timeout"; Receipt.stopCompleted=false; }
      return Snapshot();
    }
  }
  static Buffered buffer;
  public static BufferReceipt Begin(int pid,string birth,double periodMs,int capacity,int durationMs) {
    if(buffer!=null) throw new InvalidOperationException("already-active");
    if(pid<=0 || String.IsNullOrEmpty(birth) || periodMs<1 || periodMs>20 || capacity<1 || capacity>8192 || durationMs<100 || durationMs>30000) throw new ArgumentException("invalid-buffer-bounds");
    buffer=new Buffered(pid,birth,periodMs,capacity,durationMs); return buffer.Armed();
  }
  public static BufferReceipt End() { if(buffer==null) throw new InvalidOperationException("not-active"); var result=buffer.Stop(); buffer=null; return result; }
`;

export function bufferedHelperScript() {
  const source = nativeSource.slice(0, nativeSource.lastIndexOf('}')) + extension + '\n}';
  return `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
${source}
'@
[Console]::WriteLine((@{type='ready';pid=$PID}|ConvertTo-Json -Compress))
while($null -ne ($line=[Console]::ReadLine())) {
  $r=$line|ConvertFrom-Json
  if($r.op -eq 'shutdown'){break}
  switch($r.op) {
    'ping' {$value=[CindyWsProbe]::Clock()}
    'read' {$value=[CindyWsProbe]::Run([int]$r.pid,'burst',1,0,[string]$r.expectedBirth)}
    'warm' {$value=[CindyWsProbe]::Run($PID,'burst',100,0,'')}
    'begin' {$value=[CindyWsProbe]::Begin([int]$r.pid,[string]$r.expectedBirth,[double]$r.periodMs,[int]$r.capacity,[int]$r.durationMs)}
    'end' {$value=[CindyWsProbe]::End()}
    default {throw 'invalid-op'}
  }
  [Console]::WriteLine(($value|ConvertTo-Json -Depth 8 -Compress))
}
`;
}

export function clockEnvelope(brackets) {
  if (!brackets.length || brackets.some(b => !Number.isFinite(b.beforeMs) || !Number.isFinite(b.afterMs) ||
    !Number.isFinite(b.qpcMs) || b.afterMs < b.beforeMs)) return { valid: false, reason: 'calibration-missing-or-invalid' };
  const lowerMs = Math.max(...brackets.map(b => b.beforeMs - b.qpcMs));
  const upperMs = Math.min(...brackets.map(b => b.afterMs - b.qpcMs));
  return { valid: lowerMs <= upperMs, lowerMs, upperMs, uncertaintyMs: upperMs - lowerMs,
    reason: lowerMs <= upperMs ? null : 'clock-offset-brackets-disjoint',
    assumption: 'fixed-affine-millisecond-offset: Windows Node/libuv monotonic and .NET Stopwatch use system QPC' };
}

export function bufferCoverage(receipt) {
  const issues = [];
  if (!receipt?.armed) issues.push('buffer-not-armed');
  if (!receipt?.stopCompleted || receipt.reason !== 'requested-stop') issues.push('stop-receipt-incomplete');
  if (!Array.isArray(receipt?.rows) || receipt.retained !== receipt.rows.length ||
      receipt.attempted !== receipt.retained + receipt.overflowDropped ||
      receipt.logicalSlots !== receipt.attempted + receipt.skippedSlots) issues.push('buffer-denominator-mismatch');
  if (['retained', 'attempted', 'overflowDropped', 'skippedSlots', 'logicalSlots', 'failed'].some(key =>
    !Number.isInteger(receipt?.[key]) || receipt[key] < 0) ||
      receipt?.rows?.some((r, i) => !Number.isInteger(r.slot) || r.slot < 0 || r.slot >= receipt.logicalSlots ||
        (i > 0 && r.slot <= receipt.rows[i - 1].slot))) issues.push('buffer-slot-invalid');
  if (receipt?.overflowDropped > 0) issues.push('buffer-overflow');
  if (receipt?.skippedSlots > 0) issues.push('skipped-deadline');
  if (receipt?.failed > 0) issues.push('resource-read-failed');
  if (receipt?.rows?.some(r => r.endedMs > receipt.stopRequestedMs)) issues.push('in-flight-at-stop');
  if (receipt?.rows?.some(r => r.pid !== receipt.pid || r.createdAt !== receipt.createdAt ||
    r.status !== 'sampled' || !Number.isFinite(r.startedMs) || !Number.isFinite(r.endedMs) || r.endedMs < r.startedMs))
    issues.push('buffer-row-identity-or-time-invalid');
  if (!Number.isFinite(receipt?.armedMs) || !Number.isFinite(receipt?.stopRequestedMs) ||
      !Number.isFinite(receipt?.stoppedMs) || receipt.armedMs > receipt.stopRequestedMs || receipt.stoppedMs < receipt.stopRequestedMs)
    issues.push('buffer-lifecycle-time-invalid');
  return { status: issues.length ? 'partial' : 'complete', issues, retained: receipt?.retained ?? 0,
    attempted: receipt?.attempted ?? 0, skipped: receipt?.skippedSlots ?? 0, overflow: receipt?.overflowDropped ?? 0 };
}
