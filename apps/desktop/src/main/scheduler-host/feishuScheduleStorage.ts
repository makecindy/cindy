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
import { readRunNotificationSummaries } from './runNotificationStoreCore.js';
import { DrizzleScheduleStorage as SharedScheduleStorage } from './storage.js';

const ORPHAN_SWEEP_LIMIT = 16;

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

async function sweepOrphanGrants(storage: object): Promise<void> {
  const generation = sweepPending.get(storage);
  if (generation === undefined) return;
  try {
    assertCleanup(storage);
    const feishu = await pruneOrphanScheduleGrants(() => assertCleanup(storage), ORPHAN_SWEEP_LIMIT);
    const cindyGroup = await pruneOrphanGroupScheduleGrants(() => assertCleanup(storage), ORPHAN_SWEEP_LIMIT);
    if (feishu.settled && cindyGroup.settled && sweepPending.get(storage) === generation) sweepPending.delete(storage);
  } catch {
  }
}

export class FeishuScheduleStorage extends SharedScheduleStorage {
  constructor(
    getDb: ConstructorParameters<typeof SharedScheduleStorage>[0],
    broadcast: ConstructorParameters<typeof SharedScheduleStorage>[1],
    withReplanRequestLimit?: ConstructorParameters<typeof SharedScheduleStorage>[2],
    assertWrite?: ConstructorParameters<typeof SharedScheduleStorage>[3],
    assertCleanupAdmitted?: () => void,
    replyOrigins?: ConstructorParameters<typeof SharedScheduleStorage>[4],
    modelGroupExists?: ConstructorParameters<typeof SharedScheduleStorage>[5],
  ) {
    super(getDb, broadcast, withReplanRequestLimit, assertWrite, replyOrigins, modelGroupExists);
    if (assertCleanupAdmitted) {
      cleanupAdmission.set(this, assertCleanupAdmitted);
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
    const owner = getCurrentDbClientSnapshot();
    const check = () => {
      if (!owner || owner !== getCurrentDbClientSnapshot()) throw new Error('GROUP_ACCOUNT_CHANGED');
      assertCleanup(this);
    };
    const revoke = () => writeGroupScheduleGrant(id, null, check, undefined, { assertWritable: check });
    const lookup = inspectGroupScheduleGrant(id);
    const changed = Boolean(lookup.grant || (!lookup.readable && patch.groupDelivery))
      && !sameGroupDelivery((await this.get(id))?.groupDelivery, patch.groupDelivery ?? undefined);
    if (changed && patch.groupDelivery) {
      check();
      await revoke();
    }
    const saved = await super.update(...args);
    if (changed && !patch.groupDelivery && saved && !saved.groupDelivery) {
      try {
        check();
        await revoke();
      } catch {
      }
    }
    return saved;
  }

  override async insertRun(...args: Parameters<SharedScheduleStorage['insertRun']>) {
    await sweepOrphanGrants(this);
    return super.insertRun(...args);
  }

  override async pruneExpiredSchedules(...args: Parameters<SharedScheduleStorage['pruneExpiredSchedules']>) {
    const owner = getCurrentDbClientSnapshot();
    const ids = await super.pruneExpiredSchedules(...args);
    if (ids.length) markSweepPending(this);
    if (owner && owner === getCurrentDbClientSnapshot()) await sweepOrphanGrants(this);
    return ids;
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
    const readNotification = readRunNotificationSummaries();
    return rows.map(row => {
      const feishuResult = readFeishu(row.id);
      const groupResult = readGroup(row.id);
      const notification = readNotification(row.id);
      if (!feishuResult && !groupResult && !notification) return row;
      const summaries = [
        feishuResult ? deliverySummary(feishuResult) : '',
        groupResult ? groupDeliverySummary(groupResult) : '',
        notification,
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
