import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
export function processSampler() {
  const script = `
$ErrorActionPreference='Stop'
while($null -ne ($line=[Console]::ReadLine())){
  try {
    $request=$line | ConvertFrom-Json
    $ids=@($request.ids | ForEach-Object { [int]$_ })
    if($ids.Count -eq 0 -or @($ids | Where-Object { $_ -le 0 }).Count -gt 0){throw 'invalid ids'}
    $rows=@(Get-Process -Id $ids -ErrorAction SilentlyContinue | ForEach-Object {
      [pscustomobject]@{id=$_.Id;started=$_.StartTime.ToUniversalTime().Ticks.ToString();rss=$_.WorkingSet64;privateBytes=$_.PrivateMemorySize64;cpu=$_.TotalProcessorTime.TotalSeconds}
    })
    $probe=Get-Process -Id $PID
    $at=[Diagnostics.Stopwatch]::GetTimestamp()*1000.0/[Diagnostics.Stopwatch]::Frequency
    $snapshot=@{rows=$rows;probe=@{id=$probe.Id;started=$probe.StartTime.ToUniversalTime().Ticks.ToString();cpu=$probe.TotalProcessorTime.TotalSeconds;sampledAtMs=$at}}
    [Console]::WriteLine(($snapshot | ConvertTo-Json -Depth 4 -Compress))
  }catch{
    [Console]::WriteLine('{"error":"process-sample-failed"}')
  }
}`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const child = spawn(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const lines = createInterface({ input: child.stdout });
  let waiting;
  child.stderr.on('data', () => {});
  const fail = (error) => {
    waiting?.reject(error);
    waiting = null;
  };
  child.on('error', fail);
  child.on('exit', () => fail(Error('Process sampler exited')));
  child.stdin.on('error', fail);
  lines.on('line', (line) => {
    if (!waiting) return;
    const request = waiting;
    waiting = null;
    try {
      const value = JSON.parse(line.replace(/^\uFEFF/, ''));
      assert(!value.error, value.error);
      request.resolve(value);
    } catch (error) {
      request.reject(error);
    }
  });
  return {
    read(ids) {
      assert(!waiting);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting = null;
          reject(Error('Process sampler response timed out'));
        }, 10000);
        waiting = {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        };
        child.stdin.write(JSON.stringify({ ids }) + '\n', (error) => {
          if (error) fail(error);
        });
      });
    },
    async close() {
      if (!child.pid || child.exitCode !== null) {
        lines.close();
        return;
      }
      const exited = once(child, 'exit').catch(() => {});
      child.stdin.end();
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill();
      }, 2000);
      try {
        if (child.exitCode === null) await exited;
      } finally {
        clearTimeout(timer);
        lines.close();
      }
    },
  };
}
export async function sample(cdp, target, sampler) {
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
  const ids = processInfo.map((p) => p.id);
  assert(ids.every(Number.isSafeInteger));
  const before = performance.now();
  const { rows, probe } = await sampler.read(ids);
  const { metrics } = await target.send('Performance.getMetrics');
  const heap = metrics.find((m) => m.name === 'JSHeapUsedSize').value;
  const self = process.cpuUsage();
  return {
    before,
    after: performance.now(),
    atUtc: new Date().toISOString(),
    driverCpuSeconds: (self.user + self.system) / 1e6,
    heap,
    probe,
    rows: rows.map((r) => ({ ...r, role: processInfo.find((p) => p.id === r.id).type })),
  };
}
export async function resourceWindow({ page, browser, save }, action) {
  const cdp = await browser.newBrowserCDPSession(),
    target = await page.context().newCDPSession(page);
  const sampler = processSampler();
  try {
    await target.send('Performance.enable');
    const first = await sample(cdp, target, sampler);
    const receipt = await action();
    const last = await sample(cdp, target, sampler);
    save('resources-' + randomUUID(), {
      receipt,
      scope:
        'Active chat including submit preparation and observation; Chromium-owned PID roles only',
      first,
      last,
    });
    return receipt;
  } finally {
    await sampler.close();
    await target.detach();
    await cdp.detach();
  }
}
