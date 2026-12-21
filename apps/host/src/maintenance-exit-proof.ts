import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { withCrossProcessLock } from '../../desktop/src/main/device-link/crossProcessLock.js';
import { syncPublishedMaintenanceLedger } from './maintenanceLedgerSyncCore.js';
import { isValidMaintenanceTarget, type MaintenanceTarget } from './maintenance-restart.js';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const stampSchema = z.object({
  machine: digest,
  boot: digest,
  receipt: digest,
  target: digest,
  instance: digest,
  birth: digest,
  generation: z.string().uuid(),
  observer: z.string().uuid(),
  pid: z.number().int().positive(),
  startedAtMs: z.number().positive(),
  ownerGeneration: z.number().int().nonnegative(),
  hostInstance: z.string().min(1).max(256),
}).strict();
const recordSchema = z.object({
  version: z.literal(1),
  stamp: stampSchema,
  receiptId: z.string().uuid(),
  botId: z.string().min(1),
  workspaceKey: digest.optional(),
  registrarTokenHash: digest,
  predecessor: z.string().uuid().nullable(),
  exit: z.enum(['pending', 'observed', 'sealed-group', 'full-boot']),
}).strict();

export type MaintenanceGeneration = Readonly<z.infer<typeof stampSchema>>;
type ExitRecord = z.infer<typeof recordSchema>;
export interface RetiredMaintenanceReceipt {
  readonly receipt: string;
  readonly exit: ExitRecord['exit'];
}

export type ProvenMaintenanceExit = Exclude<ExitRecord['exit'], 'pending'>;

export interface MaintenanceColdStart {
  prove(stamp: MaintenanceGeneration): Promise<ProvenMaintenanceExit | null>;
  retired(receipts: readonly RetiredMaintenanceReceipt[]): void;
  recovered(receipts: readonly RetiredMaintenanceReceipt[]): void;
  held(receipts: readonly RetiredMaintenanceReceipt[]): void;
}

export interface LeftoverMaintenanceRecord {
  readonly receiptId: string;
  readonly botId: string;
  readonly stamp: MaintenanceGeneration;
}

export type LeftoverReceiptState =
  | { readonly state: 'absent' }
  | { readonly state: 'live'; readonly targets: readonly MaintenanceTarget[] }
  | { readonly state: 'unknown' };

export interface MaintenanceColdStartLaunch extends MaintenanceColdStart {
  readonly machine: MaintenanceMachine;
  classify(leftover: LeftoverMaintenanceRecord): LeftoverReceiptState;
}

export interface RecoveredMaintenanceBinding {
  readonly target: MaintenanceTarget;
  readonly stamp: MaintenanceGeneration;
}

export type BindRecoveredMaintenance = (
  host: MaintenanceTarget['host'], ownerGeneration: number, observerId: string,
  beforePublish?: (planned: readonly RecoveredMaintenanceBinding[]) => void,
) => Promise<readonly RecoveredMaintenanceBinding[]>;

export interface MaintenanceMachine {
  readonly machineId: string;
  readonly bootId: string;
  readonly bootStartedAtMs?: number;
}

function hash(parts: readonly (string | number)[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function processFields(p: MaintenanceTarget['host'] | MaintenanceTarget['receipt']['registrar']) {
  return [p.pid, p.startedAtMs, p.executablePath];
}

function receiptKey(t: MaintenanceTarget) {
  const r = t.receipt;
  return hash([r.profileIdentity, r.ownerId, r.botId, r.receiptId, ...processFields(r.registrar)]);
}

function workspaceKeyFor(r: MaintenanceTarget['receipt']) {
  return hash([r.profileIdentity, r.ownerId, r.botId]);
}

export function maintenanceTargetKey(target: MaintenanceTarget) {
  return hash([receiptKey(target), hostKey(target), target.ownerGeneration]);
}

export function isOriginalBoot(stamp: MaintenanceGeneration, machine: MaintenanceMachine) {
  return stamp.machine === hash([machine.machineId]) && stamp.boot === hash([machine.bootId]);
}

export function isOriginalMachine(stamp: MaintenanceGeneration, machine: MaintenanceMachine) {
  return !!machine.machineId.trim() && !!machine.bootId.trim() && stamp.machine === hash([machine.machineId]);
}

function hostKey(t: MaintenanceTarget) {
  return hash([t.host.instanceId, ...processFields(t.host)]);
}

function generationFor(t: MaintenanceTarget, machine: MaintenanceMachine, observer: string): MaintenanceGeneration {
  if (!isValidMaintenanceTarget(t)) throw new Error('Invalid maintenance target');
  if (!machine.machineId.trim() || !machine.bootId.trim()) throw new Error('Unknown boot or machine');
  return stampSchema.parse({
    observer, ownerGeneration: t.ownerGeneration, pid: t.host.pid, startedAtMs: t.host.startedAtMs, hostInstance: t.host.instanceId,
    receipt: receiptKey(t), target: hostKey(t), machine: hash([machine.machineId]),
    boot: hash([machine.bootId]), generation: randomUUID(),
    instance: hash([t.host.instanceId]), birth: hash([t.host.pid, t.host.startedAtMs]),
  });
}

function matches(a: MaintenanceGeneration, b: MaintenanceGeneration) {
  return a.ownerGeneration === b.ownerGeneration && a.generation === b.generation && a.receipt === b.receipt && a.target === b.target
    && a.observer === b.observer && a.pid === b.pid && a.startedAtMs === b.startedAtMs && a.hostInstance === b.hostInstance
    && a.machine === b.machine && a.boot === b.boot && a.instance === b.instance && a.birth === b.birth;
}

async function syncParent(directory: string) {
  const parent = await fs.open(directory, 'r');
  try { await parent.sync(); } finally { await parent.close(); }
}

export function createMaintenanceEvidenceStore(
  directory: string, assertPrivateDirectory: () => Promise<void>, flushDirectory?: (directory: string) => Promise<void>,
) {
  const file = path.join(directory, 'maintenance-generations.json');

  async function flushLedger(expected: BigIntStats) {
    if (flushDirectory) return flushDirectory(directory);
    if (process.platform === 'win32') return syncPublishedMaintenanceLedger(file, expected);
    return syncParent(directory);
  }

  async function checkDirectory() {
    await assertPrivateDirectory();
    if (!path.isAbsolute(directory) || await fs.realpath(directory) !== directory) throw new Error('Unverified proof directory');
    const stat = await fs.lstat(directory, { bigint: true });
    if (!stat.isDirectory() || (process.getuid && (stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o077n) !== 0n)))
      throw new Error('Unsafe proof directory');
  }

  async function transaction<T>(perform: () => Promise<T>) {
    await checkDirectory();
    return withCrossProcessLock(path.join(directory, '.maintenance.lock'), { label: 'maintenance-proof' }, async lock => {
      if (!lock.held) throw new Error('Maintenance proof busy');
      await checkDirectory();
      return perform();
    });
  }

  async function ledger(): Promise<Record<string, ExitRecord>> {
    const before = await fs.lstat(file, { bigint: true }).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!before) return {};
    if (!before.isFile() || before.nlink !== 1n || before.size > 16n * 1024n * 1024n)
      throw new Error('Invalid maintenance proof file');
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || stat.size !== before.size || stat.dev !== before.dev || stat.ino !== before.ino || stat.nlink !== 1n)
        throw new Error('Maintenance proof file changed');
      const entries = z.record(digest, recordSchema).parse(JSON.parse(await handle.readFile('utf8')));
      for (const [key, value] of Object.entries(entries))
        if (value.stamp.receipt !== key) throw new Error('Maintenance receipt mismatch');
      await flushLedger(stat);
      return entries;
    } finally { await handle.close(); }
  }

  async function read(receipt: string) {
    return (await ledger())[digest.parse(receipt)];
  }

  async function writeLedger(entries: Record<string, ExitRecord>) {
    const contents = JSON.stringify(entries);
    if (Buffer.byteLength(contents) > 16 * 1024 * 1024) throw new Error('Maintenance journal full');
    const temporary = path.join(directory, randomUUID() + '.tmp');
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      let published: BigIntStats;
      try {
        await handle.writeFile(contents);
        await handle.sync();
        published = await handle.stat({ bigint: true });
      } finally { await handle.close(); }
      await fs.rename(temporary, file);
      await flushLedger(published);
    } finally { await fs.rm(temporary, { force: true }); }
  }

  async function publish(record: ExitRecord) {
    const entries = await ledger();
    entries[record.stamp.receipt] = record;
    await writeLedger(entries);
  }

  async function current(stamp: MaintenanceGeneration) {
    const record = await read(stamp.receipt);
    if (!record || !matches(record.stamp, stamp)) throw new Error('Maintenance generation unavailable');
    return record;
  }

  return {
    async register(target: MaintenanceTarget, machine: MaintenanceMachine, observer: string, registrarToken: string) {
      const stamp = generationFor(target, machine, observer);
      return transaction(async () => {
        if (!registrarToken.trim()) throw new Error('Missing registrar identity');
        if (await read(stamp.receipt)) throw new Error('Maintenance receipt already registered');
        await publish({
          version: 1,
          stamp,
          receiptId: target.receipt.receiptId,
          botId: target.receipt.botId,
          workspaceKey: workspaceKeyFor(target.receipt),
          registrarTokenHash: hash([registrarToken]),
          predecessor: null,
          exit: 'pending',
        });
        return stamp;
      });
    },
    async load(target: MaintenanceTarget, machine: MaintenanceMachine) {
      const key = receiptKey(target);
      return transaction(async () => {
        const record = await read(key);
        if (!machine.bootId.trim() || !record || record.stamp.machine !== hash([machine.machineId]))
          throw new Error('Maintenance generation unavailable');
        return record;
      });
    },
    async seal(stamp: MaintenanceGeneration, reason: Exclude<ExitRecord['exit'], 'pending'>) {
      return transaction(async () => {
        const record = await current(stamp);
        if (record.exit === 'pending') await publish({ ...record, exit: reason });
      });
    },
    async requirePending(stamp: MaintenanceGeneration, target: MaintenanceTarget) {
      return transaction(async () => {
        if (stamp.receipt !== receiptKey(target) || stamp.target !== hostKey(target) || (await current(stamp)).exit !== 'pending')
          throw new Error('Host generation is not pending');
      });
    },
    async requireRegistrar(stamp: MaintenanceGeneration, token: string) {
      return transaction(async () => {
        if ((await current(stamp)).registrarTokenHash !== hash([token])) throw new Error('Maintenance registrar changed');
      });
    },
    async requireExit(stamp: MaintenanceGeneration) {
      return transaction(async () => {
        if ((await current(stamp)).exit === 'pending') throw new Error('Old process tree still unverified');
      });
    },
    async launchInitial<T>(launch: (bind: BindRecoveredMaintenance) => Promise<T>, coldStart?: MaintenanceColdStartLaunch) {
      return transaction(async () => {
        const entries = await ledger();
        const recover: { record: ExitRecord; target: MaintenanceTarget; exit: ProvenMaintenanceExit }[] = [];
        const retire: { record: ExitRecord; exit: ProvenMaintenanceExit }[] = [];
        const held: { record: ExitRecord; exit: ExitRecord['exit'] }[] = [];
        for (const record of Object.values(entries)) {
          if (!coldStart) {
            held.push({ record, exit: record.exit });
            continue;
          }
          const exit = record.exit === 'pending' ? await coldStart.prove(record.stamp) : record.exit;
          if (!exit) {
            held.push({ record, exit: record.exit });
            continue;
          }
          const state = coldStart.classify({ receiptId: record.receiptId, botId: record.botId, stamp: record.stamp });
          const target = state.state === 'live'
            ? state.targets.find(candidate => isValidMaintenanceTarget(candidate)
              && candidate.receipt.receiptId === record.receiptId && candidate.receipt.botId === record.botId
              && receiptKey(candidate) === record.stamp.receipt && hostKey(candidate) === record.stamp.target
              && candidate.ownerGeneration === record.stamp.ownerGeneration)
            : undefined;
          if (state.state === 'absent') retire.push({ record, exit });
          else if (target) recover.push({ record, target, exit });
          else held.push({ record, exit });
        }
        let bound = false;
        const launched = await launch(async (host, ownerGeneration, observerId, beforePublish) => {
          if (bound) throw new Error('Maintenance generation already bound');
          bound = true;
          let sealedHeld = false;
          for (const { record, exit } of held) {
            if (exit !== record.exit) {
              entries[record.stamp.receipt] = { ...record, exit };
              sealedHeld = true;
            }
          }
          for (const { record, exit } of retire) {
            entries[record.stamp.receipt] = { ...record, exit };
          }
          if (!recover.length) {
            if (retire.length || sealedHeld) await writeLedger(entries);
            return [];
          }
          const next = recover.map(({ record, target }) => {
            const successor = { ...target, host, ownerGeneration };
            const stamp = generationFor(successor, coldStart!.machine, observerId);
            if (stamp.instance === record.stamp.instance || (stamp.boot === record.stamp.boot && stamp.birth === record.stamp.birth))
              throw new Error('Unsafe maintenance handover');
            entries[record.stamp.receipt] = { ...record, stamp, predecessor: record.stamp.generation, exit: 'pending' };
            return { target: successor, stamp };
          });
          beforePublish?.(next);
          await writeLedger(entries);
          return next;
        });
        if (recover.length && !bound) throw new Error('Recovered maintenance receipts were not bound');
        const summary = (record: ExitRecord, exit: ExitRecord['exit']) => ({ receipt: record.stamp.receipt, exit });
        if (retire.length) {
          for (const { record } of retire) delete entries[record.stamp.receipt];
          await writeLedger(entries);
          coldStart!.retired(retire.map(({ record, exit }) => summary(record, exit)));
        }
        if (recover.length) coldStart!.recovered(recover.map(({ record, exit }) => summary(record, exit)));
        if (held.length && coldStart) coldStart.held(held.map(({ record, exit }) => summary(record, exit)));
        return launched;
      });
    },
    async launchSuccessors<T>(
      prior: readonly { stamp: MaintenanceGeneration; target: MaintenanceTarget }[], machine: MaintenanceMachine,
      launch: (bind: (host: MaintenanceTarget['host'], generation: number, observerId: string,
        beforePublish?: (stamps: MaintenanceGeneration[]) => void) => Promise<MaintenanceGeneration[]>) => Promise<T>,
      retained: readonly MaintenanceGeneration[] = [],
    ) {
      return transaction(async () => {
        const entries = await ledger();
        const first = prior[0]?.stamp;
        if (!first || !machine.bootId || first.machine !== hash([machine.machineId])) throw new Error('Unknown maintenance machine');
        const keys = new Set(prior.map(p => p.stamp.receipt));
        if (keys.size !== prior.length) throw new Error('Duplicate maintenance receipt');
        const retainedKeys = new Set<string>();
        for (const stamp of retained) {
          const record = entries[stamp.receipt];
          if (!record || !matches(record.stamp, stamp) || record.exit === 'pending' || stamp.observer !== first.observer)
            throw new Error('Retained maintenance receipt is not settled');
          retainedKeys.add(stamp.receipt);
        }
        for (const record of Object.values(entries)) {
          if (record.stamp.observer === first.observer && !keys.has(record.stamp.receipt) && !retainedKeys.has(record.stamp.receipt))
            throw new Error('Incomplete maintenance handover');
        }
        for (const { stamp, target } of prior) {
          const record = entries[stamp.receipt];
          if (!record || !matches(record.stamp, stamp) || record.exit === 'pending' || stamp.observer !== first.observer
            || receiptKey(target) !== stamp.receipt || hostKey(target) !== stamp.target)
            throw new Error('Old process tree still unverified');
        }
        let bound = false;
        return launch(async (host, ownerGeneration, observerId, beforePublish) => {
          if (bound) throw new Error('Maintenance generation already bound');
          bound = true;
          const next = prior.map(({ stamp, target }) => {
            const successor = generationFor({ ...target, host, ownerGeneration }, machine, observerId);
            if (successor.instance === stamp.instance || (successor.boot === stamp.boot && successor.birth === stamp.birth))
              throw new Error('Unsafe maintenance handover');
            entries[stamp.receipt] = { ...entries[stamp.receipt]!, stamp: successor, predecessor: stamp.generation, exit: 'pending' };
            return successor;
          });
          beforePublish?.(next);
          await writeLedger(entries);
          return next;
        });
      });
    },
    async listObserverReceipts(observer: string) {
      return transaction(async () => Object.values(await ledger()).filter(r => r.stamp.observer === observer)
        .map(({ receiptId, botId, stamp }) => ({ receiptId, botId, stamp })));
    },
    async discardUnpublished(stamp: MaintenanceGeneration, absentUnderOwnerLock: (id: string, botId: string) => boolean) {
      return transaction(async () => {
        const record = await current(stamp);
        if (record.predecessor !== null || !absentUnderOwnerLock(record.receiptId, record.botId)) return false;
        const entries = await ledger();
        delete entries[stamp.receipt];
        await writeLedger(entries);
        return true;
      });
    },
    async forgetTerminal(stamp: MaintenanceGeneration, terminal: 'completed' | 'cancelled' | 'failed', backupRemaining: boolean) {
      return transaction(async () => {
        const record = await current(stamp);
        if (!['completed', 'failed', 'cancelled'].includes(terminal) || backupRemaining || record.exit === 'pending') return false;
        const entries = await ledger();
        delete entries[stamp.receipt];
        await writeLedger(entries);
        return true;
      });
    },
    async requireWriter(stamp: MaintenanceGeneration, target: MaintenanceTarget, machine: MaintenanceMachine, registrarToken: string) {
      return transaction(async () => {
        const record = await current(stamp);
        if (target.ownerGeneration !== stamp.ownerGeneration || record.registrarTokenHash !== hash([registrarToken]) || record.predecessor === null || record.exit !== 'pending' || stamp.target !== hostKey(target)
          || stamp.receipt !== receiptKey(target) || stamp.machine !== hash([machine.machineId])
          || stamp.boot !== hash([machine.bootId])) throw new Error('Writer has no maintenance handover');
      });
    },
    async verifyWriter(stamp: MaintenanceGeneration, target: MaintenanceTarget, machine: MaintenanceMachine, registrarToken: string): Promise<'ok' | 'hold'> {
      return transaction(async () => {
        const entries = await ledger();
        const record = entries[stamp.receipt];
        if (!record || !matches(record.stamp, stamp)) throw new Error('Maintenance generation superseded');
        if (target.ownerGeneration !== stamp.ownerGeneration || record.registrarTokenHash !== hash([registrarToken]) || record.predecessor === null || record.exit !== 'pending' || stamp.target !== hostKey(target)
          || stamp.receipt !== receiptKey(target) || stamp.machine !== hash([machine.machineId])
          || stamp.boot !== hash([machine.bootId])) throw new Error('Writer has no maintenance handover');
        const targetWorkspaceKey = workspaceKeyFor(target.receipt);
        const recordWorkspaceKey = record.workspaceKey ?? targetWorkspaceKey;
        const blocked = Object.values(entries).some(
          (other) =>
            other.stamp.receipt !== stamp.receipt &&
            (other.workspaceKey ? other.workspaceKey === recordWorkspaceKey : other.botId === record.botId) &&
            other.exit === 'pending' &&
            other.stamp.observer !== stamp.observer,
        );
        return blocked ? 'hold' : 'ok';
      });
    },
    async hasProvenReceiptExit(target: MaintenanceTarget['receipt'], registrarToken: string): Promise<boolean> {
      return transaction(async () => {
        if (!registrarToken.trim()) return false;
        const key = hash([
          target.profileIdentity,
          target.ownerId,
          target.botId,
          target.receiptId,
          ...processFields(target.registrar),
        ]);
        const record = (await ledger())[key];
        return Boolean(
          record &&
            record.receiptId === target.receiptId &&
            record.botId === target.botId &&
            record.registrarTokenHash === hash([registrarToken]) &&
            record.exit !== 'pending',
        );
      });
    },
  };
}
