import { applyRemoteSessionActivity, clearRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { afterEach, describe, expect, it } from 'vitest';

import { aggregateDeviceLamps } from '../deviceChips';

describe('aggregateDeviceLamps', () => {
  afterEach(() => clearRemoteSessionActivity());

  it('keeps local unread state off a remote row with the same ID', () => {
    const lamps = aggregateDeviceLamps([{ id: 'same' }, { id: 'same', deviceLinkDeviceId: 'mbp' }], {
      runningSessionIds: new Set(), notifications: new Set(['same']),
      attentionKinds: new Map([['same', 'done']]), urgentSessionIds: new Set(),
    });
    expect(lamps.get('local')?.dotTone).toBe('done');
    expect(lamps.get('mbp')?.dotTone).toBeNull();
  });
  it('reports each device from its own tasks only', () => {
    applyRemoteSessionActivity('mbp', { sessionId: 'mbp-error', phase: 'error', attention: true, compactDetail: '' });
    applyRemoteSessionActivity('mbp', { sessionId: 'mbp-done', phase: 'completed', attention: true, compactDetail: '' });
    const lamps = aggregateDeviceLamps(
      [
        { id: 'local-running' },
        { id: 'mbp-error', deviceLinkDeviceId: 'mbp' },
        { id: 'mbp-done', deviceLinkDeviceId: 'mbp' },
        { id: 'studio-idle', deviceLinkDeviceId: 'studio' },
      ],
      {
        runningSessionIds: new Set(['local-running']),
        notifications: new Set(),
        attentionKinds: new Map(),
        urgentSessionIds: new Set(),
      },
    );
    expect(Object.fromEntries(lamps)).toEqual({
      local: { running: true, dotTone: null },
      mbp: { running: false, dotTone: 'error' },
      studio: { running: false, dotTone: null },
    });
  });
});
