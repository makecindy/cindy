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

describe('partnerTaskDoneAckStore', () => {
  beforeEach(() => {
    window.localStorage.clear();
    setDataOwnerGeneration('owner-a', 1);
    resetPartnerTaskDoneAckForTests();
  });

  it('records monotonic task-domain watermarks without clamping up to local wall clock and isolates owners', () => {
    const listener = vi.fn();
    const off = subscribePartnerTaskDoneAck(listener);

    expect(acknowledgePartnerTaskDone('owner-a', '["teammate","cindy"]', 5_000)).toBe(true);
    expect(getPartnerTaskDoneAckMap('owner-a')['["teammate","cindy"]']).toBe(5_000);
    expect(getPartnerTaskDoneAckMap('owner-b')['["teammate","cindy"]']).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);

    expect(acknowledgePartnerTaskDone('owner-a', '["teammate","cindy"]', 4_500)).toBe(false);
    expect(getPartnerTaskDoneAckMap('owner-a')['["teammate","cindy"]']).toBe(5_000);
    expect(listener).toHaveBeenCalledTimes(1);

    expect(acknowledgePartnerTaskDone('owner-a', '["teammate","cindy"]', 6_000)).toBe(true);
    expect(getPartnerTaskDoneAckMap('owner-a')['["teammate","cindy"]']).toBe(6_000);
    expect(listener).toHaveBeenCalledTimes(2);
    off();
  });

  it('persists and rehydrates per-owner acknowledgements from sidebar owner storage', () => {
    const key = sidebarOwnerStorageKey('sidebar.partnerTaskDoneAck.v1', 'owner-a');
    const partnerKey = JSON.stringify(['dev-1', 'bot-2']);
    window.localStorage.setItem(key, JSON.stringify({ [partnerKey]: 9_000 }));

    expect(getPartnerTaskDoneAckMap('owner-a')[partnerKey]).toBe(9_000);
    expect(acknowledgePartnerTaskDone('owner-a', partnerKey, 8_500)).toBe(false);
    expect(acknowledgePartnerTaskDone('owner-a', partnerKey, 9_500)).toBe(true);

    resetPartnerTaskDoneAckForTests();
    expect(getPartnerTaskDoneAckMap('owner-a')[partnerKey]).toBe(9_500);
  });
});
