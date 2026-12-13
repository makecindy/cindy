import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { readSchemaMigrationBootIdentity } from '../../../desktop/src/main/localDb/schemaMigrationBootIdentity.js';
import { importLinuxProfileOnce } from './linux-profile-import.js';
import type { ProfileCutover, RetirementEvidence } from './handover-admission.js';

export interface WriterBoot {
  machine: string;
  boot: string;
}

export interface RetirementBarrier {
  assertCurrent(): void;
  writers(profile: string): Promise<{ complete: boolean; pids: number[] }>;
  observedTreeExited(): Promise<boolean>;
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
  const hash = createHash('sha256');
  async function visit(directory: string, scope: 'root' | 'owners' | 'owner' | 'registry') {
    for (const name of (await readdir(directory)).sort()) {
      const childScope = scope === 'root' && name === 'owners' ? 'owners'
        : scope === 'owners' ? 'owner' : scope === 'root' && name === '.dev-instances' ? 'registry' : undefined;
      if (!childScope && scope !== 'registry' && !name.endsWith('.json') &&
          !/^cindy-.+\.db(?:-(?:wal|journal))?$|^Singleton(?:Lock|Cookie|Socket)$/.test(name)) continue;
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

export async function prepareRetirementCutover(input: {
  target: string;
  source?: string;
  barrier: RetirementBarrier;
  witness: RebootWitnessStore;
  readBoot?: () => Promise<WriterBoot>;
}): Promise<ProfileCutover> {
  const { barrier, witness } = input;
  barrier.assertCurrent();
  const root = await realpath(input.target);
  const source = input.source && await realpath(input.source);
  const identity = async () => createHash('sha256').update(JSON.stringify([
    await directoryIdentity(root), source ? await directoryIdentity(source) : null,
  ])).digest('hex');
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
    async verifyRetirement(profile) {
      assertUnsealed();
      if (profile !== root || await identity() !== scope) throw new AdmissionError('HANDOVER_UNVERIFIED');
      const observed = await barrier.observedTreeExited();
      const inventory = await barrier.writers(source || root);
      const record = witness.read();
      const newBoot = record?.scope === scope && record.machine === boot.machine && record.boot !== boot.boot;
      const fingerprint = await writerStateFingerprint(source || root);
      const changed = newBoot && record.fingerprint !== fingerprint;
      if (!inventory.complete || inventory.pids.length || changed || (!observed && !newBoot)) {
        barrier.assertCurrent();
        witness.remember({ scope, ...boot, fingerprint });
        if (inventory.pids.length) throw new AdmissionError('WRITER_STILL_RUNNING');
        throw new AdmissionError('WRITER_RESTART_REQUIRED');
      }
      const states = await barrier.transports(source || root);
      if (newBoot && await writerStateFingerprint(source || root) !== fingerprint)
        throw new AdmissionError('WRITER_RESTART_REQUIRED');
      barrier.assertCurrent();
      if (Object.values(states).some(state => state === 'active')) throw new AdmissionError('WRITER_STILL_RUNNING');
      if (![states.telegram, states.discord, states.feishu].every(state => state === 'closed' || state === 'unused'))
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      return { profile, inventory: 'complete', writerPids: inventory.pids, ...states };
    },
    sealRetirement() {
      assertUnsealed();
      witness.consume();
      sealed = true;
    },
  };
}
