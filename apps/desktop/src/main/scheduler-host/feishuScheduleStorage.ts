import { readRunDeliveries, deliverySummary, readScheduleGrant, writeScheduleGrant } from './feishuDeliveryStore.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { DrizzleScheduleStorage as SharedScheduleStorage } from './storage.js';

export class FeishuScheduleStorage extends SharedScheduleStorage {
  override async delete(id: string) {
    const owner = getCurrentDbClientSnapshot();
    await super.delete(id);
    if (owner && owner === getCurrentDbClientSnapshot() && readScheduleGrant(id)) await writeScheduleGrant(id, null, () => {
      if (owner !== getCurrentDbClientSnapshot()) throw new Error('CARD_ACCOUNT_CHANGED');
    });
  }
  override async listRuns(...args: Parameters<SharedScheduleStorage['listRuns']>) {
    const owner = getCurrentDbClientSnapshot();
    const rows = await super.listRuns(...args);
    if (!owner || owner !== getCurrentDbClientSnapshot()) return rows;
    const read = readRunDeliveries();
    return rows.map(row => {
      const result = read(row.id);
      if (!result) return row;
      // Keep delivery history visible on older remote/mobile clients using the existing result field.
      const summary = deliverySummary(result);
      return { ...row, feishuNeedsConfirmation: Object.values(result).includes('CONFIRM'),
        resultText: [summary, row.resultText].filter(Boolean).join('\n\n') };
    });
  }
}
