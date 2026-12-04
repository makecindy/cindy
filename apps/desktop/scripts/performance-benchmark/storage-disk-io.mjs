/** Offline H6 probe: isolated SQLite/WAL writes with optional local Windows ETW. */
import { randomBytes, createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import console from 'node:console';
import path from 'node:path';
import process from 'node:process';
import { setTimeout, clearTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '../../../..');
const storageWriteChild = path.join(scriptDir, 'storage-disk-io-child.mjs');
const WPR_PROFILES = ['DiskIO.Light', 'FileIO.Light', 'CPU.Light'];
const probeSources = ['storage-disk-io.mjs', 'storage-disk-io-child.mjs', 'storage-write.ts'];

async function probeSourceSha256() {
  const hash = createHash('sha256');
  for (const name of probeSources) {
    hash.update(name).update('\0').update(await readFile(path.join(scriptDir, name)));
  }
  return hash.digest('hex');
}

export function parseStorageDiskIoOptions(args) {
  const raw = new Map();
  for (let i = 0; i < args.length; i += 2) {
    if (
      !['--entries', '--body-bytes', '--runs', '--out', '--wpr'].includes(args[i]) ||
      !args[i + 1] ||
      args[i + 1].startsWith('--') ||
      raw.has(args[i])
    ) {
      throw new Error('Invalid H6 options');
    }
    raw.set(args[i], args[i + 1]);
  }
  const number = (key, min, max) => {
    const value = Number(raw.get(key));
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${key}`);
    return value;
  };
  if (!raw.get('--out') || raw.size < 4 || raw.size > 5) throw new Error('Missing H6 options');
  const wpr = raw.get('--wpr') ?? 'auto';
  if (!['auto', 'off', 'require'].includes(wpr)) throw new Error('Invalid --wpr');
  return {
    entries: number('--entries', 20, 5000),
    bodyBytes: number('--body-bytes', 64, 4096),
    runs: number('--runs', 1, 20),
    out: path.resolve(raw.get('--out')),
    wpr,
  };
}

function runCommand(file, args, { timeoutMs, cwd = repoRoot } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout = (stdout + chunk.toString()).slice(0, 4096);
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(0, 4096);
    }); // Never echo paths or user data from tools.
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, pid: child.pid ?? null });
    });
  });
}

async function sha256(file) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

export async function runStorageDiskIo(options) {
  await mkdir(options.out); // Exclusive; never overwrite an earlier trace.
  const sourceBefore = await probeSourceSha256();
  const instance = `CindyH6${randomBytes(6).toString('hex')}`;
  const etl = path.join(options.out, 'system-disk-file-cpu.etl');
  let wpr = options.wpr === 'off' ? 'disabled' : 'unavailable';
  let started = false;
  let attemptedStart = false;
  let etlBytes = null;
  let etlSha256 = null;
  let child;
  try {
    if (options.wpr !== 'off' && process.platform === 'win32') {
      const status = await runCommand('wpr.exe', ['-status'], { timeoutMs: 10_000 }).catch(
        () => null,
      );
      if (status?.code === 0 && /WPR is not recording/i.test(status.stdout)) {
        attemptedStart = true;
        const begin = await runCommand(
          'wpr.exe',
          [
            '-start',
            WPR_PROFILES[0],
            '-start',
            WPR_PROFILES[1],
            '-start',
            WPR_PROFILES[2],
            '-instancename',
            instance,
          ],
          { timeoutMs: 20_000 },
        ).catch(() => null);
        if (begin?.code === 0 && !begin.timedOut) {
          started = true;
          wpr = 'recording';
        } else
          wpr = /0xc5585011/i.test(`${begin?.stdout ?? ''}\n${begin?.stderr ?? ''}`)
            ? 'policy_denied'
            : 'start_failed';
      } else wpr = status?.code === 0 ? 'busy_or_unknown' : 'status_unavailable';
    } else if (options.wpr !== 'off') wpr = 'unsupported_platform';
    if (options.wpr === 'require' && !started) throw new Error('WPR capture unavailable');

    const workloadStartedAt = Date.now();
    child = await runCommand(
      process.execPath,
      [
        '--import',
        'tsx',
        storageWriteChild,
        '--entries',
        String(options.entries),
        '--body-bytes',
        String(options.bodyBytes),
        '--runs',
        String(options.runs),
        '--out',
        path.join(options.out, 'sqlite'),
      ],
      { timeoutMs: 180_000 },
    );
    const workloadEndedAt = Date.now();
    const sourceAfter = await probeSourceSha256();
    if (child.code !== 0 || child.timedOut) throw new Error('Isolated SQLite workload failed');
    let processIo;
    try {
      processIo = JSON.parse(child.stdout);
    } catch {
      throw new Error('Isolated SQLite counter report missing');
    }
    if (
      processIo.status !== 'passed' ||
      !['fsReadOps', 'fsWriteOps'].every(
        (key) => Number.isSafeInteger(processIo[key]) && processIo[key] >= 0,
      ) ||
      (processIo.windowsLogicalBytes !== null && (
        !Number.isSafeInteger(processIo.windowsLogicalBytes?.readTransferBytes)
        || processIo.windowsLogicalBytes.readTransferBytes < 0
        || !Number.isSafeInteger(processIo.windowsLogicalBytes?.writeTransferBytes)
        || processIo.windowsLogicalBytes.writeTransferBytes < 0))
    ) {
      throw new Error('Isolated SQLite counter report invalid');
    }

    if (started) {
      const stopped = await runCommand(
        'wpr.exe',
        ['-stop', etl, 'Cindy synthetic SQLite H6', '-instancename', instance],
        { timeoutMs: 60_000 },
      ).catch(() => null);
      if (stopped?.code === 0 && !stopped.timedOut) {
        started = false;
        attemptedStart = false;
        const file = await stat(etl);
        etlBytes = file.size;
        etlSha256 = await sha256(etl);
        wpr = 'captured';
      } else wpr = 'stop_failed';
    }
    const result = {
      schemaVersion: 1,
      kind: 'cindy-isolated-sqlite-disk-io-probe',
      scope: 'synthetic-sqlite-child-process-with-optional-system-wide-etw',
      environment: { platform: process.platform, arch: process.arch, node: process.version },
      probeSource: { beforeSha256: sourceBefore, afterSha256: sourceAfter,
        stable: sourceBefore === sourceAfter, files: probeSources },
      workload: { entries: options.entries, bodyBytes: options.bodyBytes, runs: options.runs },
      process: { pid: child.pid, startedAt: workloadStartedAt, endedAt: workloadEndedAt },
      processIo: {
        fsReadOps: processIo.fsReadOps,
        fsWriteOps: processIo.fsWriteOps,
        scope: 'node-resourceUsage-file-operation-counts-including-report-files-not-byte-counts',
        windowsLogicalBytes: processIo.windowsLogicalBytes,
        windowsLogicalBytesSource: process.platform === 'win32' ? 'Win32_Process.ReadTransferCount/WriteTransferCount' : 'unavailable-platform',
      },
      wpr: { status: wpr, profiles: wpr === 'captured' ? WPR_PROFILES : [], etlBytes, etlSha256 },
      excluded: [
        'user profile',
        'production database worker',
        'physical disk bytes without ETL analysis',
        'per-thread blocking duration without ETL analysis',
      ],
    };
    await writeFile(path.join(options.out, 'report.json'), JSON.stringify(result, null, 2), {
      flag: 'wx',
    });
    return result;
  } finally {
    if (started || attemptedStart) {
      // Only this run's uniquely named WPR session may be cancelled.
      await runCommand('wpr.exe', ['-cancel', '-instancename', instance], {
        timeoutMs: 15_000,
      }).catch(() => {});
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runStorageDiskIo(parseStorageDiskIoOptions(process.argv.slice(2)))
    .then((result) => {
      if (!result.probeSource.stable) throw new Error('probe-source-changed-during-run');
      console.log(`STORAGE_DISK_IO=passed wpr=${result.wpr.status}`);
    })
    .catch(() => {
      console.error('STORAGE_DISK_IO=failed: invalid options, workload or local WPR');
      process.exitCode = 1;
    });
}
