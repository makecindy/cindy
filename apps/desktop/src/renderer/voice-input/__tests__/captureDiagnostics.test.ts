import { describe, expect, it } from 'vitest';

import { captureEventDebugDetails } from '../captureDiagnostics';

describe('captureEventDebugDetails', () => {
  it('keeps numbers and booleans and drops device names, identifiers and nested settings', () => {
    expect(captureEventDebugDetails({
      label: 'USB headset',
      sampleRate: 48_000,
      echoCancellation: true,
      latency: Number.NaN,
      reason: 'raw reason',
      settings: { deviceId: 'secret-device', groupId: 'secret-group' },
      tracks: [{ label: 'USB headset' }],
    })).toEqual({ sampleRate: 48_000, echoCancellation: true });
  });

  it('returns an empty record without details', () => {
    expect(captureEventDebugDetails()).toEqual({});
  });
});
