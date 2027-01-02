import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseAuthSessionRecord } from '@cindy/auth-client';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { readAuthAccountVaultFromStore, type AuthVaultStore } from '../../../desktop/src/main/authAccountVaultCore.js';
import { AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { ownerDatabasePath } from '../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { restartStableIdentity } from '../../../desktop/src/main/restartStableIdentityCore.js';
import { resolveApprovedUserDataRoot } from '../../../desktop/src/main/utils/approvedUserDataRoot.js';
import { openMaintenanceDirectory } from '../../../desktop/src/main/utils/maintenanceDirectory.js';
import { toUint64StatId } from '../../../desktop/src/main/utils/pinnedDirectory.js';
import { readBoundedFileNoFollowSyncWithStat } from '../../../desktop/src/main/utils/readBoundedFile.js';
import { serializeLocalTransition, setOwnerRecoveryRequired, type OwnerBoundaryStop } from '../agent/owner-boundary.ts';

export { LOCAL_PROFILE_DATA_OWNER_ID };
type Mode = 'signed-out' | 'cloud' | 'local';
type Owner = { mode: Mode; owner: string | null };
type Snapshot = Owner & { generation: number; dbEpoch: number };
type Lease = Pick<AdmissionLease, 'profile' | 'assertCurrent'>;
type Guard = () => void;
const local: Owner = { mode: 'local', owner: LOCAL_PROFILE_DATA_OWNER_ID };
const signedOut: Owner = { mode: 'signed-out', owner: null };
const sessionFile = 'app-session.json';
const intentFile = '.host-local-mode-transition.json';

function unavailable(): never {
  throw createIpcError('PRECONDITION_FAILED', 'Local profile transition requires recovery');
}

function validOwner(value: unknown): value is Owner {
  if (!value || typeof value !== 'object' || !('mode' in value && 'owner' in value)) return false;
  if (value.mode === 'signed-out') return value.owner === null;
  if (value.mode === 'local') return value.owner === local.owner;
  return value.mode === 'cloud' && typeof value.owner === 'string' && /^[^/\\:\x00-\x1f]{1,256}$/.test(value.owner) && !!value.owner.trim() && value.owner !== local.owner;
}

function openProfile(directory: string, lease: Lease, writable = false) {
  lease.assertCurrent();
  if (fs.realpathSync.native(directory) !== lease.profile) unavailable();
  const initialResolution = resolveApprovedUserDataRoot(directory);
  if (initialResolution.status === 'invalidated' || initialResolution.status === 'missing') unavailable();
  const pin = openMaintenanceDirectory(directory, writable ? { createTail: 0 } : {});
  function statIdentity(stat: fs.BigIntStats) {
    return stat.dev + ':' + toUint64StatId(stat.ino);
  }
  let persistedProfileIdentity = pin.identity;
  if (process.platform !== 'win32') {
    try {
      const profileStat = fs.statSync(pin.path, { bigint: true });
      if (!profileStat.isDirectory() || !profileStat.ino || statIdentity(profileStat) !== pin.identity) unavailable();
      persistedProfileIdentity = restartStableIdentity(profileStat);
    } catch (error) {
      pin.close();
      throw error;
    }
  }
  function matchesProfileIdentity(recorded: unknown): boolean {
    if (typeof recorded !== 'string') return false;
    if (recorded === persistedProfileIdentity) return true;
    return process.platform !== 'win32' && recorded === pin.identity;
  }
  function check() {
    lease.assertCurrent();
    if (initialResolution.status === 'approved') {
      const live = resolveApprovedUserDataRoot(directory);
      if (live.status !== 'approved'
        || live.configuredPath !== initialResolution.configuredPath
        || live.configuredPhysicalPath !== initialResolution.configuredPhysicalPath
        || live.configuredPhysicalStat.dev !== initialResolution.configuredPhysicalStat.dev
        || toUint64StatId(live.configuredPhysicalStat.ino) !== toUint64StatId(initialResolution.configuredPhysicalStat.ino)
        || live.physicalPath !== initialResolution.physicalPath
        || live.physicalStat.dev !== initialResolution.physicalStat.dev
        || toUint64StatId(live.physicalStat.ino) !== toUint64StatId(initialResolution.physicalStat.ino)
        || live.logicalStat.dev !== initialResolution.logicalStat.dev
        || toUint64StatId(live.logicalStat.ino) !== toUint64StatId(initialResolution.logicalStat.ino)
        || statIdentity(live.physicalStat) !== pin.identity
        || (process.getuid && BigInt(process.getuid()) !== live.physicalStat.uid)
        || fs.realpathSync.native(directory) !== lease.profile) unavailable();
      return;
    }
    const logical = fs.lstatSync(directory, { bigint: true });
    if (!logical.isDirectory() || statIdentity(logical) !== pin.identity ||
        (process.getuid && BigInt(process.getuid()) !== logical.uid) ||
        fs.realpathSync.native(directory) !== lease.profile) unavailable();
  }
  function read(name: string): Record<string, unknown> | null {
    check();
    const file = path.join(pin.path, name);
    const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!before) return null;
    if (!before.isFile() || before.nlink !== 1n || !before.ino) unavailable();
    const result = readBoundedFileNoFollowSyncWithStat(file, 64 * 1024);
    if (!result || result.stat.dev !== before.dev || result.stat.ino !== before.ino) unavailable();
    const value: unknown = JSON.parse(result.bytes.toString('utf8'));
    const current = fs.lstatSync(file, { bigint: true });
    if (!current.isFile() || current.nlink !== 1n || current.ino !== before.ino || current.dev !== before.dev ||
        current.ctimeNs !== result.stat.ctimeNs) unavailable();
    if (!value || Array.isArray(value) || typeof value !== 'object') unavailable();
    check();
    return value as Record<string, unknown>;
  }
  function syncDirectory() {
    if (process.platform === 'win32') return;
    const fd = fs.openSync(pin.path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  function write(name: string, value: object, assertCurrent: Guard) {
    read(name);
    const file = path.join(pin.path, name);
    const temporary = file + '.' + randomUUID() + '.tmp';
    const fd = fs.openSync(temporary, 'wx', 0o600);
    const identity = fs.fstatSync(fd, { bigint: true });
    try {
      fs.writeFileSync(fd, JSON.stringify(value));
      fs.fsyncSync(fd);
      const entry = fs.lstatSync(temporary, { bigint: true });
      if (!entry.isFile() || entry.nlink !== 1n || !entry.ino || entry.dev !== identity.dev || entry.ino !== identity.ino) unavailable();
      check();
      assertCurrent();
      fs.renameSync(temporary, file);
      syncDirectory();
    } finally {
      fs.closeSync(fd);
      const entry = fs.lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
      if (entry && entry.dev === identity.dev && entry.ino === identity.ino) fs.unlinkSync(temporary);
    }
  }
  function mode() {
    const value = read(sessionFile)?.activeMode;
    if (value === undefined || value === 'signed-out') return 'signed-out';
    if (value !== 'cloud' && value !== 'local') unavailable();
    return value;
  }
  function verifyLocalFiles(required: boolean) {
    check();
    const file = ownerDatabasePath(pin.path, LOCAL_PROFILE_DATA_OWNER_ID);
    const db = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (required && !db) unavailable();
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const entry = fs.lstatSync(file + suffix, { bigint: true, throwIfNoEntry: false });
      if (entry && (!db || !entry.isFile() || entry.nlink !== 1n || !entry.ino)) unavailable();
    }
    if (db && db.size < 100n) unavailable();
    for (const part of [path.join(pin.path, 'owners'), ownerScopedPath(pin.path, LOCAL_PROFILE_DATA_OWNER_ID)]) {
      const entry = fs.lstatSync(part, { bigint: true, throwIfNoEntry: false });
      if (entry && !entry.isDirectory()) unavailable();
    }
    check();
    if (!db) return null;
    const live = db.dev + ':' + db.ino;
    return {
      live,
      persisted: process.platform === 'win32' ? live : restartStableIdentity(db),
      legacy: live,
    };
  }
  try { check(); } catch (error) { pin.close(); throw error; }
  return { ...pin, persistedProfileIdentity, matchesProfileIdentity, check, read, write, mode, verifyLocalFiles, clearIntent() {
    check();
    fs.unlinkSync(path.join(pin.path, intentFile));
    syncDirectory();
  } };
}

export function readHostStartupMode(profile: string, lease: Lease) {
  const disk = openProfile(profile, lease);
  try {
    if (disk.read(intentFile)) unavailable();
    const session = disk.read(sessionFile);
    const mode = session?.activeMode;
    if (mode === undefined) return null;
    if (mode !== 'cloud' && mode !== 'local' && mode !== 'signed-out') unavailable();
    if (mode === 'local') disk.verifyLocalFiles(true);
    return mode;
  } finally { disk.close(); }
}

export function hasLocalModeTransition(profile: string) {
  return fs.lstatSync(path.join(profile, intentFile), { bigint: true, throwIfNoEntry: false }) !== undefined;
}

export function pendingCloudToLocalTransitionOwner(profile: string, lease: Lease): string | null {
  const disk = openProfile(profile, lease);
  try {
    const intent = journal(disk);
    if (!intent || intent.from.mode !== 'cloud' || intent.to.mode !== 'local' || disk.mode() !== 'cloud') return null;
    return intent.from.owner;
  } finally { disk.close(); }
}

export function persistedCloudOwnerProof(session: ReturnType<typeof parseAuthSessionRecord>, vault: ReturnType<typeof readAuthAccountVaultFromStore>, owner: string) {
  const active = vault.activeAccountKey ? vault.resources[vault.activeAccountKey] : undefined;
  return !session || !active || active.realm !== session.realm || active.refreshToken !== session.refreshToken ? 'unprovable' as const : active.metadata.membershipId === owner ? 'match' as const : 'other-owner' as const;
}

export function readsLocalStartup(profile: string, lease: Lease) {
  try { return readHostStartupMode(profile, lease) === 'local'; } catch { return false; }
}

export function persistHostSessionMode(
  profile: string,
  lease: Lease | null,
  mode: Mode,
  assertCurrent: Guard,
): void {
  if (lease) {
    const disk = openProfile(profile, lease, true);
    try {
      const existing = disk.read(sessionFile);
      if (!existing || existing.activeMode === mode) return;
      disk.write(sessionFile, { ...existing, activeMode: mode }, assertCurrent);
    } finally {
      disk.close();
    }
    return;
  }
  assertCurrent();
  const file = path.join(profile, sessionFile);
  const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!before) return;
  if (!before.isFile() || before.nlink !== 1n || !before.ino) unavailable();
  const result = readBoundedFileNoFollowSyncWithStat(file, 64 * 1024);
  if (!result || result.stat.dev !== before.dev || result.stat.ino !== before.ino) unavailable();
  const parsed: unknown = JSON.parse(result.bytes.toString('utf8'));
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') unavailable();
  const existing = parsed as Record<string, unknown>;
  if (existing.activeMode === mode) return;
  const temporary = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temporary, 'wx', 0o600);
  const identity = fs.fstatSync(fd, { bigint: true });
  try {
    fs.writeFileSync(fd, JSON.stringify({ ...existing, activeMode: mode }));
    fs.fsyncSync(fd);
    const entry = fs.lstatSync(temporary, { bigint: true });
    if (!entry.isFile() || entry.nlink !== 1n || !entry.ino || entry.dev !== identity.dev || entry.ino !== identity.ino) unavailable();
    assertCurrent();
    fs.renameSync(temporary, file);
    if (process.platform !== 'win32') {
      const dirFd = fs.openSync(profile, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    }
  } finally {
    fs.closeSync(fd);
    const entry = fs.lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
    if (entry && entry.dev === identity.dev && entry.ino === identity.ino) fs.unlinkSync(temporary);
  }
}

export function isHostOwnerReady(state: {
  runtimeState: string;
  runtimeOwner: string | null;
  activeOwner: string | null;
  authenticated: boolean;
  sessionMode: Mode;
  boundaryPending: boolean;
}): boolean {
  if (state.runtimeState !== 'ready' || state.boundaryPending) return false;
  if (state.sessionMode === 'local') {
    return !state.authenticated
      && state.activeOwner === LOCAL_PROFILE_DATA_OWNER_ID
      && state.runtimeOwner === LOCAL_PROFILE_DATA_OWNER_ID;
  }
  return state.authenticated;
}

export function isHostRuntimeLivenessOpen(state: {
  localOwner: boolean;
  authClosed: boolean;
  shuttingDown: boolean;
}): boolean {
  return !state.shuttingDown && (state.localOwner || !state.authClosed);
}

export async function verifyPersistedCloudOwner(
  owner: string,
  ports: {
    readStore(): Promise<Pick<AuthVaultStore, 'read'>>;
    resolveAccountUser(owner: string, realm: 'cn' | 'global'): Promise<{ id: string } | null>;
  },
): Promise<void> {
  const store = await ports.readStore();
  const session = parseAuthSessionRecord(store.read(AUTH_SESSION_KEY));
  if (!session) throw createIpcError('PRECONDITION_FAILED', 'Signed-in account changed');
  const proof = persistedCloudOwnerProof(session, readAuthAccountVaultFromStore(store, { allowUnreadable: true }), owner);
  if (proof === 'match') return;
  if (proof === 'other-owner') throw createIpcError('PRECONDITION_FAILED', 'Signed-in account changed');
  let resolved: { id: string } | null = null;
  try {
    resolved = await ports.resolveAccountUser(owner, session.realm);
  } catch {
    resolved = null;
  }
  if (resolved?.id !== owner) throw createIpcError('PRECONDITION_FAILED', 'Signed-in account changed');
}

interface LocalModePorts<T> {
  profile: string;
  admission(): Lease;
  boundary: OwnerBoundaryStop;
  snapshot(): Snapshot;
  beginHostOwnerHandoff(): Promise<() => void>;
  drain(check: Guard): Promise<void>;
  closeRuntime(check: Guard): Promise<void>;
  prepare(target: Owner, physicalProfile: string, check: Guard): Promise<void>;
  verifyCloudOwner(owner: string, reason?: 'cutover' | 'recover'): void | Promise<void>;
  retireCloudSession(owner: string, check: Guard): Promise<void>;
  confirmNewLocalProfile(physicalProfile: string): boolean;
  publish(target: Owner): void;
  state(): T;
}
type Disk = ReturnType<typeof openProfile>;
function journal(disk: Disk) {
  const row = disk.read(intentFile);
  if (!row) return null;
  if (row.version !== 1 || !disk.matchesProfileIdentity(row.profile) || typeof row.sequence !== 'number' || !Number.isSafeInteger(row.sequence) || row.sequence < 1 || row.phase !== 'pending' ||
      !validOwner(row.from) || !validOwner(row.to) || row.from.mode === row.to.mode ||
      !(row.to.mode === 'local' || row.from.mode === 'local' && row.to.mode === 'signed-out')) unavailable();
  const validLocalDb = process.platform === 'win32'
    ? typeof row.localDatabase === 'string' && /^\d+:\d+$/.test(row.localDatabase)
    : typeof row.localDatabase === 'string' && (/^\d+\/\d+$/.test(row.localDatabase) || /^\d+:\d+$/.test(row.localDatabase));
  if (row.localDatabase !== null && !validLocalDb) unavailable();
  return { from: row.from, to: row.to, localDatabase: row.localDatabase };
}

export function createHostLocalMode<T>(ports: LocalModePorts<T>) {
  let held: (() => void) | undefined;
  let recoveryPending = false;
  async function perform(action: 'enter' | 'exit' | 'recover', document: Guard) {
    const source = { ...ports.snapshot() };
    const lease = ports.admission();
    return serializeLocalTransition(ports.boundary, async () => {
      let retain = recoveryPending || !!held;
      let opened: Disk | undefined;
      try {
        if (recoveryPending && action !== 'recover') unavailable();
        if (action === 'recover') {
          retain = true;
          setOwnerRecoveryRequired(ports.boundary, true);
          held ??= await ports.beginHostOwnerHandoff();
        }
        const disk = opened = openProfile(ports.profile, lease, true);
        const check = () => { disk.check(); document(); };
        const original = () => {
          check();
          const now = ports.snapshot();
          if (action === 'recover') return;
          if (!validOwner(source) || source.mode !== now.mode || source.owner !== now.owner ||
              source.generation !== now.generation || source.dbEpoch !== now.dbEpoch) unavailable();
        };
        original();
        const intent = journal(disk);
        if (intent) {
          retain = true;
          held ??= await ports.beginHostOwnerHandoff();
        }
        let persisted = disk.mode();
        if (intent && !disk.read(sessionFile)?.activeMode) unavailable();
        if ((intent || held) && action !== 'recover') unavailable();
        if (!intent && action === 'recover') {
          retain = false;
          return ports.state();
        }
        if (action === 'enter' && source.mode === 'local') {
          disk.verifyLocalFiles(true);
          return ports.state();
        }
        if (action === 'exit' && source.mode !== 'local') throw createIpcError('PRECONDITION_FAILED', 'Local mode is not active');
        let target: Owner;
        if (action === 'recover') {
          if (!intent) unavailable();
          if (persisted === intent.from.mode) target = intent.from;
          else if (persisted === intent.to.mode) target = intent.to;
          else unavailable();
        } else target = action === 'enter' ? local : signedOut;
        const localDatabase = disk.verifyLocalFiles(source.mode === 'local' || target.mode === 'local' && action === 'recover');
        if (intent?.localDatabase) {
          if (!localDatabase) unavailable();
          const dbMatches = intent.localDatabase === localDatabase.persisted
            || (process.platform !== 'win32' && intent.localDatabase === localDatabase.legacy);
          if (!dbMatches) unavailable();
        }
        if (target.mode === 'cloud') await ports.verifyCloudOwner(target.owner!, 'recover');
        if (source.mode === 'cloud' && action !== 'recover') await ports.verifyCloudOwner(source.owner!, 'cutover');
        function verifyFiles() {
          const db = disk.verifyLocalFiles(!!localDatabase);
          if (localDatabase && db?.live !== localDatabase.live) unavailable();
          check();
        }
        held ??= await ports.beginHostOwnerHandoff();
        original();
        await ports.drain(original);
        original();
        verifyFiles();
        if (target.mode === 'local' && !localDatabase && !ports.confirmNewLocalProfile(disk.path)) unavailable();
        if (action !== 'recover') {
          const from: Owner = { mode: source.mode, owner: source.owner };
          if (disk.read(sessionFile)?.activeMode !== source.mode) {
            disk.write(sessionFile, { ...disk.read(sessionFile), activeMode: source.mode }, original);
            persisted = source.mode;
          }
          retain = true;
          disk.write(intentFile, {
            version: 1,
            sequence: source.generation + 1,
            phase: 'pending',
            from,
            to: target,
            profile: disk.persistedProfileIdentity,
            localDatabase: localDatabase?.persisted ?? null,
          }, original);
        }
        retain = true;
        const stop = ports.boundary.begin();
        try { await ports.closeRuntime(verifyFiles); } finally { stop(); }
        verifyFiles();
        await ports.prepare(target, disk.path, verifyFiles);
        verifyFiles();
        if (target.mode === 'local') disk.verifyLocalFiles(true);
        if (disk.mode() !== persisted) unavailable();
        if (action !== 'recover') disk.write(sessionFile, { ...disk.read(sessionFile), activeMode: target.mode }, check);
        const departing = intent?.from ?? source;
        if (target.mode === 'local' && departing.mode === 'cloud') {
          check();
          await ports.retireCloudSession(departing.owner!, check);
        }
        check();
        ports.publish(target);
        if (disk.read(intentFile)) disk.clearIntent();
        retain = false;
        return ports.state();
      } finally {
        opened?.close();
        recoveryPending = retain;
        setOwnerRecoveryRequired(ports.boundary, retain);
        if (!retain && held) { held(); held = undefined; }
      }
    });
  }
  return {
    enterLocal: (document: Guard) => perform('enter', document),
    exitLocal: (document: Guard) => perform('exit', document),
    recover: () => perform('recover', () => {}),
  };
}
