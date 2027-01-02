import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { admitImportedPluginWriter } from './m7/pluginTaskRetirementCore.js';
import { pluginImportStamp } from './m7/linuxPluginRetirementCore.js';
import Database from 'better-sqlite3';
import { restartStableIdentity } from '../../../desktop/src/main/restartStableIdentityCore.js';
import { recordedFileKey, retiredWriterPath, retirementFileKey, sharedRetirementBinder } from '../../../desktop/src/main/sharedTaskRetirementProofCore.js';
import { accessSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, watch } from 'node:fs';
import { basename, join } from 'node:path';
import { AdmissionError, withUnadoptedProfile } from '@cindy/maker-core/handover-gate';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { linuxCutoverPaths, ownedDirectory, publishLinuxRecord, readLinuxCutover, readLinuxRecord, recordedDirectory, type LinuxPaths } from '../../../desktop/src/main/linuxCutoverBinding.js';
import { readSchemaMigrationBootIdentity } from '../../../desktop/src/main/localDb/schemaMigrationBootIdentity.js';
import { settleLocalProfileMigrationLock } from '../../../desktop/src/main/localProfileDataMigration.js';
import { captureDirIdentity } from '../device-link/fsDomainKey.js';
import { resolveHostAppDataDir, resolveHostRegion } from '../profile-path.mjs';
import { importLinuxProfileOnce } from './linux-profile-import.js';
import { sharedProfileFingerprint } from './retirement-coordinator.js';
import type { ProfileCutover } from './handover-admission.js';

function refuse(): never { throw new AdmissionError('HANDOVER_UNVERIFIED'); }

export function discoverLinuxCutover(profile: string, requested: boolean) {
  const paths = linuxCutoverPaths(resolveHostAppDataDir(), resolveHostRegion());
  if (paths.target !== profile || !lstatSync(paths.receipt, { bigint: true, throwIfNoEntry: false })) {
    if (requested) return refuse();
    return;
  }
  return { paths, receipt: readLinuxCutover(paths) };
}

async function currentBoot() {
  const boot = await readSchemaMigrationBootIdentity();
  const start = /^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'));
  if (!boot || !start) return refuse();
  return { boot, startNs: BigInt(start[1]) * 1_000_000_000n };
}

export async function openLinuxCutover(paths: LinuxPaths, clock = currentBoot, receipt = readLinuxCutover(paths)) {
  const registry = join(paths.source, '.dev-instances');
  const opened = () => {
    try { return [paths.source, registry, paths.target, paths.receipt].map(ownedDirectory).join(); }
    catch { return refuse(); }
  };
  const directories = opened();
  const assertReceipt = () => {
    const bound = readLinuxCutover(paths);
    if (directories !== opened() || bound.source !== receipt.source || bound.target !== receipt.target || bound.id !== receipt.id ||
        bound.registry !== receipt.registry || bound.boot !== receipt.boot || bound.owner !== receipt.owner ||
        bound.generation !== receipt.generation || bound.shared !== receipt.shared) return refuse();
  };
  assertReceipt();
  const { boot, startNs } = await clock();
  if (receipt.boot === boot) throw new AdmissionError('WRITER_RESTART_REQUIRED', 'linux-same-boot');
  if ([paths.source, registry, paths.target, paths.receipt].some(directory =>
    captureDirIdentity(directory).kind !== 'directory')) return refuse();
  const pin = openSync(registry, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const controller = new AbortController();
  let closed = false;
  let sourceWriter: Database.Database | undefined;
  let sealedAt: string | undefined;
  const observers: ReturnType<typeof watch>[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  const release = () => {
    if (!closed) {
      closed = true;
      clearInterval(timer);
      for (const observer of observers) observer.close();
      try { sourceWriter?.close(); } finally { closeSync(pin); }
    }
  };
  try {
    const initial = fstatSync(pin, { bigint: true });
    if (initial.mtimeNs >= startNs) throw new AdmissionError('WRITER_RESTART_REQUIRED', 'linux-registry-modified');
    const record = join(paths.receipt, 'registry');
    const stamp = String(initial.mtimeNs);
    const key = recordedDirectory(registry);
    if (key !== receipt.registry || ownedDirectory(registry) !== [initial.dev, restartStableIdentity(initial)].join('/')) return refuse();
    const closedRecord = join(record, 'sealed');
    if (lstatSync(closedRecord, { bigint: true, throwIfNoEntry: false })) {
      const priorSeal = readLinuxRecord(closedRecord);
      if (priorSeal.receipt !== receipt.id || typeof priorSeal.ctime !== 'string') return refuse();
      sealedAt = priorSeal.ctime;
    }
    const fingerprint = sealedAt ? undefined : await sharedProfileFingerprint(paths.source, registry);
    if (!lstatSync(record, { bigint: true, throwIfNoEntry: false })) {
      if (!(initial.mode & 0o200n)) return refuse();
      withUnadoptedProfile(paths.target, () => {
        assertReceipt();
        if (!lstatSync(record, { bigint: true, throwIfNoEntry: false }))
          publishLinuxRecord(record, { receipt: receipt.id, key, stamp, fingerprint });
      });
    }
    const assertCurrent = () => {
      try {
        if (closed) return refuse();
        controller.signal.throwIfAborted();
        assertReceipt();
        const expected = readLinuxRecord(record);
        if (sealedAt) {
          const seal = readLinuxRecord(closedRecord);
          if (seal.receipt !== receipt.id || seal.ctime !== sealedAt) return refuse();
        }
        const stat = fstatSync(pin, { bigint: true });
        if (expected.key !== key || expected.receipt !== receipt.id || expected.stamp !== stamp || (!sealedAt && expected.fingerprint !== fingerprint) || String(stat.mtimeNs) !== stamp ||
            (sealedAt && ((stat.mode & 0o7777n) !== 0o500n || String(stat.ctimeNs) !== sealedAt))) return refuse();
      } catch {
        controller.abort(new AdmissionError('HANDOVER_UNVERIFIED'));
        return refuse();
      }
    };
    const monitor = () => { if (!closed) { try { assertCurrent(); } catch {} } };
    for (const file of [registry, paths.source, paths.target, paths.receipt]) {
      const watcher = watch(file, { persistent: false }, monitor);
      watcher.on('error', () => controller.abort(new AdmissionError('HANDOVER_UNVERIFIED')));
      observers.push(watcher);
    }
    timer = setInterval(monitor, 250).unref();
    assertCurrent();
    let admitted = false;
    let manifest: string | undefined;
    let targetLock: string | undefined;
    const verifyImport = () => {
      assertCurrent();
      if (!admitted || !sealedAt || (sourceWriter && !sourceWriter.inTransaction)) return refuse();
      const lock = retiredWriterPath(paths.target, receipt.owner);
      const file = join(paths.target, '.host-profile-import');
      const stat = lstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.size > 1048576n) return refuse();
      const stamp = [retirementFileKey(file), stat.ctimeNs, stat.size].join('/');
      if (!manifest) {
        const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const current = fstatSync(fd, { bigint: true });
          if (current.ino !== stat.ino || current.dev !== stat.dev || current.ctimeNs !== stat.ctimeNs) return refuse();
          const imported = JSON.parse(readFileSync(fd, 'utf8'));
          if (imported?.version !== 2 || imported.source !== receipt.source || imported.target !== receipt.target ||
              imported.pendingFence || !Array.isArray(imported.entries)) return refuse();
          const name = basename(lock);
          const locks = imported.entries.filter((entry: { name: string }) => entry.name === name);
          targetLock = retirementFileKey(lock);
          if (locks.length !== 1 || locks[0].key !== recordedFileKey(lock) ||
              locks[0].key === recordedFileKey(join(paths.source, name))) return refuse();
          manifest = stamp;
        } finally { closeSync(fd); }
      }
      if (manifest !== stamp || targetLock !== retirementFileKey(lock)) return refuse();
    };
    const bindSharedTaskRetirement = sharedRetirementBinder(paths.source, paths.target, receipt, verifyImport, owner => {
      const db = new Database(retiredWriterPath(paths.source, owner), { timeout: 0, fileMustExist: true });
      try { db.exec('BEGIN EXCLUSIVE'); sourceWriter = db; }
      catch (error) { db.close(); throw error; }
    });
    let importedProfile: { key: string; text: string } | undefined;
    const cutover: ProfileCutover = {
      target: paths.target, importSource: paths.source, assertCurrent,
      async verifyRetirement(profile) {
        assertCurrent();
        if (profile !== paths.target || (!sealedAt && await sharedProfileFingerprint(paths.source, registry) !== fingerprint)) return refuse();
        assertCurrent();
        return { profile, inventory: 'complete', writerPids: [], telegram: 'closed', discord: 'closed', feishu: 'closed' };
      },
      async prepareProfile(target) {
        const imported = await importLinuxProfileOnce(paths.source, target, assertCurrent);
        return { ...imported, finish() {
          imported.finish(manifest => {
            if (receipt.plugin && target === paths.target) importedProfile = manifest;
          });
        } };
      },
      sealRetirement() {
        assertCurrent();
        if (!sealedAt) {
          fchmodSync(pin, 0o500);
          fsyncSync(pin);
          try {
            accessSync(registry, constants.W_OK);
            return refuse();
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EACCES') throw error;
          }
          sealedAt = String(fstatSync(pin, { bigint: true }).ctimeNs);
          const pluginImport = importedProfile ? pluginImportStamp(paths, receipt, sealedAt, importedProfile) : undefined;
          publishLinuxRecord(closedRecord, { receipt: receipt.id, ctime: sealedAt, pluginImport });
        }
        assertCurrent();
        if (settleLocalProfileMigrationLock(paths.target, BRAND_IDENTITY.dbFilePrefix) === 'busy')
          throw new AdmissionError('WRITER_STILL_RUNNING');
        importedProfile = undefined;
        admitted = true;
      },
    };
    function bindPluginTaskRetirement(lease: AdmissionLease) {
      if (!admitted || !sealedAt) return;
      admitImportedPluginWriter(lease, paths, receipt, sealedAt, assertCurrent);
    }
    return { bindSharedTaskRetirement, bindPluginTaskRetirement, cutover, signal: controller.signal, clientBarrier: { signal: controller.signal, assertCurrent, async release() {} }, release };
  } catch (error) { release(); throw error; }
}
