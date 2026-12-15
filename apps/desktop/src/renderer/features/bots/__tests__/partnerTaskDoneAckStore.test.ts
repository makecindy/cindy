// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  acknowledgePartnerTaskDone,
  getPartnerTaskDoneAckMap,
  resetPartnerTaskDoneAckForTests,
  subscribePartnerTaskDoneAck,
} from '../partnerTaskDoneAckStore';
import { sidebarOwnerStorageKey } from '@/lib/sidebarOwnerStorage';
import { partnerTaskDoneAckKey } from '@cindy/maker-shared/teammate-status';

describe('partnerTaskDoneAckStore', () => {
  beforeEach(() => {
    window.localStorage.clear();
    setDataOwnerGeneration('owner-a', 1);
    resetPartnerTaskDoneAckForTests();
  });

  it('records completion identities in one notification, ignores repeats and isolates owners', () => {
    const listener = vi.fn();
    const off = subscribePartnerTaskDoneAck(listener);

    const partner = '["teammate","cindy"]';
    const key = partnerTaskDoneAckKey(partner, 'fast:5000');
    expect(acknowledgePartnerTaskDone('owner-a', partner, ['fast:5000', 'slow:500'])).toBe(true);
    expect(getPartnerTaskDoneAckMap('owner-a')[key]).toBeGreaterThan(0);
    expect(getPartnerTaskDoneAckMap('owner-b')[key]).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);

    expect(acknowledgePartnerTaskDone('owner-a', partner, ['fast:5000'])).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);

    expect(acknowledgePartnerTaskDone('owner-a', partner, ['slow:600'])).toBe(true);
    expect(Object.keys(getPartnerTaskDoneAckMap('owner-a'))).toHaveLength(3);
    expect(listener).toHaveBeenCalledTimes(2);
    off();
  });

  it('persists and rehydrates per-owner acknowledgements from sidebar owner storage', () => {
    const key = sidebarOwnerStorageKey('sidebar.partnerTaskDoneAck.v2', 'owner-a');
    const partnerKey = JSON.stringify(['dev-1', 'bot-2']);
    const completionKey = partnerTaskDoneAckKey(partnerKey, 'task:9000');
    window.localStorage.setItem(key, JSON.stringify({ [completionKey]: 9_000 }));

    expect(getPartnerTaskDoneAckMap('owner-a')[completionKey]).toBe(9_000);
    expect(acknowledgePartnerTaskDone('owner-a', partnerKey, ['task:9000'])).toBe(false);
    expect(acknowledgePartnerTaskDone('owner-a', partnerKey, ['task:500'])).toBe(true);

    resetPartnerTaskDoneAckForTests();
    expect(getPartnerTaskDoneAckMap('owner-a')[completionKey]).toBe(9_000);
    expect(getPartnerTaskDoneAckMap('owner-a')[partnerTaskDoneAckKey(partnerKey, 'task:500')]).toBeGreaterThan(0);
  });
});
