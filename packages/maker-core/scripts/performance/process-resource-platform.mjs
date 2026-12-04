/** Anonymous process counters, never ps %cpu. Missing fields do not discard other receipts. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
const exec = promisify(execFile);
const fields = ['createdAt', 'cpuSeconds', 'workingSetBytes', 'peakWorkingSetBytes', 'privateBytes'];
const valid = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;
export const failureReason = error => ['EACCES', 'EPERM'].includes(error?.code) ? 'permission-denied'
  : ['ENOENT', 'ESRCH'].includes(error?.code) ? 'process-exited-or-unavailable'
    : error?.killed || error?.code === 'ETIMEDOUT' ? 'timeout' : 'query-failed';
function empty(pid, reason = 'unsupported-platform') {
  return { pid, receipt: reason === 'process-exited-or-unavailable' ? 'not-running' : 'unavailable',
    createdAt: null, cpuSeconds: null, workingSetBytes: null, peakWorkingSetBytes: null, privateBytes: null,
    fieldStatus: Object.fromEntries(fields.map(f => [f, { available: false, reason }])) };
}
function set(row, key, value, reason = 'invalid-counter') {
  const ok = key === 'createdAt' ? typeof value === 'string' && value.length > 0 : valid(value);
  row[key] = ok ? value : null; row.fieldStatus[key] = { available: ok, reason: ok ? null : reason };
}
function invalidate(row, reason) {
  for (const key of fields) set(row, key, null, reason);
  row.receipt = 'identity-unverified'; return row;
}
export function parseLinuxStat(text) {
  // comm may contain spaces and ')' characters. Field 3 starts after the final ') '.
  const boundary = text.lastIndexOf(') '), first = text.indexOf(' (');
  if (boundary < 0 || first < 0) throw Error('invalid-proc-stat');
  const pid = Number(text.slice(0, first)), f = text.slice(boundary + 2).trim().split(/\s+/);
  const utime = Number(f[11]), stime = Number(f[12]), start = f[19];
  if (!Number.isSafeInteger(pid) || pid <= 0 || !valid(utime) || !valid(stime) || !/^\d+$/.test(start ?? '')) throw Error('invalid-proc-stat');
  return { pid, cpuTicks: utime + stime, startTicks: start };
}
export function parseProcStatus(text) {
  const value = key => {
    const match = text.match(new RegExp('^' + key + ':\\s+(\\d+)\\s+kB$', 'm'));
    const n = match ? Number(match[1]) * 1024 : null;
    return valid(n) ? n : null;
  };
  return { workingSetBytes: value('VmRSS'), peakWorkingSetBytes: value('VmHWM') };
}
export function parsePsCpuTime(text) {
  const m = text.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const [, day, hour, minute, second] = m;
  if (Number(second) >= 60 || (hour !== undefined && Number(minute) >= 60) || (day !== undefined && Number(hour) >= 24)) return null;
  const n = Number(day ?? 0) * 86400 + Number(hour ?? 0) * 3600 + Number(minute) * 60 + Number(second);
  return valid(n) ? n : null;
}
export function parseDarwinPs(text, pid) {
  const m = text.trim().match(/^(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\S+)\s+(\d+)$/);
  if (!m || Number(m[1]) !== pid) throw Error('invalid-ps-row');
  return { createdAt: 'darwin-lstart-utc:' + m[2].replace(/\s+/g, ' '), cpuSeconds: parsePsCpuTime(m[3]), workingSetBytes: Number(m[4]) * 1024 };
}
export function parseWindowsRows(stdout, pids) {
  const decoded = JSON.parse(stdout.trim()), values = Array.isArray(decoded) ? decoded : [decoded];
  return pids.map(pid => {
    const item = values.find(v => v?.pid === pid);
    const row = empty(pid, item?.reason ?? 'process-exited-or-unavailable');
    if (!item || item.receipt !== 'sampled') return row;
    row.receipt = 'sampled';
    for (const key of fields) set(row, key, item[key], item.errors?.[key] ?? 'invalid-counter');
    if (!row.createdAt) return invalidate(row, 'identity-unverified');
    return row;
  });
}
export async function readProcessCounters(pids, options = {}) {
  const platform = options.platform ?? process.platform;
  const read = options.readFile ?? ((file) => readFile(file, 'utf8'));
  const run = options.execFile ?? ((program, args, opts) => exec(program, args, { windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024, ...opts }));
  const ids = [...new Set(pids.filter(pid => Number.isSafeInteger(pid) && pid > 0))];
  if (!ids.length) return [];
  if (platform === 'win32') {
    // Each getter has its own catch. A protected memory field must not erase CPU or another PID.
    const command = `$ErrorActionPreference='Stop'; @(${ids.join(',')} | ForEach-Object {
      $n=$_; $r=@{pid=$n;receipt='sampled';errors=@{}};
      try { $p=Get-Process -Id $n -ErrorAction Stop } catch { $r.receipt='not-running';$r.reason='process-exited-or-unavailable';$r; return }
      $getters=@{createdAt={ $p.StartTime.ToUniversalTime().ToString('o') };cpuSeconds={ $p.TotalProcessorTime.TotalSeconds };workingSetBytes={ $p.WorkingSet64 };peakWorkingSetBytes={ $p.PeakWorkingSet64 };privateBytes={ $p.PrivateMemorySize64 }};
      foreach($k in $getters.Keys){try{$r[$k]= & $getters[$k]}catch{$r[$k]=$null;$r.errors[$k]='permission-denied-or-query-failed'}}
      try { $again=Get-Process -Id $n -ErrorAction Stop; if($again.StartTime.ToUniversalTime().ToString('o') -ne $r.createdAt){$r.createdAt=$null} } catch { $r.createdAt=$null }
      [pscustomobject]$r
    }) | ConvertTo-Json -Depth 4 -Compress`;
    try { return parseWindowsRows((await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command])).stdout, ids); }
    catch (error) { return ids.map(pid => empty(pid, failureReason(error))); }
  }
  if (platform === 'linux') {
    let hz, boot;
    try { hz = Number((await run('getconf', ['CLK_TCK'])).stdout.trim()); } catch { hz = null; }
    try { boot = (await read('/proc/sys/kernel/random/boot_id')).trim(); if (!/^[a-f0-9-]{36}$/i.test(boot)) boot = null; } catch { boot = null; }
    return Promise.all(ids.map(async pid => {
      const row = empty(pid); row.fieldStatus.privateBytes.reason = 'unsupported-not-equivalent-to-windows-private-bytes';
      let first;
      try { first = parseLinuxStat(await read(`/proc/${pid}/stat`)); if (first.pid !== pid) return invalidate(row, 'identity-mismatch'); }
      catch (error) { return empty(pid, failureReason(error)); }
      row.receipt = 'sampled';
      set(row, 'createdAt', boot ? `linux:${boot}:${first.startTicks}` : null, 'boot-identity-unavailable');
      set(row, 'cpuSeconds', hz > 0 ? first.cpuTicks / hz : null, 'clock-ticks-unavailable');
      try { const status = parseProcStatus(await read(`/proc/${pid}/status`)); for (const key of ['workingSetBytes', 'peakWorkingSetBytes']) set(row, key, status[key], 'status-field-unavailable'); }
      catch (error) { for (const key of ['workingSetBytes', 'peakWorkingSetBytes']) set(row, key, null, failureReason(error)); }
      try { const last = parseLinuxStat(await read(`/proc/${pid}/stat`)); if (last.startTicks !== first.startTicks || last.pid !== pid) return invalidate(row, 'identity-changed-during-read'); }
      catch (error) { return invalidate(row, failureReason(error)); }
      // Without an incarnation identity CPU cannot safely participate in any subsequent difference.
      return row.createdAt ? row : invalidate(row, 'identity-unverified');
    }));
  }
  if (platform === 'darwin') return Promise.all(ids.map(async pid => {
    const row = empty(pid); row.fieldStatus.privateBytes.reason = 'unsupported'; row.fieldStatus.peakWorkingSetBytes.reason = 'unsupported';
    try {
      const env = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };
      const first = parseDarwinPs((await run('ps', ['-p', String(pid), '-o', 'pid=,lstart=,time=,rss='], { env })).stdout, pid);
      const identity = (await run('ps', ['-p', String(pid), '-o', 'lstart='], { env })).stdout.trim().replace(/\s+/g, ' ');
      if (first.createdAt !== 'darwin-lstart-utc:' + identity) return invalidate(row, 'identity-changed-during-read');
      row.receipt = 'sampled'; for (const key of ['createdAt', 'cpuSeconds', 'workingSetBytes']) set(row, key, first[key]);
      row.identityResolution = 'seconds';
      row.fieldStatus.createdAt.reason = 'second-resolution-pid-reuse-not-excluded';
      return row;
    } catch (error) { return empty(pid, failureReason(error)); }
  }));
  return ids.map(pid => empty(pid));
}
export function cpuInterval(current, previous, atMs, previousAtMs) {
  if (!previous) return { cpuPercentOneCore: null, cpuIntervalSeconds: null, reason: 'no-baseline' };
  if (current.identityResolution === 'seconds' || previous.identityResolution === 'seconds')
    return { cpuPercentOneCore: null, cpuIntervalSeconds: null, reason: 'identity-resolution-insufficient' };
  if (!current.createdAt || current.pid !== previous.pid || current.createdAt !== previous.createdAt)
    return { cpuPercentOneCore: null, cpuIntervalSeconds: null, reason: 'identity-changed-or-unavailable' };
  if (!valid(current.cpuSeconds) || !valid(previous.cpuSeconds)) return { cpuPercentOneCore: null, cpuIntervalSeconds: null, reason: 'cpu-unavailable' };
  const elapsed = (atMs - previousAtMs) / 1000, delta = current.cpuSeconds - previous.cpuSeconds;
  if (!(elapsed > 0) || !Number.isFinite(elapsed) || delta < 0) return { cpuPercentOneCore: null, cpuIntervalSeconds: null, reason: 'interval-or-counter-invalid' };
  return { cpuPercentOneCore: delta / elapsed * 100, cpuIntervalSeconds: elapsed, reason: null };
}
