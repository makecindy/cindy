import { createHash } from 'node:crypto';
import { constants, lstatSync, readdirSync, realpathSync, type BigIntStats } from 'node:fs';
import { lstat, open, readdir, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  AdmissionError, WRITER_ADMISSION_LEDGER_FILE, WRITER_ADMISSION_MARKER_FILE, type AdmissionRestartReason,
} from '@cindy/maker-core/handover-gate';
import { grantPath, removedScopePath, stopRequestPath } from '../../../remote-daemon/src/credentials/recovery.js';
import { buildRemoteDaemonPaths, isSafeVersionString } from '../../../remote-daemon/src/paths.js';
import { readSchemaMigrationBootIdentity } from '../../../desktop/src/main/localDb/schemaMigrationBootIdentity.js';
import { CLIENT_REGISTRY_DIRECTORY, CLIENT_REGISTRY_MIGRATION_LOCK } from '../../../desktop/src/main/host-cutover-launch.js';
import { isDeviceAccessFenceArtifactName } from '../../../desktop/src/main/device-link/deviceAccessFence.js';
import { rememberRefusedPath } from '../../../desktop/src/main/managedProfileCheckCore.js';
import { restartStableLocation } from '../../../desktop/src/main/restartStableIdentityCore.js';
import { isHostLeaseDatabaseName, knownHostLeaseFileState } from '../runtime-lock.js';
import { isUserFile } from './userFilesCore.js';
import { openProfileScanPool, type ProfileScanPool } from './profile-scan-pool.js';
import { encodeFields, isFinderFile as isFinderEntry, lastChange } from './profile-scan-worker.js';
import { importLinuxProfileOnce } from './linux-profile-import.js';
import { readManagedCodexLinks } from './managedCodexLinksCore.js';
import { readManagedSkillLinks } from './managedSkillLinksCore.js';
import { profileLinkKind, readProfileLink } from './profileLinksCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { sameLockedDbStat, type LockedWalIndex, type ProfileCutover, type RetirementEvidence } from './handover-admission.js';

export interface WriterBoot {
  machine: string;
  boot: string;
}

export interface RetirementBarrier {
  assertCurrent(): void;
  writers(profile: string): Promise<{ complete: boolean; pids: number[] }>;
  observedTreeExited(): Promise<boolean>;
  assertRebootWindowCovered(profile: string, boot: Readonly<WriterBoot>): void | Promise<void>;
  transports(profile: string): Promise<Pick<RetirementEvidence, 'telegram' | 'discord' | 'feishu'>>;
}

interface OpenedRecord extends WriterBoot {
  scope: string;
}

interface RebootRecord extends OpenedRecord {
  fingerprint: string;
}

export interface RebootWitnessStore {
  read(): RebootRecord | null;
  remember(record: RebootRecord): void;
  opened?(): OpenedRecord | null;
  consume(opened: OpenedRecord): void;
}

export async function localWriterBoot(): Promise<WriterBoot> {
  const boot = await readSchemaMigrationBootIdentity();
  const machine: unknown = createRequire(import.meta.url)('node-machine-id').machineIdSync();
  if (!boot || typeof machine !== 'string' || !/^[0-9a-f]{64}$/.test(machine)) throw new AdmissionError('HANDOVER_UNVERIFIED');
  return { machine, boot };
}

async function directoryIdentity(path: string) {
  const canonical = await realpath(path);
  const stat = await lstat(canonical, { bigint: true });
  if (!stat.isDirectory() || stat.ino === 0n) throw new AdmissionError('HANDOVER_UNVERIFIED');
  return restartStableLocation(canonical, stat);
}

async function writerStateFingerprint(profile: string) {
  const hash = createHash('sha256').update('profile-business-state-v2\0');
  async function visit(directory: string, scope: 'root' | 'owners' | 'owner') {
    for (const name of (await readdir(directory)).sort()) {
      const childScope = scope === 'root' && name === 'owners' ? 'owners'
        : scope === 'owners' ? 'owner' : undefined;
      if (!childScope && !name.endsWith('.json') &&
          !/^cindy-.+\.db(?:-(?:wal|journal))?$/.test(name)) continue;
      if (scope === 'root' && /^cindy-.+\.db\.migration-runtime\.json$/.test(name)) continue;
      if (/^cindy-host-.*\.lock\.db(?:-(?:wal|shm|journal))?$/.test(name)) continue;
      const path = join(directory, name);
      const stat = await lstat(path, { bigint: true });
      if (scope === 'root' && /\.db-(?:wal|journal)$/.test(name) && stat.isFile() && stat.size === 0n) continue;
      hash.update(JSON.stringify([path, ...[stat.ino, stat.mode, stat.size,
        stat.mtimeNs, stat.ctimeNs].map(String)]));
      if (childScope) {
        if (!stat.isDirectory()) throw new AdmissionError('HANDOVER_UNVERIFIED');
        await visit(path, childScope);
      }
    }
  }
  await visit(profile, 'root');
  return hash.digest('hex');
}

function localLogDate(date: Date) {
  return [String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

function isReleasedDailyLog(name: string, today: string) {
  const match = /^(?:main-(\d{4}-\d{2}-\d{2})\.log|agent-(\d{4}-\d{2}-\d{2})\.ndjson)$/.exec(name);
  if (!match) return false;
  const day = match[1] ?? match[2];
  return day <= today && localLogDate(new Date(day + 'T12:00:00')) === day;
}

export async function sharedProfileFingerprint(root: string, fencedRegistry?: string) {
  return (await scanSharedProfile(root, false, fencedRegistry)).fingerprint;
}

type ShmFields = Map<string, string>;

const MAIN_LOG_RESERVE = /^\.main-log-reserve-\d+-(?:0|[lm]\d+)-[a-z0-9]{0,8}(?:\.tmp)?$/;
const MANAGED_REMOTE_DAEMON_DIRS = new Set(['remote-daemon', 'remote-desktop-service']);
const MANAGED_REMOTE_DAEMON_LINKS = new Set(['current', 'previous']);
const DESKTOP_SERVICE_DIR = 'remote-desktop-service';
const RECOVERY_GRANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RECOVERY_SCOPE = /^[0-9a-f]{64}$/;
const RECOVERY_JSON_MAX_BYTES = 64n * 1024n;
const log = createLogger('profile-check');
const MAX_BLOCKING_MS = 10;
const SINGLE_THREAD_ENTRIES = 500;
const TOO_MANY_ENTRIES = new Error('Profile needs a threaded scan');
const DEVICE_LINK_SETTINGS_MAX_BYTES = 1024n * 1024n;

async function pathExistsNoFollow(path: string): Promise<boolean> {
  const stat = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return stat !== null;
}

async function readRegularJson(path: string, maxBytes = RECOVERY_JSON_MAX_BYTES): Promise<Record<string, unknown> | null> {
  const before = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!before || !before.isFile() || before.nlink !== 1n || before.size > maxBytes) {
    return null;
  }
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => null);
  if (!handle) return null;
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev ||
        opened.ino !== before.ino || opened.size > maxBytes) {
      return null;
    }
    const value: unknown = JSON.parse(await handle.readFile({ encoding: 'utf8' }));
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

async function authorizedRecoveryFileName(root: string, serviceDir: string): Promise<string | null> {
  const grant = await readRegularJson(grantPath(serviceDir));
  if (!grant || typeof grant.id !== 'string' || !RECOVERY_GRANT_ID.test(grant.id) ||
      typeof grant.scope !== 'string' || !RECOVERY_SCOPE.test(grant.scope) ||
      typeof grant.installDir !== 'string' || !isAbsolute(grant.installDir) ||
      (grant.serviceName !== 'cindy' && grant.serviceName !== 'cindycn')) {
    return null;
  }
  if (await pathExistsNoFollow(stopRequestPath(serviceDir)) ||
      await pathExistsNoFollow(removedScopePath(serviceDir, grant.scope))) {
    return null;
  }
  const session = await readRegularJson(join(root, 'app-session.json'));
  if (session?.activeMode !== 'cloud') return null;
  const settings = await readRegularJson(join(root, 'device-link-settings.json'), DEVICE_LINK_SETTINGS_MAX_BYTES);
  const revoked = settings?.revokedControllers ?? [];
  if (settings?.remoteControlEnabled !== true || settings?.remoteDesktopEnabled !== true ||
      !Array.isArray(revoked) || revoked.some(id => typeof id !== 'string' || !id)) {
    return null;
  }
  return 'recovery-' + grant.id;
}

function comparablePath(value: string): string {
  const plain = process.platform === 'win32'
    ? value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
    : value;
  const resolved = resolve(plain);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sameLinkEntry(before: BigIntStats, after: BigIntStats): boolean {
  return after.isSymbolicLink() && before.dev === after.dev && before.ino === after.ino &&
    before.birthtimeNs === after.birthtimeNs && before.ctimeNs === after.ctimeNs && before.mode === after.mode;
}

async function verifyManagedRemoteDaemonLink(
  managedDir: string,
  path: string,
  stat: BigIntStats,
): Promise<string> {
  if (!stat.isSymbolicLink()) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const versionsDir = join(managedDir, 'versions');
  const [versionsStat, realVersions, raw, destination] = await Promise.all([
    lstat(versionsDir, { bigint: true }),
    realpath(versionsDir),
    readlink(path),
    realpath(path),
  ]).catch(() => {
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  });
  if (!versionsStat.isDirectory() || realVersions !== versionsDir || !raw || raw.includes('\0') ||
      /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw)) {
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  const isAbsoluteTarget = isAbsolute(raw);
  const declared = isAbsoluteTarget ? resolve(raw) : resolve(managedDir, raw);
  const version = basename(declared);
  if (!isSafeVersionString(version)) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const expectedAbsolute = join(versionsDir, version);
  const expectedRelative = join('versions', version);
  const matchesTarget = isAbsoluteTarget
    ? comparablePath(raw) === comparablePath(expectedAbsolute)
    : raw === expectedRelative || (process.platform === 'win32' &&
        raw.replaceAll('/', '\\').toLowerCase() === expectedRelative.toLowerCase());
  if (!matchesTarget) throw new AdmissionError('HANDOVER_UNVERIFIED');
  if (comparablePath(dirname(destination)) !== comparablePath(realVersions) ||
      comparablePath(basename(destination)) !== comparablePath(version)) {
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  const [landed, after] = await Promise.all([
    lstat(destination, { bigint: true }),
    lstat(path, { bigint: true }),
  ]).catch(() => {
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  });
  if (!landed.isDirectory() || !sameLinkEntry(stat, after)) {
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  return raw;
}

export async function scanSharedProfile(root: string, hostOwned = false, fencedRegistry?: string, original?: ShmFields, lockedWalIndex?: LockedWalIndex, openPool = openProfileScanPool) {
  const scan = (pool?: ProfileScanPool, limit = Infinity) =>
    scanProfile(root, hostOwned, fencedRegistry, original, lockedWalIndex, pool, limit);
  try { return await scan(undefined, SINGLE_THREAD_ENTRIES); }
  catch (error) { if (error !== TOO_MANY_ENTRIES) throw error; }
  const pool = openPool(root, hostOwned);
  try { return await scan(pool); }
  catch (error) {
    if (!pool.failed()) throw error;
    log.warn('Profile check fell back to one thread', { error: String(error) });
  }
  finally { await pool.close(); }
  return scan();
}

async function scanProfile(root: string, hostOwned: boolean, fencedRegistry: string | undefined, original: ShmFields | undefined,
  lockedWalIndex: LockedWalIndex | undefined, pool: ProfileScanPool | undefined, limit: number) {
  let reading: string | undefined;
  const [managedLinks, managedCodexLinks] = await Promise.all([
    readManagedSkillLinks(root),
    readManagedCodexLinks(root),
  ]);
  const shm = new Map<string, string>();
  const hash = createHash('sha256').update('shared-profile-business-state-v3\0');
  let changedAt = 0n;
  const include = (path: string, stat: BigIntStats, encoded = encodeFields(path, stat)) => {
    if (lastChange(stat) > changedAt) changedAt = lastChange(stat);
    hash.update(encoded);
  };
  const logs = join(root, 'logs');
  const today = localLogDate(new Date());
  const sidebar = join(root, 'right-sidebar-window-settings.json');
  const customVersions = join(root, 'cindy-versions');
  const customVersionLaunches = join(customVersions, 'launches');
  const versionPending = join(customVersions, 'pending.json');
  const proxyHelper = join(root, 'proxy-helper');
  const clients = join(root, CLIENT_REGISTRY_DIRECTORY);
  const clientLocks = ['', '-wal', '-shm', '-journal'].map(suffix => CLIENT_REGISTRY_MIGRATION_LOCK + suffix);
  const managedDaemonDirs = new Set([...MANAGED_REMOTE_DAEMON_DIRS].map(name => join(root, name)));
  const desktopServiceDir = join(root, DESKTOP_SERVICE_DIR);
  const desktopServiceStateDir = join(desktopServiceDir, 'state');
  const daemonRuntimeFiles = new Set<string>();
  const daemonTokens = new Set<string>();
  for (const directory of managedDaemonDirs) {
    const paths = buildRemoteDaemonPaths(directory);
    daemonRuntimeFiles.add(paths.endpointFile);
    daemonRuntimeFiles.add(paths.upgradeStateFile);
    daemonRuntimeFiles.add(join(paths.logsDir, 'remote-daemon.stdout.log'));
    daemonRuntimeFiles.add(join(paths.logsDir, 'remote-daemon.stderr.log'));
    daemonRuntimeFiles.add(join(paths.logsDir, 'startup.log'));
    daemonRuntimeFiles.add(join(paths.logsDir, 'startup.log.1'));
    daemonTokens.add(paths.tokenFile);
  }
  const isFinderFile = isFinderEntry;
  async function skipClientRegistration(path: string, name: string, stat: BigIntStats) {
    if (/^Singleton(?:Lock|Cookie|Socket)$/.test(name)) {
      if (!stat.isSymbolicLink()) throw new AdmissionError('HANDOVER_UNVERIFIED');
      return true;
    }
    if (clientLocks.includes(name)) {
      if (!stat.isFile() || stat.nlink !== 1n) throw new AdmissionError('HANDOVER_UNVERIFIED');
      return true;
    }
    if (name !== '.dev-instances') return false;
    if (!stat.isDirectory() || await realpath(path) !== path) throw new AdmissionError('HANDOVER_UNVERIFIED');
    for (const entry of await readdir(path)) {
      reading = join(path, entry);
      const record = await lstat(reading, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (record && (!record.isFile() || record.nlink !== 1n)) throw new AdmissionError('HANDOVER_UNVERIFIED');
    }
    return true;
  }
  async function scanCustomVersionsDirectory(versionsDir: string) {
    for (const versionName of (await readdir(versionsDir)).sort()) {
      const versionPath = reading = join(versionsDir, versionName);
      const versionStat = await lstat(versionPath, { bigint: true });
      if (isFinderFile(versionName, versionStat)) continue;
      if (versionStat.isFile()) {
        if (versionStat.nlink !== 1n) throw new AdmissionError('HANDOVER_UNVERIFIED');
        include(versionPath, versionStat);
        continue;
      }
      if (!versionStat.isDirectory() || await realpath(versionPath) !== versionPath) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      include(versionPath, versionStat);
      for (const entryName of (await readdir(versionPath)).sort()) {
        const entryPath = reading = join(versionPath, entryName);
        const entryStat = await lstat(entryPath, { bigint: true });
        if (isFinderFile(entryName, entryStat)) continue;
        if (entryStat.isFile()) {
          if (entryStat.nlink !== 1n) throw new AdmissionError('HANDOVER_UNVERIFIED');
          include(entryPath, entryStat);
          continue;
        }
        if (!entryStat.isDirectory() || await realpath(entryPath) !== entryPath) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        include(entryPath, entryStat);
        if (entryName !== 'runtime') {
          await visit(entryPath);
        }
      }
    }
  }
  let turnStarted = performance.now();
  const special = [logs, clients, customVersions, proxyHelper, ...managedDaemonDirs];
  const isSpecial = (folder: string) => special.some(path => folder === path || folder.startsWith(path + sep));
  async function visitFolder(folder: string) {
    if (!pool || isSpecial(folder)) return visit(folder);
    for (const part of await pool.scan(folder)) {
      if (part instanceof Uint8Array) hash.update(part);
      else if ('folder' in part) await visitFolder(part.folder);
      else await visit(part.directory, [part.name]);
    }
  }
  async function visit(directory: string, only?: string[]) {
    const names = new Set(only ?? readdirSync(directory).sort());
    if (pool && directory === root) for (const name of names) {
      const path = join(root, name);
      if (path !== fencedRegistry && !isSpecial(path) && lstatSync(path, { bigint: true, throwIfNoEntry: false })?.isDirectory()) void pool.scan(path);
    }
    const recoveryFileName = directory === desktopServiceStateDir
      ? await authorizedRecoveryFileName(root, desktopServiceDir)
      : null;
    for (const name of names) {
      if (--limit < 0) throw TOO_MANY_ENTRIES;
      if (performance.now() - turnStarted >= MAX_BLOCKING_MS) {
        await nextTurn();
        turnStarted = performance.now();
      }
      const path = reading = join(directory, name);
      if (path === fencedRegistry && directory === root && name === '.dev-instances') continue;
      if (hostOwned && isUserFile(root, path)) continue;
      if (directory === root && (name === WRITER_ADMISSION_LEDGER_FILE || name === WRITER_ADMISSION_LEDGER_FILE + '-journal' ||
          name === WRITER_ADMISSION_MARKER_FILE || /^\.writer-admission\.adopted\.json\.\d+-[0-9a-f]{16}\.tmp$/.test(name) ||
          name === 'handover-reboot.sqlite' || name === 'handover-reboot.sqlite-journal' ||
          /^Singleton(?:Lock|Cookie|Socket)$/.test(name) ||
          isDeviceAccessFenceArtifactName(name) ||
          /^cindy-.+\.db\.migration-runtime\.json$/.test(name))) continue;
      if (directory === logs && MAIN_LOG_RESERVE.test(name)) {
        const reserve = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (reserve && (!reserve.isFile() || reserve.nlink !== 1n)) throw new AdmissionError('HANDOVER_UNVERIFIED');
        continue;
      }
      const stat = lstatSync(path, { bigint: true });
      if (isFinderFile(name, stat)) continue;
      if (path === proxyHelper || (hostOwned && path === desktopServiceDir)) {
        if (!stat.isDirectory() || await realpath(path) !== path) throw new AdmissionError('HANDOVER_UNVERIFIED');
        continue;
      }
      if (directory === clients && await skipClientRegistration(path, name, stat)) continue;
      if (directory === logs && name === 'current.log') {
        if (!stat.isSymbolicLink()) throw new AdmissionError('HANDOVER_UNVERIFIED');
        const target = await readlink(path);
        if (!target.startsWith('main-') || !isReleasedDailyLog(target, today)) throw new AdmissionError('HANDOVER_UNVERIFIED');
        const file = await lstat(join(logs, target), { bigint: true });
        if (!file.isFile() || file.nlink !== 1n) throw new AdmissionError('HANDOVER_UNVERIFIED');
        continue;
      }
      if (directory === logs && (isReleasedDailyLog(name, today) || /^(?:maker|cc-proxy|cc-debug)\.log(?:\.1)?$/.test(name))) {
        if (!stat.isFile() || stat.nlink !== 1n) throw new AdmissionError('HANDOVER_UNVERIFIED');
        continue;
      }
      if (directory === customVersions && name === 'versions') {
        if (!stat.isDirectory() || await realpath(path) !== path) throw new AdmissionError('HANDOVER_UNVERIFIED');
        include(path, stat);
        await scanCustomVersionsDirectory(path);
        continue;
      }
      if (directory === customVersions && name === 'selected.json') {
        if (!stat.isFile() || stat.nlink !== 1n) throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      if (directory === customVersions && stat.isFile() && stat.nlink !== 1n)
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      if (directory === customVersionLaunches && /^[a-f0-9-]{36}\.json$/i.test(name)) {
        if (!stat.isFile() || stat.nlink !== 1n) throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      if (managedDaemonDirs.has(directory) && MANAGED_REMOTE_DAEMON_LINKS.has(name)) {
        const linkTarget = await verifyManagedRemoteDaemonLink(directory, path, stat);
        include(path, stat);
        hash.update(JSON.stringify(['managed-remote-daemon-link', path, linkTarget]));
        continue;
      }
      if (daemonRuntimeFiles.has(path) || daemonTokens.has(path)) {
        if (!stat.isFile() || stat.nlink !== 1n) throw new AdmissionError('HANDOVER_UNVERIFIED');
        if (daemonTokens.has(path)) {
          hash.update(JSON.stringify([path, 'daemon-token', ...[stat.mode, stat.size].map(String)]));
        }
        continue;
      }
      if (recoveryFileName !== null && name === recoveryFileName) {
        if (!stat.isFile() || stat.nlink !== 1n) throw new AdmissionError('HANDOVER_UNVERIFIED');
        hash.update(JSON.stringify([path, 'recovery-file', ...[stat.mode, stat.size].map(String)]));
        continue;
      }
      const managedTarget = path !== logs && stat.isSymbolicLink() ? await managedLinks.verify(path, stat) : null;
      if (managedTarget !== null) {
        include(path, stat);
        hash.update(JSON.stringify(['managed-skill-link', path, managedTarget]));
        continue;
      }
      const managedCodexTarget = path !== logs && stat.isSymbolicLink() ? await managedCodexLinks.verify(path, stat) : null;
      if (managedCodexTarget !== null) {
        include(path, stat);
        hash.update(JSON.stringify(['managed-codex-link', path, managedCodexTarget]));
        continue;
      }
      const linkKind = stat.isSymbolicLink() ? profileLinkKind(root, path) : null;
      if (linkKind) {
        const target = await readProfileLink(root, path, stat, linkKind);
        include(path, stat);
        hash.update(JSON.stringify([linkKind + '-link', path, target]));
        continue;
      }
      if ((path === logs && !stat.isDirectory()) || (!stat.isDirectory() && !stat.isFile())) throw new AdmissionError('HANDOVER_UNVERIFIED');
      if (directory === root && stat.isFile() && stat.nlink === 1n) {
        const databaseName = name.replace(/-(?:journal|wal|shm)$/, '');
        if (isHostLeaseDatabaseName(databaseName) && (name === databaseName || names.has(databaseName))) {
          const databasePath = join(root, databaseName);
          const databaseStat = name === databaseName ? stat : await lstat(databasePath, { bigint: true });
          if (knownHostLeaseFileState(databasePath, databaseStat) === 'held') continue;
        }
      }
      if (path === sidebar || path === versionPending) {
        if (!stat.isFile() || stat.nlink !== 1n) throw new AdmissionError('HANDOVER_UNVERIFIED');
        continue;
      }
      if (directory === root && /^cindy-.+\.db-(?:wal|journal)$/.test(name) && stat.isFile() && stat.size === 0n) continue;
      if (original && directory === root && /^cindy-.+\.db$/.test(name) && !names.has(name + '-shm') && lockedWalIndex?.(path))
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      const dbShift = original && directory === root && /^cindy-.+\.db$/.test(name)
        ? lockedWalIndex?.dbCtimeShift?.(path)
        : undefined;
      const effectiveStat = dbShift && sameLockedDbStat(stat, dbShift.after) ? dbShift.before : stat;
      const encoded = encodeFields(path, effectiveStat);
      if (directory === root && /^cindy-.+\.db-shm$/.test(name) && stat.isFile()) {
        const locked = original && lockedWalIndex?.(path.slice(0, -4));
        if (original && locked) {
          if (stat.nlink !== 1n || stat.dev !== locked.after.dev || stat.ino !== locked.after.ino ||
              stat.birthtimeNs !== locked.after.birthtimeNs) throw new AdmissionError('HANDOVER_UNVERIFIED');
          const before = original.get(path);
          if (before !== (locked.before && encodeFields(path, locked.before))) throw new AdmissionError('WRITER_RESTART_REQUIRED', 'recheck-shm');
          if (before !== undefined) hash.update(before);
          continue;
        }
        if (stat.nlink === 1n) shm.set(path, encoded);
      }
      include(path, effectiveStat, encoded);
      if (stat.isDirectory()) {
        if (realpathSync.native(path) !== path) throw new AdmissionError('HANDOVER_UNVERIFIED');
        await visitFolder(path);
      }
    }
  }
  try {
    await visit(root);
  } catch (error) {
    rememberRefusedPath(error, reading);
    throw error;
  }
  await nextTurn();
  const threaded = pool?.changedAt() ?? 0n;
  return { fingerprint: hash.digest('hex'), shm, changedAt: threaded > changedAt ? threaded : changedAt };
}

export async function prepareRetirementCutover(input: {
  target: string;
  source?: string;
  barrier: RetirementBarrier;
  witness: RebootWitnessStore;
  readBoot?: () => Promise<WriterBoot>;
  cleanRestart?: (fingerprint: string) => boolean | Promise<boolean>;
  bootStartedAt?: bigint;
}): Promise<ProfileCutover & { rememberShutdown(before?: Promise<unknown>): Promise<string> }> {
  const { barrier, witness } = input;
  barrier.assertCurrent();
  const root = await realpath(input.target);
  const source = input.source && await realpath(input.source);
  const identity = async () => createHash('sha256').update(JSON.stringify([
    await directoryIdentity(root), source ? await directoryIdentity(source) : null,
  ])).digest('hex');
  const fingerprintProfile = async (hostOwned: boolean) =>
    source ? writerStateFingerprint(source) : (await scanSharedProfile(root, hostOwned)).fingerprint;
  const verified = new WeakMap<LockedWalIndex, Awaited<ReturnType<typeof scanSharedProfile>>>();
  const scope = await identity();
  const boot = await (input.readBoot ?? localWriterBoot)();
  if (!boot.machine || !boot.boot) throw new AdmissionError('HANDOVER_UNVERIFIED');
  barrier.assertCurrent();
  const previous = witness.read();
  if (previous && (previous.scope !== scope || previous.machine !== boot.machine)) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const openedBeforeRestart = () => {
    const opened = witness.opened?.();
    return opened?.scope === scope && opened.machine === boot.machine && opened.boot !== boot.boot;
  };
  let sealed = false;
  let finalScanDue = false;
  const assertUnsealed = () => {
    barrier.assertCurrent();
    if (sealed) throw new AdmissionError('HANDOVER_UNVERIFIED');
  };
  return {
    target: root, importSource: source, assertCurrent: () => barrier.assertCurrent(),
    prepareProfile: process.platform === 'linux' && source
      ? target => importLinuxProfileOnce(source, target, () => barrier.assertCurrent()) : undefined,
    async verifyRetirement(profile, lockedWalIndex, hostOwned = false) {
      assertUnsealed();
      if (profile !== root || await identity() !== scope) throw new AdmissionError('HANDOVER_UNVERIFIED');
      const observed = await barrier.observedTreeExited();
      const inventory = await barrier.writers(source || root);
      const record = witness.read();
      const newBoot = record?.scope === scope && record.machine === boot.machine && record.boot !== boot.boot;
      const original = lockedWalIndex && verified.get(lockedWalIndex);
      const scan = () => scanSharedProfile(root, hostOwned, undefined, original?.shm, lockedWalIndex);
      const shared = source ? undefined : hostOwned && original ? original : await scan();
      const fingerprint = shared?.fingerprint ?? await fingerprintProfile(hostOwned);
      if (original && original.fingerprint !== fingerprint) throw new AdmissionError('WRITER_RESTART_REQUIRED', 'recheck-fingerprint');
      const cleanRestart = await input.cleanRestart?.(fingerprint) === true;
      const changed = newBoot && record.fingerprint !== fingerprint;
      const untouched = (changed || !newBoot) && !cleanRestart && hostOwned && openedBeforeRestart() &&
        shared !== undefined && input.bootStartedAt !== undefined && shared.changedAt < input.bootStartedAt;
      const restarted = newBoot || untouched;
      const rememberForRestart = () => {
        barrier.assertCurrent();
        if (!original) witness.remember({ scope, ...boot, fingerprint });
      };
      if (!inventory.complete || inventory.pids.length || (!untouched && (changed || (!observed && !newBoot && !cleanRestart)))) {
        rememberForRestart();
        if (inventory.pids.length) throw new AdmissionError('WRITER_STILL_RUNNING');
        const reason: AdmissionRestartReason = !inventory.complete
          ? 'inventory-incomplete'
          : changed
            ? 'fingerprint-changed'
            : 'witness-missing-or-same-boot';
        throw new AdmissionError('WRITER_RESTART_REQUIRED', reason);
      }
      if (restarted && !observed) {
        try { await barrier.assertRebootWindowCovered(source || root, boot); }
        catch (error) {
          if (untouched) rememberForRestart();
          throw error;
        }
      }
      const states = await barrier.transports(source || root);
      if (restarted || cleanRestart) {
        finalScanDue = !!shared && hostOwned && !!lockedWalIndex && !original;
        if (!finalScanDue && (shared ? (await scan()).fingerprint : await fingerprintProfile(hostOwned)) !== fingerprint)
          throw new AdmissionError('WRITER_RESTART_REQUIRED', 'recheck-fingerprint');
      }
      barrier.assertCurrent();
      if (Object.values(states).some(state => state === 'active')) throw new AdmissionError('WRITER_STILL_RUNNING');
      if (![states.telegram, states.discord, states.feishu].every(state => state === 'closed' || state === 'unused'))
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      if (shared && lockedWalIndex && !original && (restarted || cleanRestart)) verified.set(lockedWalIndex, shared);
      return { profile, inventory: 'complete', writerPids: inventory.pids, ...states };
    },
    async rememberRestartWitness(hostOwned = false) {
      assertUnsealed();
      if (await identity() !== scope) throw new AdmissionError('HANDOVER_UNVERIFIED');
      const fingerprint = await fingerprintProfile(hostOwned);
      assertUnsealed();
      witness.remember({ scope, ...boot, fingerprint });
    },
    async rememberShutdown(before) {
      barrier.assertCurrent();
      if (!sealed || await identity() !== scope) throw new AdmissionError('HANDOVER_UNVERIFIED');
      const [fingerprint] = await Promise.all([fingerprintProfile(true), before]);
      barrier.assertCurrent();
      witness.remember({ scope, ...boot, fingerprint });
      return fingerprint;
    },
    sealRetirement() {
      assertUnsealed();
      if (finalScanDue) throw new AdmissionError('HANDOVER_UNVERIFIED');
      witness.consume({ scope, ...boot });
      sealed = true;
    },
  };
}
