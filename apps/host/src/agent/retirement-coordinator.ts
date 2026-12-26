import { createHash } from 'node:crypto';
import { lstat, readdir, readlink, realpath } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { AdmissionError, WRITER_ADMISSION_LEDGER_FILE, WRITER_ADMISSION_MARKER_FILE } from '@cindy/maker-core/handover-gate';
import { readSchemaMigrationBootIdentity } from '../../../desktop/src/main/localDb/schemaMigrationBootIdentity.js';
import { CLIENT_REGISTRY_DIRECTORY, CLIENT_REGISTRY_MIGRATION_LOCK } from '../../../desktop/src/main/host-cutover-launch.js';
import { isDeviceAccessFenceArtifactName } from '../../../desktop/src/main/device-link/deviceAccessFence.js';
import { isHostLeaseDatabaseName, knownHostLeaseFileState } from '../runtime-lock.js';
import { importLinuxProfileOnce } from './linux-profile-import.js';
import { readManagedSkillLinks } from './managedSkillLinksCore.js';
import type { LockedWalIndex, ProfileCutover, RetirementEvidence } from './handover-admission.js';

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

interface RebootRecord extends WriterBoot {
  scope: string;
  fingerprint: string;
}

export interface RebootWitnessStore {
  read(): RebootRecord | null;
  remember(record: RebootRecord): void;
  consume(): void;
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
  return [canonical, stat.dev.toString(), stat.ino.toString(), stat.birthtimeNs.toString()];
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
      hash.update(JSON.stringify([path, ...[stat.dev, stat.ino, stat.mode, stat.size,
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
  return (await scanSharedProfile(root, fencedRegistry)).fingerprint;
}

function encodeFields(path: string, stat: BigIntStats) {
  const fields = [stat.dev, stat.ino, stat.birthtimeNs, stat.mode];
  if (stat.isFile()) fields.push(stat.size, stat.mtimeNs, stat.ctimeNs);
  return JSON.stringify([path, ...fields.map(String)]);
}
type ShmFields = Map<string, string>;

async function scanSharedProfile(root: string, fencedRegistry?: string, original?: ShmFields, lockedWalIndex?: LockedWalIndex) {
  const managedLinks = await readManagedSkillLinks(root);
  const shm = new Map<string, string>();
  const hash = createHash('sha256').update('shared-profile-business-state-v3\0');
  const logs = join(root, 'logs');
  const today = localLogDate(new Date());
  const sidebar = join(root, 'right-sidebar-window-settings.json');
  const versionPending = join(root, 'cindy-versions', 'pending.json');
  const clients = join(root, CLIENT_REGISTRY_DIRECTORY);
  const clientLocks = ['', '-wal', '-shm', '-journal'].map(suffix => CLIENT_REGISTRY_MIGRATION_LOCK + suffix);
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
      const record = await lstat(join(path, entry), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (record && (!record.isFile() || record.nlink !== 1n)) throw new AdmissionError('HANDOVER_UNVERIFIED');
    }
    return true;
  }
  async function visit(directory: string) {
    const names = new Set((await readdir(directory)).sort());
    for (const name of names) {
      const path = join(directory, name);
      if (path === fencedRegistry && directory === root && name === '.dev-instances') continue;
      if (directory === root && (name === WRITER_ADMISSION_LEDGER_FILE || name === WRITER_ADMISSION_LEDGER_FILE + '-journal' ||
          name === WRITER_ADMISSION_MARKER_FILE || /^\.writer-admission\.adopted\.json\.\d+-[0-9a-f]{16}\.tmp$/.test(name) ||
          name === 'handover-reboot.sqlite' || name === 'handover-reboot.sqlite-journal' ||
          /^Singleton(?:Lock|Cookie|Socket)$/.test(name) ||
          isDeviceAccessFenceArtifactName(name) ||
          /^cindy-.+\.db\.migration-runtime\.json$/.test(name))) continue;
      const stat = await lstat(path, { bigint: true });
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
      if (directory === join(root, 'cindy-versions') && (name === 'selected.json' || name === 'versions'))
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      if (directory === join(root, 'cindy-versions', 'launches') && /^[a-f0-9-]{36}\.json$/i.test(name))
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      const managedTarget = path !== logs ? await managedLinks.verify(path, stat) : null;
      if (managedTarget !== null) {
        hash.update(encodeFields(path, stat));
        hash.update(JSON.stringify(['managed-skill-link', path, managedTarget]));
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
      const encoded = encodeFields(path, stat);
      if (directory === root && /^cindy-.+\.db-shm$/.test(name) && stat.isFile()) {
        const locked = original && lockedWalIndex?.(path.slice(0, -4));
        if (original && locked) {
          if (stat.nlink !== 1n || stat.dev !== locked.after.dev || stat.ino !== locked.after.ino ||
              stat.birthtimeNs !== locked.after.birthtimeNs) throw new AdmissionError('HANDOVER_UNVERIFIED');
          const before = original.get(path);
          if (before !== (locked.before && encodeFields(path, locked.before))) throw new AdmissionError('WRITER_RESTART_REQUIRED');
          if (before !== undefined) hash.update(before);
          continue;
        }
        if (stat.nlink === 1n) shm.set(path, encoded);
      }
      hash.update(encoded);
      if (stat.isDirectory()) {
        if (await realpath(path) !== path) throw new AdmissionError('HANDOVER_UNVERIFIED');
        await visit(path);
      }
    }
  }
  await visit(root);
  return { fingerprint: hash.digest('hex'), shm };
}

export async function prepareRetirementCutover(input: {
  target: string;
  source?: string;
  barrier: RetirementBarrier;
  witness: RebootWitnessStore;
  readBoot?: () => Promise<WriterBoot>;
  cleanRestart?: (fingerprint: string) => boolean | Promise<boolean>;
}): Promise<ProfileCutover & { rememberShutdown(): Promise<string> }> {
  const { barrier, witness } = input;
  barrier.assertCurrent();
  const root = await realpath(input.target);
  const source = input.source && await realpath(input.source);
  const identity = async () => createHash('sha256').update(JSON.stringify([
    await directoryIdentity(root), source ? await directoryIdentity(source) : null,
  ])).digest('hex');
  const fingerprintProfile = () => source ? writerStateFingerprint(source) : sharedProfileFingerprint(root);
  const verified = new WeakMap<LockedWalIndex, Awaited<ReturnType<typeof scanSharedProfile>>>();
  const scope = await identity();
  const boot = await (input.readBoot ?? localWriterBoot)();
  if (!boot.machine || !boot.boot) throw new AdmissionError('HANDOVER_UNVERIFIED');
  barrier.assertCurrent();
  const previous = witness.read();
  if (previous && (previous.scope !== scope || previous.machine !== boot.machine)) throw new AdmissionError('HANDOVER_UNVERIFIED');
  let sealed = false;
  const assertUnsealed = () => {
    barrier.assertCurrent();
    if (sealed) throw new AdmissionError('HANDOVER_UNVERIFIED');
  };
  return {
    target: root, importSource: source, assertCurrent: () => barrier.assertCurrent(),
    prepareProfile: process.platform === 'linux' && source
      ? target => importLinuxProfileOnce(source, target, () => barrier.assertCurrent()) : undefined,
    async verifyRetirement(profile, lockedWalIndex) {
      assertUnsealed();
      if (profile !== root || await identity() !== scope) throw new AdmissionError('HANDOVER_UNVERIFIED');
      const observed = await barrier.observedTreeExited();
      const inventory = await barrier.writers(source || root);
      const record = witness.read();
      const newBoot = record?.scope === scope && record.machine === boot.machine && record.boot !== boot.boot;
      const original = lockedWalIndex && verified.get(lockedWalIndex);
      const scan = () => scanSharedProfile(root, undefined, original?.shm, lockedWalIndex);
      const shared = source ? undefined : await scan();
      const fingerprint = shared?.fingerprint ?? await fingerprintProfile();
      if (original && original.fingerprint !== fingerprint) throw new AdmissionError('WRITER_RESTART_REQUIRED');
      const cleanRestart = await input.cleanRestart?.(fingerprint) === true;
      const changed = newBoot && record.fingerprint !== fingerprint;
      if (!inventory.complete || inventory.pids.length || changed || (!observed && !newBoot && !cleanRestart)) {
        barrier.assertCurrent();
        if (!original) witness.remember({ scope, ...boot, fingerprint });
        if (inventory.pids.length) throw new AdmissionError('WRITER_STILL_RUNNING');
        throw new AdmissionError('WRITER_RESTART_REQUIRED');
      }
      if (newBoot && !observed) await barrier.assertRebootWindowCovered(source || root, boot);
      const states = await barrier.transports(source || root);
      if ((newBoot || cleanRestart) && (shared ? (await scan()).fingerprint : await fingerprintProfile()) !== fingerprint)
        throw new AdmissionError('WRITER_RESTART_REQUIRED');
      barrier.assertCurrent();
      if (Object.values(states).some(state => state === 'active')) throw new AdmissionError('WRITER_STILL_RUNNING');
      if (![states.telegram, states.discord, states.feishu].every(state => state === 'closed' || state === 'unused'))
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      if (shared && lockedWalIndex && !original && (newBoot || cleanRestart)) verified.set(lockedWalIndex, shared);
      return { profile, inventory: 'complete', writerPids: inventory.pids, ...states };
    },
    async rememberShutdown() {
      barrier.assertCurrent();
      if (!sealed || await identity() !== scope) throw new AdmissionError('HANDOVER_UNVERIFIED');
      const fingerprint = await fingerprintProfile();
      barrier.assertCurrent();
      witness.remember({ scope, ...boot, fingerprint });
      return fingerprint;
    },
    sealRetirement() {
      assertUnsealed();
      witness.consume();
      sealed = true;
    },
  };
}
