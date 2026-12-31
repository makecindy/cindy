import { desktopTaskWriter } from './maker-ipc/pluginTaskWriterCore.js';
import { restartStableIdentity } from './restartStableIdentityCore.js';
import { recordedFileKey, type Surrender, withSharedRetirement, retirementFileKey } from './sharedTaskRetirementProofCore.js';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AdmissionError, withUnadoptedProfile, WRITER_ADMISSION_LEDGER_FILE, WRITER_ADMISSION_MARKER_FILE } from '@cindy/maker-core/handover-gate';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function refuse(): never { throw new AdmissionError('HANDOVER_UNVERIFIED'); }

export function linuxCutoverPaths(appData: string, region: string) {
  if (region !== 'global' && region !== 'cn') return refuse();
  const parent = join(appData, 'CindyHost');
  return { source: join(appData, BRAND_IDENTITY.userDataDirNameByRegion[region]), target: join(parent, region),
    receipt: join(parent, '.profile-handover-' + region) };
}

export type LinuxPaths = ReturnType<typeof linuxCutoverPaths>;

export function linuxDesktopLaunchPaths(
  appData: string,
  region: string,
  request: { resetId?: string; result?: string; handover: boolean },
): LinuxPaths | undefined {
  if (region === 'dev' && !request.handover && request.resetId === undefined && request.result === undefined) {
    return undefined;
  }
  return linuxCutoverPaths(appData, region);
}

function ownedDirectoryStat(directory: string) {
  const stat = lstatSync(directory, { bigint: true });
  if (realpathSync.native(directory) !== directory || !stat.isDirectory() || !stat.ino || !process.getuid ||
      process.getuid() === 0 || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o022n)) return refuse();
  return stat;
}

export function ownedDirectory(directory: string) {
  const stat = ownedDirectoryStat(directory);
  return [stat.dev, restartStableIdentity(stat)].join('/');
}

export function recordedDirectory(directory: string) { return restartStableIdentity(ownedDirectoryStat(directory)); }

function syncDir(directory: string) {
  const fd = openSync(directory, constants.O_NOFOLLOW | constants.O_DIRECTORY | constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function publishLinuxRecord(directory: string, value: object, beforePublish?: () => void) {
  return publishRecord(directory, () => value, beforePublish);
}

function publishRecord(directory: string, build: (stage: string) => object, beforePublish?: () => void) {
  const parent = dirname(directory);
  const key = ownedDirectory(parent);
  const stage = mkdtempSync(join(parent, '.handover-prepare-'));
  const stageKey = ownedDirectory(stage);
  let published = false;
  try {
    const path = join(stage, 'record.json');
    const fd = openSync(path, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(build(stage)));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    const fileKey = retirementFileKey(path);
    syncDir(stage);
    if (ownedDirectory(parent) !== key || lstatSync(directory, { bigint: true, throwIfNoEntry: false })) return refuse();
    if (ownedDirectory(stage) !== stageKey) return refuse();
    beforePublish?.();
    if (retirementFileKey(path) !== fileKey || ownedDirectory(stage) !== stageKey) return refuse();
    renameSync(stage, directory);
    published = true;
    syncDir(parent);
  } finally {
    if (!published && ownedDirectory(stage) === stageKey) {
      const file = join(stage, 'record.json');
      if (lstatSync(file, { bigint: true, throwIfNoEntry: false })) unlinkSync(file);
      rmdirSync(stage);
    }
  }
}

export function readLinuxRecord(directory: string): Record<string, unknown> {
  const key = ownedDirectory(directory);
  const file = join(directory, 'record.json');
  const fd = openSync(file, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > 4096n || stat.mode & 0o077n ||
        stat.uid !== BigInt(process.getuid!())) return refuse();
    const value: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    const now = lstatSync(file, { bigint: true });
    if (!value || typeof value !== 'object' || Array.isArray(value) || now.dev !== stat.dev ||
        now.ino !== stat.ino || now.ctimeNs !== stat.ctimeNs || key !== ownedDirectory(directory)) return refuse();
    return value as Record<string, unknown>;
  } finally { closeSync(fd); }
}

function pluginBinding(directory: string, receipt: {
  source: string; target: string; boot: string; id: string; registry: string; owner: string; generation: number;
}) {
  return JSON.stringify(['plugin-task-retirement-v1', receipt.source, receipt.target, receipt.registry,
    receipt.id, receipt.boot, receipt.owner, receipt.generation, recordedDirectory(directory),
    recordedFileKey(join(directory, 'record.json'))]);
}

function boundReceipt(paths: LinuxPaths, directory = paths.receipt) {
  try {
    const receipt = readLinuxRecord(directory);
    if (receipt.version !== 1 || typeof receipt.boot !== 'string' || !receipt.boot.startsWith('linux:') || !uuid.test(receipt.boot.slice(6)) ||
        typeof receipt.owner !== 'string' || !receipt.owner || !Number.isSafeInteger(receipt.generation) ||
        typeof receipt.id !== 'string' || !uuid.test(receipt.id) ||
        receipt.source === receipt.target || receipt.source !== recordedDirectory(paths.source) || receipt.target !== recordedDirectory(paths.target) ||
        receipt.registry !== recordedDirectory(join(paths.source, '.dev-instances'))) return refuse();
    const bound = { source: receipt.source, target: receipt.target, boot: receipt.boot, id: receipt.id, registry: receipt.registry,
      ...(receipt.shared === undefined ? {} : { shared: receipt.shared }), owner: receipt.owner, generation: Number(receipt.generation) };
    return { ...bound, plugin: typeof receipt.plugin === 'string' && bound.generation >= 0 &&
      receipt.plugin === pluginBinding(directory, bound) ? receipt.plugin : undefined };
  } catch { return refuse(); }
}

function present(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

export function readLinuxCutover(paths: LinuxPaths) {
  if (present(join(paths.receipt, 'withdrawing'))) return refuse();
  return boundReceipt(paths);
}

function assertEmptyTarget(paths: LinuxPaths, locked = false) {
  ownedDirectory(paths.target);
  for (const name of readdirSync(paths.target)) {
    if (![WRITER_ADMISSION_LEDGER_FILE, WRITER_ADMISSION_MARKER_FILE, 'cindy-host-service.lock.db'].includes(name) &&
        !(locked && name === WRITER_ADMISSION_LEDGER_FILE + '-journal')) return refuse();
    const stat = lstatSync(join(paths.target, name), { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid!()) ||
        (name === 'cindy-host-service.lock.db' && stat.size !== 0n)) return refuse();
  }
}

function archivePendingImport(paths: LinuxPaths, backup: string, receipt: ReturnType<typeof boundReceipt>) {
  const manifest = join(paths.target, '.host-profile-import');
  const stat = present(manifest);
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > 1048576n) return refuse();
  const fd = openSync(manifest, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.ctimeNs !== stat.ctimeNs) return refuse();
    const record = JSON.parse(readFileSync(fd, 'utf8'));
    if (record?.version !== 2 || record.source !== receipt.source || record.target !== receipt.target ||
        !Array.isArray(record.entries)) return refuse();
    const keys = new Map<string, Set<string>>();
    for (const entry of [...record.entries, ...(record.pendingFence ? [record.pendingFence] : [])]) {
      if (!entry || typeof entry.name !== 'string' || !entry.name || basename(entry.name) !== entry.name ||
          ['.', '..', '.host-profile-import', WRITER_ADMISSION_LEDGER_FILE, WRITER_ADMISSION_MARKER_FILE].includes(entry.name) ||
          /^(?:writer-admission\.sqlite-|cindy-host-.*\.lock\.db)/.test(entry.name) || typeof entry.key !== 'string') return refuse();
      const allowed = keys.get(entry.name) ?? new Set<string>();
      allowed.add(entry.key);
      keys.set(entry.name, allowed);
    }
    const payload = join(backup, 'import');
    mkdirSync(payload, { recursive: true, mode: 0o700 });
    ownedDirectory(payload);
    for (const [name, allowed] of keys) {
      const from = join(paths.target, name);
      const item = present(from);
      if (!item) continue;
      const to = join(payload, name);
      if (present(to) || !allowed.has(restartStableIdentity(item))) return refuse();
      renameSync(from, to);
    }
    syncDir(payload);
    syncDir(paths.target);
    if (present(join(backup, '.host-profile-import')) || lstatSync(manifest, { bigint: true }).ctimeNs !== stat.ctimeNs) return refuse();
    renameSync(manifest, join(backup, '.host-profile-import'));
    syncDir(backup);
    syncDir(paths.target);
  } finally { closeSync(fd); }
}

function withdraw(paths: LinuxPaths, id: string) {
  const receipt = boundReceipt(paths);
  if (id !== receipt.id || present(join(paths.receipt, 'registry', 'sealed')) ||
      !(lstatSync(join(paths.source, '.dev-instances'), { bigint: true }).mode & 0o200n)) return refuse();
  const archive = paths.receipt + '.withdrawn-' + id;
  if (present(archive)) return refuse();
  const intent = join(paths.receipt, 'withdrawing');
  if (!present(intent)) publishLinuxRecord(intent, { id });
  if (readLinuxRecord(intent).id !== id) return refuse();
  archivePendingImport(paths, intent, receipt);
  renameSync(paths.receipt, archive);
  syncDir(dirname(archive));
}

function hasWithdrawnReceipt(paths: LinuxPaths) {
  const prefix = basename(paths.receipt) + '.withdrawn-';
  return readdirSync(dirname(paths.receipt)).some(name => {
    if (!name.startsWith(prefix) || !uuid.test(name.slice(prefix.length))) return false;
    const archive = join(dirname(paths.receipt), name);
    const raw = readLinuxRecord(archive);
    if (raw.source !== recordedDirectory(paths.source) || raw.target !== recordedDirectory(paths.target) ||
        raw.registry !== recordedDirectory(join(paths.source, '.dev-instances'))) return false;
    return boundReceipt(paths, archive).id === name.slice(prefix.length) && readLinuxRecord(join(archive, 'withdrawing')).id === raw.id;
  });
}

function directoryKey(stat: BigIntStats) {
  return stat.dev + ':' + stat.ino;
}

function presentKey(path: string) {
  const stat = present(path);
  return stat && directoryKey(stat);
}

function recordedKey(value: unknown) {
  if (typeof value !== 'string' || !/^\d+\/-?\d+$/.test(value)) return refuse();
  return value;
}

function physicalLineage(path: string) {
  if (!isAbsolute(path)) return refuse();
  const keys = new Set<string>();
  let nearest: string | undefined;
  for (let current = path; ; current = dirname(current)) {
    const link = present(current);
    const resolved = link && statSync(current, { bigint: true, throwIfNoEntry: false });
    if (link && !resolved) return refuse();
    if (resolved) {
      keys.add(directoryKey(resolved)).add(restartStableIdentity(resolved));
      nearest ??= current;
    }
    if (dirname(current) === current) break;
  }
  if (nearest) for (let current = realpathSync.native(nearest); ; current = dirname(current)) {
    const stat = statSync(current, { bigint: true });
    keys.add(directoryKey(stat)).add(restartStableIdentity(stat));
    if (dirname(current) === current) break;
  }
  return keys;
}

function sameDirectory(path: string, directory: string) {
  const resolved = statSync(path, { bigint: true, throwIfNoEntry: false });
  const key = presentKey(directory);
  return !!resolved && !!key && directoryKey(resolved) === key;
}

function sealedTarget(paths: LinuxPaths) {
  const receipt = readLinuxCutover(paths);
  const sealed = join(paths.receipt, 'registry', 'sealed');
  if (!lstatSync(sealed, { bigint: true, throwIfNoEntry: false })) throw new AdmissionError('WRITER_RESTART_REQUIRED');
  const seal = readLinuxRecord(sealed);
  const registry = lstatSync(join(paths.source, '.dev-instances'), { bigint: true });
  if (seal.receipt !== receipt.id || seal.ctime !== String(registry.ctimeNs) ||
      (registry.mode & 0o7777n) !== 0o500n) return refuse();
  return paths.target;
}

export function linuxDesktopTarget(paths: LinuxPaths, source: string, resetId?: string) {
  try {
    if (!lstatSync(paths.receipt, { bigint: true, throwIfNoEntry: false })) {
      if (source === paths.source || sameDirectory(source, paths.source)) {
        const registry = lstatSync(join(source, '.dev-instances'), { bigint: true, throwIfNoEntry: false });
        if (registry && (!registry.isDirectory() || (registry.mode & 0o200n) === 0n)) return refuse();
      }
      return;
    }
    if (source === paths.source) {
      if (resetId === undefined) return sealedTarget(paths);
      ownedDirectory(paths.target);
      withUnadoptedProfile(paths.target, () => withdraw(paths, resetId));
      return;
    }
    if (resetId !== undefined) return refuse();
    const receipt = readLinuxRecord(paths.receipt);
    const sourceKeys = [recordedKey(receipt.source), presentKey(paths.source)];
    const targetKeys = [recordedKey(receipt.target), presentKey(paths.target)];
    const lineage = physicalLineage(source);
    if (sourceKeys.some(key => key && lineage.has(key))) return refuse();
    if (!targetKeys.some(key => key && lineage.has(key))) return;
    if (source !== paths.target) return refuse();
    return sealedTarget(paths);
  } catch (error) {
    if (error instanceof AdmissionError) throw error;
    return refuse();
  }
}

export function publishLinuxRetirement(paths: LinuxPaths, profile: string, boot: string, owner: string, generation: number, proof?: Surrender | void, verifyPlugin?: () => void) {
  if (profile !== paths.source || !owner || !Number.isSafeInteger(generation) || !boot.startsWith('linux:') || !uuid.test(boot.slice(6))) return refuse();
  ownedDirectory(dirname(paths.source));
  mkdirSync(dirname(paths.target), { recursive: true, mode: 0o700 });
  ownedDirectory(dirname(paths.target));
  mkdirSync(paths.target, { recursive: true, mode: 0o700 });
  syncDir(dirname(paths.target));
  syncDir(dirname(paths.source));
  assertEmptyTarget(paths);
  withUnadoptedProfile(paths.target, pending => {
    assertEmptyTarget(paths, true);
    if (pending && !hasWithdrawnReceipt(paths)) return refuse();
    const receipt = withSharedRetirement(profile, paths.target, { id: randomUUID(), boot, owner, generation }, proof);
    const registry = join(profile, '.dev-instances');
    const opened = () => [profile, paths.target, registry].map(ownedDirectory).join();
    const directories = opened();
    const bound = { version: 1, ...receipt, source: recordedDirectory(profile), target: recordedDirectory(paths.target),
      registry: recordedDirectory(registry) };
    const check = () => {
      proof?.assertSurrendered();
      if (verifyPlugin) {
        verifyPlugin();
        desktopTaskWriter.assertRetired();
        if (generation < 0 || directories !== opened()) return refuse();
      }
    };
    publishRecord(paths.receipt, stage => verifyPlugin ? { ...bound, plugin: pluginBinding(stage, bound) } : bound, check);
  });
}
