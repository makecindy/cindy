/** Runs only the fixed synthetic SQLite workload; stdout contains numeric process counters. */
import console from 'node:console';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { parseStorageWriteOptions, runStorageWrite } from './storage-write.ts';

/** Win32_Process counts logical process transfers, including non-disk IO. */
function windowsLogicalIo() {
  if (process.platform !== 'win32') return null;
  const command = `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${process.pid}" -ErrorAction Stop; if($null -eq $p){exit 2}; [Console]::Out.WriteLine(([pscustomobject]@{read=$p.ReadTransferCount;write=$p.WriteTransferCount}|ConvertTo-Json -Compress))`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 1024,
  });
  if (result.status !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout);
    return Number.isSafeInteger(parsed.read) && parsed.read >= 0
      && Number.isSafeInteger(parsed.write) && parsed.write >= 0 ? parsed : null;
  } catch { return null; }
}

try {
  const options = parseStorageWriteOptions(process.argv.slice(2));
  const before = process.resourceUsage();
  const windowsBefore = windowsLogicalIo();
  await runStorageWrite(options);
  const after = process.resourceUsage();
  const windowsAfter = windowsLogicalIo();
  const logicalBytes = windowsBefore && windowsAfter
    && windowsAfter.read >= windowsBefore.read && windowsAfter.write >= windowsBefore.write
    ? { readTransferBytes: windowsAfter.read - windowsBefore.read,
        writeTransferBytes: windowsAfter.write - windowsBefore.write }
    : null;
  console.log(
    JSON.stringify({
      status: 'passed',
      fsReadOps: Math.max(0, after.fsRead - before.fsRead),
      fsWriteOps: Math.max(0, after.fsWrite - before.fsWrite),
      windowsLogicalBytes: logicalBytes,
    }),
  );
} catch {
  console.error('STORAGE_DISK_IO_CHILD=failed');
  process.exitCode = 1;
}
