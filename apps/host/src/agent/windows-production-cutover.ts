import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { admitRetiredPluginWriter, hasPluginTaskRetirement } from './m7/pluginTaskRetirementCore.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { AdmissionError, WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { cutoverScope, recordedCutoverScope } from '../../../desktop/src/main/host-cutover-launch.js';
import {
  isProvenDifferentBoot,
  isValidStoredWindowsBootIdentity,
  isWindowsBootIdentityV2,
} from '../../../desktop/src/main/localDb/schemaMigrationBootIdentity.js';
import { restartStableIdentity } from '../../../desktop/src/main/restartStableIdentityCore.js';
import { pinDirectory } from '../../../desktop/src/main/utils/pinnedDirectory.js';
import {
  resolveVerifiedWindowsPhysicalPath,
  type WindowsPhysicalPathIo,
} from '../../../desktop/src/main/windowsPhysicalPathCore.js';
import { isHostLeaseDatabaseName } from '../runtime-lock.js';
import { acquireDesktopStartupBarrier, type StartupBarrier } from './platform-startup-barrier.js';
import { createDesktopScanner } from './profile-coexistence.js';
import { localWriterBoot, prepareRetirementCutover, type RebootWitnessStore } from './retirement-coordinator.js';

function refuse(): never { throw new AdmissionError('HANDOVER_UNVERIFIED'); }
function busy(): never { throw new AdmissionError('WRITER_STILL_RUNNING'); }
function reboot(): never { throw new AdmissionError('WRITER_RESTART_REQUIRED'); }

const filename = 'handover-reboot.sqlite';

interface Sample {
  bootType: number;
  started: number;
  eventStarted?: number;
  singleton: string;
  writers: number[];
  onlyProxyHelper?: boolean;
}

export interface WindowsCutoverPorts {
  boot: typeof localWriterBoot;
  acquire(profile: string): Promise<StartupBarrier>;
  inspect(profile: string, singleton: number, exclusive: boolean): Promise<Sample>;
}

export function verifyWindowsProfileName(profile: string, physical: string) {
  if (profile !== physical || !/^[A-Z]:\\/.test(profile) || win32.normalize(profile) !== profile ||
      profile.slice(3).split('\\').some(part => !part || /[.: ]$|:|~\d+(?:\.|$)/.test(part))) refuse();
}

const inspectWindows = String.raw`
$ErrorActionPreference = 'Stop'
$root = $env:CINDY_CUTOVER_ROOT
$drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($root))
if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') { throw 'volume' }
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
foreach ($path in @($root, [IO.Path]::Combine($root,'handover-reboot.sqlite'))) {
  if ((Get-Acl -LiteralPath $path).GetOwner([Security.Principal.SecurityIdentifier]) -ne $me) { throw 'owner' }
}
$event = Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-Kernel-Boot'; Id=27} -MaxEvents 1
$kind = ([xml]$event.ToXml()).Event.EventData.Data | Where-Object { $_.Name -eq 'BootType' }
if (@($kind).Count -ne 1 -or $kind.InnerText -notmatch '^\d+$') { throw 'boot' }
$bootType = [int]$kind.InnerText
$start = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime()
$eventTime = $event.TimeCreated.ToUniversalTime()
$now = [DateTime]::UtcNow
if ($bootType -eq 0) {
  if ([Math]::Abs(($eventTime - $start).TotalSeconds) -gt 120) { throw 'boot window' }
} else {
  if ($eventTime -lt $start.AddSeconds(-120) -or $eventTime -gt $now.AddSeconds(120) -or $start -gt $now.AddSeconds(120)) { throw 'boot window' }
}
$helper = [int]$env:CINDY_CUTOVER_SINGLETON
$hostId = [int]$env:CINDY_CUTOVER_HOST
$rows = @(Get-CimInstance Win32_Process)
$child = $rows | Where-Object { $_.ProcessId -eq $helper }
if ($null -eq $child.CreationDate -or $child.ParentProcessId -ne $hostId -or $child.SessionId -ne (Get-Process -Id $hostId).SessionId) { throw 'singleton' }
$writers = @($rows | Where-Object {
  $_.Name -match '^(Cindy|CindyDev|Electron)\.exe$' -and $_.ProcessId -notin @($helper,$hostId) -and
  !($_.ParentProcessId -eq $helper -and $_.SessionId -eq $child.SessionId -and $_.CreationDate -ge $child.CreationDate -and $_.CommandLine -match ' --type=')
} | ForEach-Object { $_.ProcessId })
$proxyHelper = [regex]::Escape([IO.Path]::Combine($root,'proxy-helper'))
$other = @($rows | Where-Object { $_.ProcessId -in $writers -and
  $_.CommandLine -notmatch '[\\/]chromium-proxy-worker\.cjs"?\s*$' -and $_.CommandLine -notmatch (' --type=.* --user-data-dir="?' + $proxyHelper + '"?( |$)') })
$handles = @()
try {
  foreach ($file in [IO.Directory]::GetFiles($root)) {
    $name = [IO.Path]::GetFileName($file)
    if ($name -notmatch '^(handover-reboot\.sqlite|writer-admission\.(sqlite|adopted\.json)|cindy-.+\.db)(-wal|-journal|-shm|\.migration-runtime\.json)?$') { continue }
    if ([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) { throw 'reparse' }
    if ($env:CINDY_CUTOVER_EXCLUSIVE -eq '1' -and $name -match '^cindy-.+\.db(-wal|-journal|-shm)?$' -and $name -notmatch '^cindy-host-(service|runtime-.+)\.lock\.db') {
      $handles += [IO.File]::Open($file,'Open','ReadWrite','None')
    }
  }
  [pscustomobject]@{bootType=$bootType; started=([DateTimeOffset]$start).ToUnixTimeMilliseconds()
    eventStarted=([DateTimeOffset]$eventTime).ToUnixTimeMilliseconds()
    singleton=$child.CreationDate.ToUniversalTime().Ticks.ToString(); writers=$writers; onlyProxyHelper=($other.Count -eq 0)} | ConvertTo-Json -Compress
} finally { foreach ($handle in $handles) { $handle.Dispose() } }
`;

const native: WindowsCutoverPorts = {
  boot: localWriterBoot, acquire: acquireDesktopStartupBarrier,
  async inspect(profile, singleton, exclusive) {
    const shell = join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const { stdout } = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', inspectWindows], {
      windowsHide: true, timeout: 15_000, maxBuffer: 65536,
      env: { ...process.env, CINDY_CUTOVER_ROOT: profile, CINDY_CUTOVER_SINGLETON: String(singleton),
        CINDY_CUTOVER_HOST: String(process.pid), CINDY_CUTOVER_EXCLUSIVE: exclusive ? '1' : '0' },
    });
    return JSON.parse(stdout);
  },
};

function regularFile(file: string) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || !stat.ino || realpathSync.native(file) !== file) refuse();
  return stat;
}

function identity(file: string) {
  const stat = regularFile(file);
  return [stat.dev, restartStableIdentity(stat)].join('/');
}

function files(profile: string) {
  const accounts: string[] = [];
  for (const name of readdirSync(profile).sort()) {
    if (!/^(?:handover-reboot\.sqlite|writer-admission\.(?:sqlite|adopted\.json)|cindy-.+\.db)(?:-wal|-journal|-shm|\.migration-runtime\.json)?$/i.test(name)) continue;
    const file = join(profile, name);
    const id = identity(file);
    if (/^cindy-.+\.db$/i.test(name)) {
      if (!/^cindy-.+\.db$/.test(name)) refuse();
      if (!isHostLeaseDatabaseName(name)) accounts.push(name, id);
    } else if (!name.startsWith('cindy-') && name !== name.toLowerCase()) refuse();
  }
  return JSON.stringify(accounts);
}

function receipt(db: DatabaseSync, profile: string, file: string) {
  const rows = db.prepare('SELECT id,boot,scope,identity,owner,generation FROM transport_close LIMIT 2').all();
  const row = rows[0];
  if (rows.length !== 1 || row.scope !== recordedCutoverScope(profile) || row.identity !== restartStableIdentity(regularFile(file)) ||
      typeof row.id !== 'string' || !/^[a-f0-9]{48}$/.test(row.id) || typeof row.boot !== 'string' || !isValidStoredWindowsBootIdentity(row.boot) ||
      typeof row.owner !== 'string' || !row.owner.trim() || !Number.isSafeInteger(row.generation) || Number(row.generation) < 0) return refuse();
  return { boot: row.boot, owner: row.owner, digest: createHash('sha256').update(JSON.stringify(row)).digest('hex') };
}

export function verifyWindowsProfilePath(
  profile: string,
  io: WindowsPhysicalPathIo = { lstatSync, realpathSync },
  hostPlatform: NodeJS.Platform = process.platform,
): string {
  try {
    return resolveVerifiedWindowsPhysicalPath(io, profile, {
      kind: 'directory',
      platform: 'win32',
      hostPlatform,
    }).canonical;
  } catch {
    refuse();
  }
}

function resolveWindowsProfileDirectory(profile: string, windowsCheck: boolean): string {
  if (!windowsCheck) {
    const physical = realpathSync.native(profile);
    if (physical !== profile) refuse();
    return physical;
  }
  return verifyWindowsProfilePath(profile);
}

export async function captureWindowsStartup(profile: string, ports = native) {
  const canonical = resolveWindowsProfileDirectory(profile, ports === native || process.platform === 'win32');
  const pin = pinDirectory(canonical, canonical, { allowChildChanges: true });
  try {
    const scope = cutoverScope(canonical);
    const file = join(canonical, filename);
    const accounts = files(canonical);
    const key = identity(file);
    const boot = await ports.boot();
    if (!isWindowsBootIdentityV2(boot.boot) || !/^[a-f0-9]{64}$/.test(boot.machine)) refuse();
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec('PRAGMA trusted_schema=OFF');
      const retired = receipt(db, canonical, file);
      if (key !== identity(file) || scope !== cutoverScope(canonical)) refuse();
      const plugin = hasPluginTaskRetirement(db, retired.owner);
      return { ports, profile: canonical, scope, key, boot, retired, accounts, plugin, modified: lstatSync(file, { bigint: true }).mtimeNs };
    } finally { db.close(); }
  } finally { pin.close(); }
}

type Registration = Pick<StartupBarrier, 'signal' | 'assertCurrent'> & { close(): void };

export async function openWindowsCutover(profile: string, snapshot: Awaited<ReturnType<typeof captureWindowsStartup>>,
  monitor: (root: string) => Registration) {
  const { ports, scope, boot, retired, key, accounts } = snapshot;
  const canonical = resolveWindowsProfileDirectory(profile, ports === native || process.platform === 'win32');
  const file = join(canonical, filename);
  const ledger = join(canonical, WRITER_ADMISSION_LEDGER_FILE);
  if (canonical !== snapshot.profile || scope !== cutoverScope(canonical) || realpathSync.native(canonical) !== canonical ||
      key !== identity(file) || files(canonical) !== accounts) refuse();
  const pin = pinDirectory(canonical, canonical, { allowChildChanges: true });
  const lifetime = new AbortController();
  let barrier: StartupBarrier | undefined, registration: Registration | undefined, store: DatabaseSync | undefined;
  let released: Promise<void> | undefined;
  async function dispose() {
    lifetime.abort(new AdmissionError('HANDOVER_UNVERIFIED'));
    try { registration?.close(); store?.close(); }
    finally { try { await barrier?.release(); } finally { pin.close(); } }
  }
  const release = () => released ??= dispose();
  try {
    const lock = barrier = await ports.acquire(canonical);
    const guard = registration = monitor(canonical);
    const signal = AbortSignal.any([lock.signal, guard.signal, lifetime.signal]);
    const assertCurrent = () => {
      try {
        signal.throwIfAborted();
        lock.assertCurrent();
        guard.assertCurrent();
        if (cutoverScope(canonical) !== scope || key !== identity(file)) refuse();
      } catch (error) {
        lifetime.abort(error);
        throw error;
      }
    };
    let first: Sample | undefined;
    async function inspect(exclusive: boolean, quitBy = 0): Promise<Sample> {
      assertCurrent();
      if (!Number.isSafeInteger(lock.singletonPid) || !lock.singletonPid || lock.singletonPid < 1 || files(canonical) !== accounts) return refuse();
      const sample = await ports.inspect(canonical, lock.singletonPid, exclusive);
      assertCurrent();
      const nowMs = Date.now();
      const eventStartedValid = sample.eventStarted === undefined
        ? ports !== native
        : (
          Number.isSafeInteger(sample.eventStarted)
          && sample.eventStarted > 0
          && sample.eventStarted <= nowMs + 120_000
          && sample.eventStarted >= sample.started - 120_000
          && (sample.bootType !== 0 || Math.abs(sample.eventStarted - sample.started) <= 120_000)
        );
      if (files(canonical) !== accounts || !Number.isSafeInteger(sample.started) ||
          sample.started <= 0 || sample.started > nowMs || !eventStartedValid ||
          !Number.isSafeInteger(sample.bootType) || sample.bootType < 0 ||
          typeof sample.singleton !== 'string' || !/^[1-9]\d*$/.test(sample.singleton) ||
          !Array.isArray(sample.writers)) return refuse();
      if (sample.writers.length) {
        if (sample.onlyProxyHelper !== true || performance.now() >= quitBy) busy();
        await delay(100, undefined, { signal });
        return inspect(exclusive, quitBy);
      }
      first ??= sample;
      if (first.singleton !== sample.singleton || first.started !== sample.started ||
          first.eventStarted !== sample.eventStarted || first.bootType !== sample.bootType) refuse();
      return sample;
    }
    const initial = await inspect(true, performance.now() + 5000);
    const current = await ports.boot();
    assertCurrent();
    if (current.machine !== boot.machine || current.boot !== boot.boot) refuse();
    const db = store = new DatabaseSync(file);
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
    if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete' ||
        db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('view','trigger')").get()) refuse();
    const verify = () => {
      assertCurrent();
      if (receipt(db, canonical, file).digest !== retired.digest) refuse();
    };
    db.exec('BEGIN IMMEDIATE');
    verify();
    if (snapshot.modified !== lstatSync(file, { bigint: true }).mtimeNs) refuse();
    db.exec('CREATE TABLE IF NOT EXISTS windows_reboot(id INTEGER PRIMARY KEY CHECK(id=1), receipt TEXT, scope TEXT, machine TEXT, boot TEXT, fingerprint TEXT, clean TEXT)');
    function read() {
      verify();
      const row = db.prepare('SELECT * FROM windows_reboot WHERE id=1').get();
      if (!row) return null;
      const { receipt, scope, machine, boot, fingerprint, clean } = row;
      if (receipt !== retired.digest || typeof scope !== 'string' || typeof machine !== 'string' ||
          typeof boot !== 'string' || !isValidStoredWindowsBootIdentity(boot) || typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint) ||
          (clean !== null && typeof clean !== 'string')) return refuse();
      return { scope, machine, boot, fingerprint, clean };
    }
    const witness: RebootWitnessStore = {
      read,
      remember(record) {
        verify();
        db.prepare('INSERT OR REPLACE INTO windows_reboot VALUES(1,?,?,?,?,?,NULL)')
          .run(retired.digest, record.scope, record.machine, record.boot, record.fingerprint);
        verify();
        db.exec('COMMIT');
      },
      consume() {
        verify();
        if (db.prepare('DELETE FROM windows_reboot WHERE id=1').run().changes !== 1) refuse();
        verify();
        db.exec('COMMIT');
      },
    };
    const previous = read();
    const effectiveWakeMs = initial.bootType === 0 ? initial.started : (initial.eventStarted ?? initial.started);
    const modifiedBeforeWake = snapshot.modified < BigInt(effectiveWakeMs) * 1_000_000n;
    if (previous && isProvenDifferentBoot(previous.boot, boot.boot) && !modifiedBeforeWake) reboot();
    const scan = createDesktopScanner(canonical, undefined, undefined, { requireAdmissionClient: true, readOnly: true });
    let verifications = 0;
    const proof = await prepareRetirementCutover({
      target: canonical, witness, readBoot: async () => boot,
      cleanRestart(fingerprint) {
        if (!previous?.clean || !isWindowsBootIdentityV2(previous.boot)) return false;
        if (previous.clean !== identity(ledger) || previous.fingerprint !== fingerprint) return false;
        if (previous.boot === boot.boot) return true;
        return isProvenDifferentBoot(previous.boot, boot.boot)
          && (!isWindowsBootIdentityV2(retired.boot) || isProvenDifferentBoot(retired.boot, boot.boot))
          && (initial.bootType === 0 || initial.bootType === 1)
          && modifiedBeforeWake;
      },
      barrier: {
        assertCurrent, observedTreeExited: async () => false,
        async writers() {
          verify();
          const pids = await scan();
          if (pids.length) busy();
          return { complete: true, pids };
        },
        assertRebootWindowCovered() {
          if (
            !previous ||
            !isProvenDifferentBoot(previous.boot, boot.boot) ||
            (isWindowsBootIdentityV2(retired.boot) && !isProvenDifferentBoot(retired.boot, boot.boot)) ||
            initial.bootType !== 0
          ) reboot();
        },
        async transports() {
          verify();
          return { telegram: 'closed', discord: 'closed', feishu: 'closed' };
        },
      },
    });
    let checkpoint: string | undefined;
    let sealed = false;
    return {
      signal, release,
      bindPluginTaskRetirement(lease: AdmissionLease) {
        if (!snapshot.plugin || !sealed || lease.profile !== canonical) return;
        admitRetiredPluginWriter(lease, db, retired.owner, () => {
          verify();
          if (!sealed || lease.profile !== canonical ||
              resolveWindowsProfileDirectory(profile, ports === native || process.platform === 'win32') !== canonical) refuse();
        });
      },
      clientBarrier: { signal, assertCurrent, async release() {} },
      cutover: {
        ...proof,
        async verifyRetirement(...args: Parameters<typeof proof.verifyRetirement>) {
          const evidence = await proof.verifyRetirement(...args);
          await inspect(verifications === 0);
          verifications++;
          verify();
          return evidence;
        },
        sealRetirement() {
          verify();
          if (verifications !== 2 || files(canonical) !== accounts) refuse();
          proof.sealRetirement?.();
          sealed = true;
        },
      },
      async checkpoint(assertCanPublish?: () => void) {
        verify();
        assertCanPublish?.();
        db.exec('BEGIN IMMEDIATE');
        checkpoint = await proof.rememberShutdown();
        verify();
        assertCanPublish?.();
      },
      async finishClean(releaseLocks: () => void, assertCanPublish?: () => void) {
        verify();
        assertCanPublish?.();
        if (!checkpoint || (await scan()).length) busy();
        verify();
        assertCanPublish?.();
        const saved = db.prepare('UPDATE windows_reboot SET clean=? WHERE id=1 AND receipt=? AND fingerprint=?')
          .run(identity(ledger), retired.digest, checkpoint);
        if (saved.changes !== 1) refuse();
        releaseLocks();
      },
    };
  } catch (error) {
    await release();
    throw error instanceof AdmissionError ? error : new AdmissionError('HANDOVER_UNVERIFIED');
  }
}
