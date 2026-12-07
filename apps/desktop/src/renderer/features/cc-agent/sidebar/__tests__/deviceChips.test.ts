import { describe, expect, it } from 'vitest';

import { aggregateDeviceLamps } from '../deviceChips';

describe('aggregateDeviceLamps', () => {
  it('reports each device from its own tasks only', () => {
    const lamps = aggregateDeviceLamps(
      [
        { id: 'local-running' },
        { id: 'mbp-error', deviceLinkDeviceId: 'mbp' },
        { id: 'mbp-done', deviceLinkDeviceId: 'mbp' },
        { id: 'studio-idle', deviceLinkDeviceId: 'studio' },
      ],
      {
        runningSessionIds: new Set(['local-running']),
        notifications: new Set(['mbp-error', 'mbp-done']),
        attentionKinds: new Map([
          ['mbp-error', 'error'],
          ['mbp-done', 'done'],
        ]),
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
