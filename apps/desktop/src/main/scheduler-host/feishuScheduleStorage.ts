import { pruneOrphanScheduleGrants, readRunDeliveries, deliverySummary, inspectScheduleGrant, writeScheduleGrant } from './feishuDeliveryStore.js';
import {
  groupDeliverySummary,
  inspectGroupScheduleGrant,
  pruneOrphanGroupScheduleGrants,
  readGroupRunDeliveries,
  sameGroupDelivery,
  writeGroupScheduleGrant,
} from './cindyGroupDeliveryStore.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { DrizzleScheduleStorage as SharedScheduleStorage } from './storage.js';

/** How many orphan grants one write boundary may clean before yielding. */
const ORPHAN_SWEEP_LIMIT = 16;

/**
 * Per-instance request admission and outstanding cleanup debt. These live beside
 * the class instead of on it so the subclass keeps the base storage's structural
 * shape (Desktop types the shared storage as its own subclass).
 *
 * The debt carries a generation: a sweep that started with an older generation
 * must not clear a newer debt registered by a concurrent delete while it was
 * waiting for the ledger lock.
 */
const cleanupAdmission = new WeakMap<object, () => void>();
const sweepPending = new WeakMap<object, number>();
let sweepGeneration = 0;

function markSweepPending(storage: object): void {
  sweepGeneration += 1;
  sweepPending.set(storage, sweepGeneration);
}

function assertCleanup(storage: object): void {
  cleanupAdmission.get(storage)?.();
}

/**
 * Finish a grant cleanup that an earlier delete could not perform. Runs at the
 * start of a write, when the profile hold that refused it is gone; bounded so a
 * large ledger cannot stall that write.
 */
async function sweepOrphanGrants(storage: object): Promise<void> {
  const generation = sweepPending.get(storage);
  if (generation === undefined) return;
  try {
    assertCleanup(storage);
    const feishu = await pruneOrphanScheduleGrants(() => assertCleanup(storage), ORPHAN_SWEEP_LIMIT);
    const cindyGroup = await pruneOrphanGroupScheduleGrants(() => assertCleanup(storage), ORPHAN_SWEEP_LIMIT);
    // This answer only covers the ledger snapshot from when the sweep started.
    // A concurrent delete may have registered a newer debt while we waited for
    // the lock; only the same generation may be cleared.
    if (feishu.settled && cindyGroup.settled && sweepPending.get(storage) === generation) sweepPending.delete(storage);
  } catch {
    // Still held or still changing accounts: keep the debt for the next write.
    // A newer registration keeps its own generation; nothing to rewrite here.
  }
}

export class FeishuScheduleStorage extends SharedScheduleStorage {
  constructor(
    getDb: ConstructorParameters<typeof SharedScheduleStorage>[0],
    broadcast: ConstructorParameters<typeof SharedScheduleStorage>[1],
    withReplanRequestLimit?: ConstructorParameters<typeof SharedScheduleStorage>[2],
    assertWrite?: ConstructorParameters<typeof SharedScheduleStorage>[3],
    /**
     * Host-only strict admission for the grant ledger. The SQL guard stops at
     * the delete's commit, but the file write belongs to the same request, so a
     * hold or disconnect that lands after the row is gone must stop it too.
     * Desktop passes nothing and keeps its existing in-process semantics.
     */
    assertCleanupAdmitted?: () => void,
  ) {
    super(getDb, broadcast, withReplanRequestLimit, assertWrite);
    if (assertCleanupAdmitted) {
      cleanupAdmission.set(this, assertCleanupAdmitted);
      // Host start: finish any orphan left by a crash or by a refused delete.
      // Desktop keeps its existing lazy behavior with no admission callback.
      markSweepPending(this);
    }
  }

  override async insert(...args: Parameters<SharedScheduleStorage['insert']>) {
    await sweepOrphanGrants(this);
    return super.insert(...args);
  }

  override async update(...args: Parameters<SharedScheduleStorage['update']>) {
    await sweepOrphanGrants(this);
    const [id, patch] = args;
    if (!Object.hasOwn(patch, 'groupDelivery')) return super.update(...args);
    // Any change of delivery target (on, off, or another route) revokes earlier
    // consent. The fingerprint ignores revision and time, so a kept grant would
    // approve the same route restored later without consent (A→off→A or A→B→A).
    const owner = getCurrentDbClientSnapshot();
    const check = () => {
      if (!owner || owner !== getCurrentDbClientSnapshot()) throw new Error('GROUP_ACCOUNT_CHANGED');
      assertCleanup(this);
    };
    const revoke = () => writeGroupScheduleGrant(id, null, check, undefined, { assertWritable: check });
    const lookup = inspectGroupScheduleGrant(id);
    const changed = Boolean(lookup.grant || (!lookup.readable && patch.groupDelivery))
      && !sameGroupDelivery((await this.get(id))?.groupDelivery, patch.groupDelivery ?? undefined);
    // Setting a target fails closed, including on an unreadable ledger.
    if (changed && patch.groupDelivery) {
      check();
      await revoke();
    }
    const saved = await super.update(...args);
    // Turning it off is never blocked by the ledger; a grant left here is revoked on re-enable.
    if (changed && !patch.groupDelivery && saved && !saved.groupDelivery) {
      try {
        check();
        await revoke();
      } catch {
        // Re-enabling revokes it before the route can deliver again.
      }
    }
    return saved;
  }

  override async insertRun(...args: Parameters<SharedScheduleStorage['insertRun']>) {
    await sweepOrphanGrants(this);
    return super.insertRun(...args);
  }

  override async delete(id: string) {
    await sweepOrphanGrants(this);
    const owner = getCurrentDbClientSnapshot();
    await super.delete(id);
    if (!owner || owner !== getCurrentDbClientSnapshot()) {
      markSweepPending(this);
      return;
    }
    const grant = inspectScheduleGrant(id);
    const groupGrant = inspectGroupScheduleGrant(id);
    if (!grant.readable || !groupGrant.readable) {
      // An unreadable ledger hides whether this plan still has a grant. Register
      // the debt instead of assuming there was nothing to clean.
      markSweepPending(this);
    }
    const check = () => {
      if (owner !== getCurrentDbClientSnapshot()) throw new Error('CARD_ACCOUNT_CHANGED');
      assertCleanup(this);
    };
    if (grant.readable && grant.grant) {
      try {
        check();
        await writeScheduleGrant(id, null, check, undefined, { assertWritable: check });
      } catch {
        // The plan row is already gone. Leaving the grant is the safe state: the
        // bounded orphan sweep removes it as soon as a write is admitted again.
        markSweepPending(this);
      }
    }
    if (groupGrant.readable && groupGrant.grant) {
      try {
        check();
        await writeGroupScheduleGrant(id, null, check, undefined, { assertWritable: check });
      } catch {
        markSweepPending(this);
      }
    }
  }

  override async listRuns(...args: Parameters<SharedScheduleStorage['listRuns']>) {
    const owner = getCurrentDbClientSnapshot();
    const rows = await super.listRuns(...args);
    if (!owner || owner !== getCurrentDbClientSnapshot()) return rows;
    const readFeishu = readRunDeliveries();
    const readGroup = readGroupRunDeliveries();
    return rows.map(row => {
      const feishuResult = readFeishu(row.id);
      const groupResult = readGroup(row.id);
      if (!feishuResult && !groupResult) return row;
      // Keep delivery history visible on older remote/mobile clients using the existing result field.
      const summaries = [
        feishuResult ? deliverySummary(feishuResult) : '',
        groupResult ? groupDeliverySummary(groupResult) : '',
      ].filter(Boolean);
      return {
        ...row,
        ...(feishuResult ? { feishuNeedsConfirmation: Object.values(feishuResult).includes('CONFIRM') } : {}),
        ...(groupResult ? { groupNeedsConfirmation: groupResult.text === 'CONFIRM' } : {}),
        resultText: [...summaries, row.resultText].filter(Boolean).join('\n\n'),
      };
    });
  }
}
