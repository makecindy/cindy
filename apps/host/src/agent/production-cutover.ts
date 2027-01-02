import { admitRetiredPluginWriter } from './m7/pluginTaskRetirementCore.js';
import Database from 'better-sqlite3';
import { retiredWriterPath, sharedRetirementBinder } from '../../../desktop/src/main/sharedTaskRetirementProofCore.js';
import { execFile as run } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { captureWindowsStartup, openWindowsCutover, type WindowsCutoverPorts } from './windows-production-cutover.js';
import { discoverLinuxCutover, openLinuxCutover } from './linux-production-cutover.js';
import { openRebootWitness } from './reboot-witness.js';
import { localWriterBoot, prepareRetirementCutover } from './retirement-coordinator.js';
import { createDesktopScanner } from './profile-coexistence.js';
import { admitHostProfile } from './handover-admission.js';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, readdirSync, realpathSync, unlinkSync, watch, type BigIntStats } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { isSqliteLockContention } from '@cindy/maker-core/runtime-owner-lock';
import { createServer } from 'node:http';
import {
  CLIENT_REGISTRY_DIRECTORY, cutoverScope, cutoverSocket, cutoverProof, proofMatches, hasCutoverWitness, recordedCutoverScope,
  recordedFileIdentity, retirementFileIdentity,
  type CutoverEndpoint,
} from '../../../desktop/src/main/host-cutover-launch.js';
import { cutoverProofV2, parseCutoverReleaseIdentity } from '../../../desktop/src/main/hostReleaseIdentityCore.js';
import { settleLocalProfileMigrationLock } from '../../../desktop/src/main/localProfileDataMigration.js';
import { buildRemoteDaemonPaths } from '../../../remote-daemon/src/paths.js';
import { inspectJob, macSupervisorExecutable } from '../../../remote-daemon/src/service/macStandby.js';
import { buildPlatformServiceSpec } from '../../../remote-daemon/src/service/platformService.js';
import { hostPackagedReleaseIdentity } from '../runtime-layout.mjs';
import { knownHostLeaseFileState, type HostRuntimeLease } from '../runtime-lock.js';
import { acquireDesktopStartupBarrier, type StartupBarrier } from './platform-startup-barrier.js';
import { profileLoss, type ProfileLossPlace } from './profile-loss.js';
import { keepWatching, type WatchRecovery } from './lasting-watch.js';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';

async function acquireClientBarrier(profile: string): Promise<StartupBarrier | undefined> {
  if (process.platform === 'darwin' || process.platform === 'win32') return acquireDesktopStartupBarrier(profile);
}

const registrationLock = BRAND_IDENTITY.dbFilePrefix + '-local-v1.local-profile-migration.json.mutation-lock.sqlite';
const registrationNames = [registrationLock, registrationLock + '-journal', registrationLock + '-wal', registrationLock + '-shm', '.dev-instances'];

const REGISTRATION_ROW = 0;

function registrationStamp(profile: string) {
  return registrationNames.map(name => {
    const entry = lstatSync(join(profile, name), { bigint: true, throwIfNoEntry: false });
    if (!entry) return '-';
    if (name === '.dev-instances' ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1n)
      throw new AdmissionError('HANDOVER_UNVERIFIED');
    return [entry.dev, entry.ino, entry.size, entry.ctimeNs, entry.mtimeNs].join('/');
  }).join('|');
}

function sameLock(before: string, after: string) {
  const content = (row: string) => { const [dev, ino, size, , mtime] = row.split('/'); return [dev, ino, size, mtime].join('/'); };
  return before === '-' ? after.split('/')[2] === '0' : content(before) === content(after);
}

function takeRegistrationLock(profile: string) {
  const entry = lstatSync(join(profile, registrationLock), { bigint: true, throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1n)) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const status = settleLocalProfileMigrationLock(profile, BRAND_IDENTITY.dbFilePrefix);
  if (status === 'busy') throw new AdmissionError('WRITER_STILL_RUNNING');
  if (status !== 'acquired') throw new AdmissionError('HANDOVER_UNVERIFIED');
}

function waitUntilWatching(profile: string) {
  watch(profile, { persistent: false }, () => {}).close();
}

async function clearLeftoverJournal(profile: string) {
  const leftovers = registrationNames.slice(1, 4);
  const inode = (name: string) => lstatSync(join(profile, name), { bigint: true, throwIfNoEntry: false })?.ino;
  const present = () => leftovers.filter(name => inode(name) !== undefined);
  const found = present().length;
  if (!found) return;
  const registration = () => { const [lock, , , , desktops] = registrationStamp(profile).split('|'); return { lock, desktops }; };
  const initial = registration();
  const kept = new Map(readdirSync(profile).map(name => [name, inode(name)]));
  let touched = false, report = () => {};
  const watcher = watch(profile, { persistent: false }, (_, name) => {
    try {
      if (name != null && leftovers.includes(name)) report();
      else if (name == null || name !== registrationLock && (!kept.has(name) || kept.get(name) !== inode(name))) touched = true;
    } catch { touched = true; }
  });
  try {
    watcher.on('error', () => { touched = true; });
    waitUntilWatching(profile);
    const before = lstatSync(profile, { bigint: true });
    takeRegistrationLock(profile);
    const after = lstatSync(profile, { bigint: true });
    if (present().length === found) return;
    await new Promise<void>(resolve => {
      let quiet: NodeJS.Timeout | undefined;
      const finish = () => { report = () => {}; clearTimeout(limit); clearTimeout(quiet); resolve(); };
      const limit = setTimeout(() => { touched = true; finish(); }, 5_000);
      report = () => { clearTimeout(quiet); quiet = setTimeout(finish, 1_000); };
    });
    const settled = registration();
    const undisturbed = !touched && settled.desktops === initial.desktops && sameLock(initial.lock, settled.lock)
      && lstatSync(profile, { bigint: true }).ctimeNs === after.ctimeNs;
    return undisturbed ? { before, after } : undefined;
  } finally { watcher.close(); }
}

export function monitorOriginalRegistration(profile: string, recovery?: WatchRecovery) {
  const names = registrationNames;
  const scope = cutoverScope(profile);
  const lifetime = new AbortController();
  const lose = (place: ProfileLossPlace, detail?: unknown) => lifetime.abort(profileLoss('WRITER_STILL_RUNNING', place, detail));
  const stamp = () => registrationStamp(profile);
  let initial = stamp();
  const intact = () => {
    try { if (scope !== cutoverScope(profile) || initial !== stamp()) lose('registration-stamp'); }
    catch (error) { lose('registration-stamp', error); }
    return !lifetime.signal.aborted;
  };
  const changed = (name: string) => {
    if (name === registrationLock) intact();
    else if (names.includes(name)) lose('registration-change', name);
  };
  let recheck: NodeJS.Timeout | undefined;
  const unlisted = () => {
    if (!intact()) return;
    clearTimeout(recheck);
    recheck = setTimeout(intact, 1_000).unref();
  };
  const close = () => { clearTimeout(recheck); watches.close(); };
  const watches = keepWatching({
    open(track) {
      track(watch(profile, { persistent: false }, (_, name) => {
        if (name != null) changed(name.split(/[\\/]/, 1)[0]);
        else if (process.platform === 'win32') unlisted();
        else if (watches.recovering()) intact();
        else lose('registration-change', 'unnamed');
      }));
      for (const name of names) {
        const file = join(profile, name);
        if (lstatSync(file, { bigint: true, throwIfNoEntry: false }))
          track(watch(file, { persistent: false }, () => changed(name)));
      }
    },
    intact,
    giveUp: error => lose('registration-watch', error),
  }, recovery);
  try {
    if (initial !== stamp()) throw new AdmissionError('WRITER_STILL_RUNNING');
    return {
      signal: lifetime.signal,
      get initial() { return initial; },
      assertCurrent() {
        intact();
        lifetime.signal.throwIfAborted();
      },
      settleLock() {
        intact();
        lifetime.signal.throwIfAborted();
        takeRegistrationLock(profile);
        const settled = stamp();
        const [lock, ...others] = initial.split('|');
        const [settledLock, ...settledOthers] = settled.split('|');
        if (sameLock(lock, settledLock) && settledOthers.join('|') === others.join('|')) initial = settled;
        else lose('registration-stamp');
        lifetime.signal.throwIfAborted();
      },
      close,
    };
  } catch (error) { close(); throw error; }
}

export async function listenForCutoverClient(lease: AdmissionLease, endpoint: CutoverEndpoint, token: string,
  acquireBarrier = acquireClientBarrier, onLost?: (reason: unknown) => void) {
  return listenForProfileClient(lease, endpoint, token, acquireBarrier, onLost);
}

export function listenForServiceClient(profile: string, service: HostRuntimeLease, endpoint: CutoverEndpoint,
  token: string, onLost: (reason: unknown) => void) {
  if (!parseCutoverReleaseIdentity(endpoint)?.region || service.lockPath !== join(profile, 'cindy-host-service.lock.db'))
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  const assertCurrent = () => {
    const stamp = lstatSync(service.lockPath, { bigint: true });
    if (knownHostLeaseFileState(service.lockPath, stamp) !== 'held') throw new AdmissionError('HANDOVER_UNVERIFIED');
  };
  return listenForProfileClient({ profile, assertCurrent }, endpoint, token, async () => undefined, onLost);
}

async function listenForProfileClient(lease: Pick<AdmissionLease, 'profile' | 'assertCurrent'>,
  endpoint: CutoverEndpoint, token: string, acquireBarrier: typeof acquireClientBarrier, onLost?: (reason: unknown) => void) {
  lease.assertCurrent();
  const scope = cutoverScope(lease.profile);
  const socket = cutoverSocket(scope, endpoint.instanceId);
  const boundRelease = parseCutoverReleaseIdentity(endpoint);
  const hasPartialRelease = !boundRelease && (
    endpoint.version !== undefined || endpoint.commit !== undefined || endpoint.region !== undefined
  );
  if (hasPartialRelease) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const barrier = await acquireBarrier(lease.profile);
  let registration: ReturnType<typeof monitorOriginalRegistration> | undefined;
  try {
    if (barrier) {
      await clearLeftoverJournal(lease.profile);
      if (process.platform === 'linux' || !lstatSync(join(lease.profile, registrationLock), { bigint: true, throwIfNoEntry: false }))
        takeRegistrationLock(lease.profile);
      registration = monitorOriginalRegistration(lease.profile);
    }
  } catch (error) { await barrier?.release(); throw error; }
  const signal = barrier && registration && AbortSignal.any([barrier.signal, registration.signal]);
  const assertCurrent = () => {
    signal?.throwIfAborted();
    registration?.assertCurrent();
    lease.assertCurrent();
    barrier?.assertCurrent();
  };
  const server = createServer({ maxHeaderSize: 2048, headersTimeout: 3000, requestTimeout: 3000 }, (req, res) => {
    const nonce = req.headers['x-cindy-challenge'];
    try {
      const protocolVersion = req.headers['x-cindy-cutover-version'];
      if (req.method !== 'POST' || req.url !== '/' || typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce)) {
        res.writeHead(403).end();
        return;
      }
      if (boundRelease) {
        if (protocolVersion !== '2'
            || !proofMatches(req.headers['x-cindy-proof'], cutoverProofV2(token, 'client', scope, endpoint, boundRelease, nonce))) {
          res.writeHead(403).end();
          return;
        }
        assertCurrent();
        if (scope !== cutoverScope(lease.profile)) throw new Error('profile changed');
        res.writeHead(204, {
          'x-cindy-cutover-version': '2',
          'x-cindy-proof': cutoverProofV2(token, 'host', scope, endpoint, boundRelease, nonce),
        }).end();
        return;
      }
      if (protocolVersion !== undefined
          || !proofMatches(req.headers['x-cindy-proof'], cutoverProof(token, 'client', scope, endpoint, nonce))) {
        res.writeHead(403).end();
        return;
      }
      assertCurrent();
      if (scope !== cutoverScope(lease.profile)) throw new Error('profile changed');
      res.writeHead(204, { 'x-cindy-proof': cutoverProof(token, 'host', scope, endpoint, nonce) }).end();
    } catch { res.writeHead(409).end(); }
  });
  let closing: Promise<void> | undefined;
  const release = () => {
    if (closing) return closing;
    signal?.removeEventListener('abort', lost);
    registration?.close();
    server.close();
    server.closeAllConnections();
    closing = barrier?.release() ?? Promise.resolve();
    return closing;
  };
  const lost = () => {
    void release().catch(() => {});
    onLost?.(signal?.reason);
  };
  signal?.addEventListener('abort', lost, { once: true });
  try {
    assertCurrent();
    const ready = once(server, 'listening', { signal });
    server.listen(socket);
    await ready;
    if (process.platform !== 'win32') chmodSync(socket, 0o600);
    assertCurrent();
    return release;
  } catch (error) { await release(); throw error; }
}

const HANDOVER_SQLITE_BUSY_TIMEOUT_MS = 2_000;
const SHUTDOWN_SQLITE_BUSY_TIMEOUT_MS = 300;

function runCutoverSqlite<T>(action: () => T): T {
  try { return action(); }
  catch (error) {
    if (isSqliteLockContention(error)) throw new AdmissionError('WRITER_STILL_RUNNING');
    throw error;
  }
}

function readDesktopRetirement(profile: string, busyTimeoutMs = HANDOVER_SQLITE_BUSY_TIMEOUT_MS) {
  const file = join(profile, 'handover-reboot.sqlite');
  const links = lstatSync(file, { bigint: true }).nlink;
  if (links !== 1n && links !== 2n) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const identity = retirementFileIdentity(file, links);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: busyTimeoutMs });
    db.exec('PRAGMA trusted_schema=OFF');
    const rows = db.prepare('SELECT * FROM transport_close').all();
    const row = rows[0];
    if (rows.length !== 1 || row.scope !== recordedCutoverScope(profile) || row.identity !== recordedFileIdentity(file, links) ||
        identity !== retirementFileIdentity(file, links) || typeof row.id !== 'string' || !/^[a-f0-9]{48}$/.test(row.id) ||
        typeof row.boot !== 'string' || !row.boot || typeof row.owner !== 'string' || !row.owner ||
        !Number.isSafeInteger(row.generation)) throw new AdmissionError('HANDOVER_UNVERIFIED');
    const unpublished = links === 2n ? join(profile, '.handover-' + row.id) : undefined;
    if (unpublished && retirementFileIdentity(unpublished, 2n) !== identity) throw new AdmissionError('HANDOVER_UNVERIFIED');
    return { unpublished, id: row.id, boot: row.boot, identity, owner: row.owner, generation: Number(row.generation), shared: row.shared };
  } catch (error) {
    if (isSqliteLockContention(error)) throw new AdmissionError('WRITER_STILL_RUNNING');
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  } finally { db?.close(); }
}

const execFile = promisify(run);

type RunLaunchctl = (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
const runLaunchctl: RunLaunchctl = (_, args) => execFile('/bin/launchctl', args, { timeout: 4000, env: { LC_ALL: 'C' } });

type RunPs = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; env: Record<string, string> },
) => Promise<{ stdout: string; childPid?: number }>;
const runPs: RunPs = (file, args, options) => {
  const query = execFile(file, args, options);
  return query.then(output => ({ stdout: output.stdout, childPid: query.child.pid }));
};

type ProcessRow = { parent: number; identity: string; stable: boolean; launched: boolean } & ReturnType<typeof classifyProgram>;
type ProcessTable = Map<number, ProcessRow>;
type UserProcessTableOptions = {
  runPs?: RunPs;
  known?: ReadonlyMap<number, Pick<ProcessRow, 'identity' | 'stable' | 'launched'>>;
  skipStableServices?: boolean;
};

let cachedHomeDir: string | undefined;
function resolveHomeDir() {
  try {
    const resolved = os.homedir();
    if (resolved) cachedHomeDir = resolved;
    return resolved;
  } catch {
    return cachedHomeDir;
  }
}

function remoteService(directory: string) {
  const paths = buildRemoteDaemonPaths(join(directory, 'remote-desktop-service'), 'darwin');
  return { paths, executable: macSupervisorExecutable(paths) };
}

async function launchedRemoteService(directory: string, runCommand: RunLaunchctl) {
  const { paths, executable } = remoteService(directory);
  const homeDir = resolveHomeDir();
  if (!homeDir) return;
  try { if (realpathSync.native(executable) !== executable) return; } catch { return; }
  for (const brandSlug of ['cindy', 'cindycn']) {
    const spec = buildPlatformServiceSpec({ platform: 'darwin', homeDir, daemonRoot: paths.root,
      nodeExecutable: join(paths.stateDir, 'node'), macSupervisorExecutable: executable, brandSlug });
    const job = await inspectJob({ domain: `gui/${process.getuid!()}`, spec, executable, version: null, runCommand }).catch(() => undefined);
    if (job?.state === 'running') return job.pid;
  }
}

function classifyProgram(file: string, directory: string) {
  const app = /^(.+?\.app)\/Contents\//i.exec(file)?.[1];
  const contains = (name: string) => !!app && existsSync(join(app, 'Contents', name));
  const stockElectron = contains('Resources/default_app.asar');
  const desktop = /(?:^|\/)(?:Cindy(?:\.app\/|$)|Electron\.app\/)/i.test(file) ||
    (/(?:^|\/)Electron$/i.test(file) && (!app || stockElectron || !contains('Info.plist')));
  const services = remoteService(directory).paths.root + '/';
  let remote = false;
  if (file.startsWith(services)) try { remote = realpathSync.native(file).startsWith(services); } catch {}
  const cindy = desktop || (!remote && (stockElectron || /(?:^|\/)Cindy[^/]*(?:\.app\/|$)/i.test(file) ||
    file.toLowerCase().startsWith(directory.toLowerCase() + '/') || contains('MacOS/Cindy') || contains('MacOS/CindyDev')));
  return { desktop, cindy, remote };
}

export async function userProcessTable(
  profile: string,
  launchctl = runLaunchctl,
  options?: UserProcessTableOptions,
): Promise<ProcessTable> {
  const directory = realpathSync.native(profile);
  const { executable } = remoteService(directory);
  const selfUid = process.getuid?.();
  if (selfUid === undefined) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const sampledAt = Date.now();
  const output = await (options?.runPs ?? runPs)('/bin/ps', ['-Ax', '-o', 'uid=,pid=,ppid=,lstart=,comm='], {
    timeout: 4000, maxBuffer: 4 * 1024 * 1024, env: { LC_ALL: 'C', TZ: 'UTC0' },
  });
  const rows: ProcessTable = new Map();
  const services: number[] = [];
  for (const line of output.stdout.trimEnd().split('\n')) {
    const owner = /^\s*(-?\d+)(?:\s|$)/.exec(line);
    if (!owner) throw new AdmissionError('HANDOVER_UNVERIFIED');
    if (Number(owner[1]) !== selfUid) continue;
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+)$/.exec(line);
    if (!match) throw new AdmissionError('HANDOVER_UNVERIFIED');
    const pid = Number(match[2]);
    if (pid !== output.childPid) {
      rows.set(pid, { parent: Number(match[3]), identity: createHash('sha256').update(match[4] + '/' + match[5]).digest('hex'),
        ...classifyProgram(match[5], directory), launched: false, stable: Date.parse(match[4] + ' GMT') + 1000 < sampledAt });
      if (match[5] === executable && Number(match[3]) === 1) services.push(pid);
    }
  }
  if (!rows.has(process.pid)) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const unverifiedServices: number[] = [];
  for (const pid of services) {
    const row = rows.get(pid)!;
    const prior = options?.known?.get(pid);
    if (prior?.launched && prior.identity === row.identity) {
      row.launched = true;
      continue;
    }
    if ((prior?.stable && prior.identity === row.identity) || (options?.skipStableServices && row.stable)) continue;
    unverifiedServices.push(pid);
  }
  if (unverifiedServices.length) {
    const pid = await launchedRemoteService(directory, launchctl);
    if (pid && unverifiedServices.includes(pid)) rows.get(pid)!.launched = true;
  }
  return rows;
}

type WindowsGate = { enabled: true; ports?: WindowsCutoverPorts };
type Startup = Awaited<ReturnType<typeof captureDefaultStartup>> | { windows: Awaited<ReturnType<typeof captureWindowsStartup>> };

export function captureCutoverStartup(profile: string, requested?: boolean): ReturnType<typeof captureDefaultStartup>;
export function captureCutoverStartup(profile: string, requested: boolean, windows: WindowsGate): Promise<Startup>;
export async function captureCutoverStartup(profile: string, requested = false, windows?: WindowsGate): Promise<Startup> {
  if (windows?.enabled === true && (process.platform === 'win32' || windows.ports)) {
    if (!hasCutoverWitness(profile)) {
      if (requested) throw new AdmissionError('HANDOVER_UNVERIFIED');
      return;
    }
    try {
      const startup = await captureWindowsStartup(profile, windows.ports);
      await clearLeftoverJournal(profile);
      return { windows: startup };
    } catch (error) { throw error instanceof AdmissionError ? error : new AdmissionError('HANDOVER_UNVERIFIED'); }
  }
  return captureDefaultStartup(profile, requested);
}

const macBoot = {
  startupDisk: () => lstatSync('/System/Volumes/Data', { bigint: true }).dev,
  launchdStarted: async () => (await execFile('/bin/ps', ['-p', '1', '-o', 'lstart='],
    { timeout: 4000, env: { LC_ALL: 'C', TZ: 'UTC0' } })).stdout,
};

export async function quietProfileBootTime(profile: Pick<BigIntStats, 'dev' | 'ctimeNs'>, kernelStarted: bigint, mac = macBoot) {
  try {
    if (mac.startupDisk() !== profile.dev) return;
    const launchdStarted = BigInt(Date.parse((await mac.launchdStarted()).trim() + ' GMT')) * 1_000_000n;
    const started = launchdStarted < kernelStarted ? launchdStarted : kernelStarted;
    return profile.ctimeNs < started ? started : undefined;
  } catch { return; }
}

async function captureDefaultStartup(profile: string, requested: boolean) {
  if (process.platform === 'linux') {
    const linux = discoverLinuxCutover(profile, requested);
    return linux && { linux };
  }
  if (!hasCutoverWitness(profile)) {
    if (requested) throw new AdmissionError('HANDOVER_UNVERIFIED');
    return;
  }
  if (process.platform !== 'darwin') throw new AdmissionError('HANDOVER_UNVERIFIED');
  const retired = readDesktopRetirement(profile);
  const cleared = await clearLeftoverJournal(profile);
  const registered = registrationStamp(profile);
  const boot = await localWriterBoot();
  resolveHomeDir();
  const before = await userProcessTable(profile);
  const scope = cutoverScope(profile);
  const current = lstatSync(profile, { bigint: true });
  const stamp = cleared?.after.ctimeNs === current.ctimeNs ? cleared.before : current;
  const started = await execFile('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { timeout: 4000, env: { LC_ALL: 'C' } });
  const match = /\bsec\s*=\s*(\d+)\s*,/.exec(started.stdout);
  if (!match || !stamp.isDirectory()) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const kernelStarted = BigInt(match[1]) * 1_000_000_000n;
  const quietSinceBoot = stamp.ctimeNs < kernelStarted;
  const bootStartedAt = await quietProfileBootTime(stamp, kernelStarted);
  return { scope, before, boot, retired, registered, quietSinceBoot, revision: String(stamp.ctimeNs),
    ...(bootStartedAt === undefined ? {} : { bootStartedAt }) };
}

export async function openProductionCutover(profile: string, snapshot: Awaited<ReturnType<typeof captureCutoverStartup>>,
  acquire = acquireDesktopStartupBarrier,
  inventory: (options?: Pick<UserProcessTableOptions, 'known' | 'skipStableServices'>) => Promise<ProcessTable> = options =>
    userProcessTable(profile, runLaunchctl, options)) {
  if (!snapshot || 'linux' in snapshot) return;
  if ('windows' in snapshot) return openWindowsCutover(profile, snapshot.windows, monitorOriginalRegistration);
  const barrier = await acquire(profile);
  let store: DatabaseSync | undefined;
  let witness: ReturnType<typeof openRebootWitness> | undefined;
  let registration: ReturnType<typeof monitorOriginalRegistration> | undefined;
  try {
    registration = monitorOriginalRegistration(profile);
    const guard = registration;
    const signal = AbortSignal.any([barrier.signal, guard.signal]);
    const assertCurrent = () => {
      signal.throwIfAborted();
      barrier.assertCurrent();
      guard.assertCurrent();
      if (snapshot.scope !== cutoverScope(profile)) throw new AdmissionError('HANDOVER_UNVERIFIED');
    };
    assertCurrent();
    const trustedRemote = new Map<number, string>();
    const rememberTrustedRemote = (rows: ProcessTable) => {
      for (const [pid, row] of rows) {
        if (row.launched) trustedRemote.set(pid, row.identity);
        else if (trustedRemote.get(pid) === row.identity) row.launched = true;
      }
      return rows;
    };
    rememberTrustedRemote(snapshot.before);
    const withTrustedRemote = (known?: ProcessTable) => {
      if (!trustedRemote.size) return known;
      const merged = new Map<number, Pick<ProcessRow, 'identity' | 'stable' | 'launched'>>(known);
      for (const [pid, identity] of trustedRemote) {
        const existing = merged.get(pid);
        if (!existing || existing.identity === identity) {
          merged.set(pid, { identity, stable: existing?.stable ?? false, launched: true });
        }
      }
      return merged;
    };
    const sample = async (options?: Pick<UserProcessTableOptions, 'known' | 'skipStableServices'>) =>
      rememberTrustedRemote(await inventory(options));
    const unexpected = (after: ProcessTable, known: ProcessTable) => [...after].some(([pid]) => {
      const visited = new Set<number>();
      let current = pid;
      let desktop = false;
      let cindy = false;
      let remote = false;
      while (current > 1 && !visited.has(current)) {
        if (current === barrier.singletonPid) return false;
        const row = after.get(current);
        if (!row) break;
        const prior = known.get(current);
        if (current === process.pid) return desktop;
        if (prior?.stable && prior.identity === row.identity) return desktop || (pid !== current && row.desktop);
        desktop ||= row.desktop;
        cindy ||= row.cindy;
        if (row.launched || (prior?.launched && prior.identity === row.identity)) return cindy;
        remote ||= row.remote;
        visited.add(current);
        current = row.parent;
      }
      return cindy || remote;
    });
    const awaitQuiet = async (known: ProcessTable, check = assertCurrent, abort: AbortSignal | undefined = signal) => {
      const deadline = performance.now() + 5000;
      while (unexpected(await sample({ known: withTrustedRemote(known) }), known)) {
        check();
        if (performance.now() >= deadline) throw new AdmissionError('WRITER_RESTART_REQUIRED', 'await-quiet-timeout');
        await delay(100, undefined, { signal: abort });
      }
      check();
    };
    const awaitQuietSinceStartup = async (known = snapshot.before) => {
      if (snapshot.registered !== guard.initial) throw new AdmissionError('WRITER_RESTART_REQUIRED', 'registration-changed');
      await awaitQuiet(known);
    };
    const verifyReceipt = (busyTimeoutMs = HANDOVER_SQLITE_BUSY_TIMEOUT_MS) => {
      assertCurrent();
      const receipt = readDesktopRetirement(profile, busyTimeoutMs);
      if (receipt.id !== snapshot.retired.id || receipt.identity !== snapshot.retired.identity ||
          receipt.boot !== snapshot.retired.boot || receipt.owner !== snapshot.retired.owner ||
          receipt.generation !== snapshot.retired.generation || receipt.shared !== snapshot.retired.shared) throw new AdmissionError('HANDOVER_UNVERIFIED');
    };
    verifyReceipt();
    const publication = readDesktopRetirement(profile);
    if (publication.shared !== snapshot.retired.shared) throw new AdmissionError('HANDOVER_UNVERIFIED');
    if (publication.unpublished) {
      unlinkSync(publication.unpublished);
      verifyReceipt();
    }
    witness = openRebootWitness(profile);
    const db = store = runCutoverSqlite(() => new DatabaseSync(join(profile, 'handover-reboot.sqlite'), { timeout: HANDOVER_SQLITE_BUSY_TIMEOUT_MS }));
    runCutoverSqlite(() => db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA journal_mode=PERSIST; CREATE TABLE IF NOT EXISTS clean_exit(id INTEGER PRIMARY KEY CHECK(id=1), boot TEXT, receipt TEXT, ledger TEXT, fingerprint TEXT, cohort TEXT, close_id TEXT, revision TEXT)'));
    verifyReceipt();
    const clean = runCutoverSqlite(() => db.prepare('SELECT * FROM clean_exit WHERE id=1').get());
    const ledgerId = () => {
      const entry = lstatSync(join(profile, 'writer-admission.sqlite'), { bigint: true });
      if (!entry.isFile() || entry.nlink !== 1n || !entry.ino) throw new AdmissionError('HANDOVER_UNVERIFIED');
      return [entry.dev, entry.ino, entry.birthtimeNs].join('/');
    };
    const cleanRestart = async (fingerprint: string) => {
      if (!clean || clean.boot !== snapshot.boot.boot || clean.receipt !== snapshot.retired.id) return false;
      verifyReceipt();
      const cohort: typeof snapshot.before | undefined = typeof clean.cohort === 'string' ? new Map(JSON.parse(clean.cohort)) : undefined;
      if (clean.ledger !== ledgerId() || clean.fingerprint !== fingerprint || !cohort ||
          cohort.get(REGISTRATION_ROW)?.identity !== snapshot.registered) {
        db.exec('DELETE FROM clean_exit');
        return false;
      }
      await awaitQuietSinceStartup(clean.revision === snapshot.revision ? snapshot.before : cohort);
      return true;
    };
    const scan = createDesktopScanner(profile, undefined, undefined, { requireAdmissionClient: true });
    const { bootStartedAt } = snapshot;
    const proof = await prepareRetirementCutover({ target: profile, witness, cleanRestart, readBoot: async () => snapshot.boot,
      ...(bootStartedAt === undefined ? {} : { bootStartedAt }),
      barrier: {
        assertCurrent, observedTreeExited: async () => false,
        writers: async () => ({ complete: true, pids: await scan() }),
        async assertRebootWindowCovered() {
          verifyReceipt();
          if (!snapshot.quietSinceBoot || snapshot.retired.boot === snapshot.boot.boot)
            throw new AdmissionError('WRITER_RESTART_REQUIRED', 'quiet-since-boot');
          await awaitQuietSinceStartup();
        },
        async transports() {
          verifyReceipt();
          return { telegram: 'closed', discord: 'closed', feishu: 'closed' };
        },
      },
    });
    let released: Promise<void> | undefined;
    let admitted = false;
    let checkpoint: { id: string; cohort: Awaited<ReturnType<typeof inventory>> } | undefined;
    return {
      bindPluginTaskRetirement(lease: AdmissionLease) {
        admitRetiredPluginWriter(lease, db, publication.owner, () => {
          if (released || !admitted) throw new AdmissionError('HANDOVER_UNVERIFIED');
          verifyReceipt();
        });
      },
      bindSharedTaskRetirement: sharedRetirementBinder(profile, profile, publication, () => {
        if (released || !admitted) throw new AdmissionError('HANDOVER_UNVERIFIED');
        verifyReceipt();
      }, owner => {
        const writer = new Database(retiredWriterPath(profile, owner), { timeout: 0, fileMustExist: true });
        try { writer.exec('BEGIN EXCLUSIVE'); } finally { writer.close(); }
      }),
      cutover: {
        ...proof,
        async rememberRestartWitness(hostOwned?: boolean) {
          verifyReceipt();
          await proof.rememberRestartWitness?.(hostOwned);
          verifyReceipt();
          runCutoverSqlite(() => db.exec('DELETE FROM clean_exit'));
        },
        sealRetirement() {
          verifyReceipt();
          guard.settleLock();
          runCutoverSqlite(() => db.exec('DELETE FROM clean_exit'));
          proof.sealRetirement?.();
          admitted = true;
        },
      }, signal,
      clientBarrier: { ...barrier, async release() {} },
      async checkpoint(assertCanPublish?: () => void) {
        db.exec(`PRAGMA busy_timeout=${SHUTDOWN_SQLITE_BUSY_TIMEOUT_MS}`);
        witness?.setBusyTimeout(SHUTDOWN_SQLITE_BUSY_TIMEOUT_MS);
        verifyReceipt(SHUTDOWN_SQLITE_BUSY_TIMEOUT_MS);
        assertCanPublish?.();
        const processes = sample({ known: withTrustedRemote(snapshot.before), skipStableServices: true });
        processes.catch(() => {});
        const fingerprint = await proof.rememberShutdown(processes);
        const cohort = await processes;
        verifyReceipt(SHUTDOWN_SQLITE_BUSY_TIMEOUT_MS);
        assertCanPublish?.();
        const id = randomUUID();
        runCutoverSqlite(() => db.prepare('INSERT OR REPLACE INTO clean_exit VALUES(1,?,?,?,?,?,?,NULL)')
          .run(snapshot.boot.boot, snapshot.retired.id, ledgerId(), fingerprint,
            JSON.stringify([...cohort, [REGISTRATION_ROW, { identity: guard.initial }]]), id));
        checkpoint = { id, cohort };
      },
      async finishClean(
        releaseLocks: () => void,
        assertCanPublish?: () => void,
        onIntentionalBarrierRelease?: () => void,
      ) {
        const exit = checkpoint;
        if (!exit) throw new AdmissionError('HANDOVER_UNVERIFIED');
        db.exec(`PRAGMA busy_timeout=${SHUTDOWN_SQLITE_BUSY_TIMEOUT_MS}`);
        verifyReceipt(SHUTDOWN_SQLITE_BUSY_TIMEOUT_MS);
        assertCanPublish?.();
        onIntentionalBarrierRelease?.();
        await barrier.release();
        releaseLocks();
        const check = () => {
          guard.assertCurrent();
          if (snapshot.scope !== cutoverScope(profile) || lstatSync(join(profile, 'SingletonLock'), { bigint: true, throwIfNoEntry: false }))
            throw new AdmissionError('WRITER_STILL_RUNNING');
        };
        check();
        const revision = String(lstatSync(profile, { bigint: true }).ctimeNs);
        await awaitQuiet(exit.cohort, check, guard.signal);
        if ((await createDesktopScanner(profile, undefined, undefined, { includeClients: true, readOnly: true })()).length)
          throw new AdmissionError('WRITER_STILL_RUNNING');
        check();
        assertCanPublish?.();
        if (revision !== String(lstatSync(profile, { bigint: true }).ctimeNs)) return;
        runCutoverSqlite(() => db.prepare('UPDATE clean_exit SET revision=? WHERE id=1 AND close_id=?').run(revision, exit.id));
      },
      release() {
        if (!released) {
          guard.close();
          try { db.close(); witness?.close(); } finally { released = barrier.release(); }
        }
        return released;
      },
    };
  } catch (error) {
    try { registration?.close(); store?.close(); witness?.close(); } finally { await barrier.release(); }
    if (isSqliteLockContention(error)) throw new AdmissionError('WRITER_STILL_RUNNING');
    throw error;
  }
}

export async function startHostProfileCutover(profile: string, startup: Awaited<ReturnType<typeof captureCutoverStartup>>,
  drizzle: string, held: () => boolean, releaseServiceLease: () => void, serviceClient?: HostRuntimeLease) {
  const open = async () => {
    if (serviceClient && startup) throw new AdmissionError('HANDOVER_UNVERIFIED');
    if (startup && 'linux' in startup) {
      if (!startup.linux || startup.linux.paths.target !== profile) throw new AdmissionError('HANDOVER_UNVERIFIED');
      return openLinuxCutover(startup.linux.paths, undefined, startup.linux.receipt);
    }
    return openProductionCutover(profile, startup);
  };
  const cutover = await open().catch(error => { releaseServiceLease(); throw error; });
  const occupancy = await admitHostProfile(profile, drizzle, cutover?.cutover, held).catch(async error => {
    try { await cutover?.release(); } finally { releaseServiceLease(); }
    throw error;
  });
  const bind = cutover && 'bindSharedTaskRetirement' in cutover && cutover.bindSharedTaskRetirement;
  const lease = occupancy.admission;
  const runtimeAdmission = lease ?? occupancy.attachedAdmission;
  if (!runtimeAdmission) {
    try { await cutover?.release(); } finally { try { occupancy.release(); } finally { releaseServiceLease(); } }
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  if (lease && cutover && 'bindPluginTaskRetirement' in cutover && typeof cutover.bindPluginTaskRetirement === 'function')
    cutover.bindPluginTaskRetirement(lease);
  let opening: ReturnType<typeof listenForCutoverClient> | undefined;
  return {
    admission: lease,
    runtimeAdmission,
    bindSharedTaskRetirement: bind && lease ? (current: Parameters<typeof bind>[1]) => bind(lease, current) : undefined,
    signal: cutover?.signal,
    clientRegistry(directory: string) { return occupancy.admission || serviceClient ? join(directory, CLIENT_REGISTRY_DIRECTORY) : directory; },
    listen(endpoint: CutoverEndpoint, token: string, lost: (reason: unknown) => void) {
      const packaged = endpoint.version === undefined && endpoint.commit === undefined
        ? hostPackagedReleaseIdentity() : null;
      const boundEndpoint: CutoverEndpoint = packaged ? { ...endpoint, ...packaged } : endpoint;
      if (serviceClient) opening = listenForServiceClient(profile, serviceClient, boundEndpoint, token, lost);
      else if (occupancy.admission && cutover)
        opening = listenForCutoverClient(occupancy.admission, boundEndpoint, token, async () => cutover.clientBarrier, lost);
      else throw new AdmissionError('HANDOVER_UNVERIFIED');
      return opening;
    },
    async drainClients(stopProxy: () => Promise<unknown>) {
      try { await stopProxy(); } finally { if (opening) await (await opening)(); }
    },
    async finishCleanShutdown(
      removeEndpoint?: () => void,
      assertCanPublish?: () => void,
      onIntentionalBarrierRelease?: () => void,
    ) {
      if (!cutover || !('checkpoint' in cutover) || cutover.signal.aborted) return;
      removeEndpoint?.();
      assertCanPublish?.();
      await cutover.checkpoint(assertCanPublish);
      await cutover.finishClean(
        () => { try { occupancy.release(); } finally { releaseServiceLease(); } },
        assertCanPublish,
        onIntentionalBarrierRelease,
      );
    },
    async closeAfterShutdown(release: () => void) {
      try { await cutover?.release(); } finally { release(); }
    },
    release() {
      try { void cutover?.release(); } finally { occupancy.release(); }
    },
  };
}
