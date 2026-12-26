import { describe, expect, it } from 'vitest';

import { isUnknownRunNowOutcome } from '../runNowOutcome';

describe('run-now outcome classification', () => {
  it('treats in-flight result-unknown and device-link timeout codes as unknown', () => {
    expect(isUnknownRunNowOutcome(new Error(
      "Error invoking remote method 'maker:schedule:run-now': Error: [RESULT_UNKNOWN] The Host took the request; its answer never arrived",
    ))).toBe(true);
    expect(isUnknownRunNowOutcome(Object.assign(new Error('[RESULT_UNKNOWN] accepted'), {
      code: 'RESULT_UNKNOWN',
    }))).toBe(true);
    expect(isUnknownRunNowOutcome(new Error(
      "Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_TIMEOUT] no invoke-result within 30000ms after first socket write",
    ))).toBe(true);
    expect(isUnknownRunNowOutcome(new Error(
      '[DEVICE_LINK_TIMEOUT] no invoke-result within 30000ms after first socket write',
    ))).toBe(true);
    expect(isUnknownRunNowOutcome(Object.assign(new Error('[REMOTE_RESULT_UNKNOWN] unconfirmed'), {
      code: 'REMOTE_RESULT_UNKNOWN',
    }))).toBe(true);
  });

  it('keeps pre-send failures and typed rejections as failures', () => {
    expect(isUnknownRunNowOutcome(new Error(
      '[DEVICE_LINK_TIMEOUT] no link-accept within 30000ms after first socket write',
    ))).toBe(false);
    expect(isUnknownRunNowOutcome(new Error(
      "Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_TIMEOUT] no link-accept within 30000ms after first socket write",
    ))).toBe(false);
    expect(isUnknownRunNowOutcome(new Error(
      '[DEVICE_LINK_BUSY] request expired before socket write within 10000ms',
    ))).toBe(false);
    expect(isUnknownRunNowOutcome(new Error(
      '[DEVICE_LINK_DEVICE_OFFLINE] peer is offline',
    ))).toBe(false);
    expect(isUnknownRunNowOutcome(new Error(
      '[DEVICE_LINK_NOT_CONNECTED] not connected to relay',
    ))).toBe(false);
    expect(isUnknownRunNowOutcome(new Error(
      '[CONNECTION_FAILED] Lost the connection to the Host; try again',
    ))).toBe(false);
    expect(isUnknownRunNowOutcome(new Error(
      '[NOT_FOUND] no schedule named [CONNECTION_FAILED]',
    ))).toBe(false);
    expect(isUnknownRunNowOutcome(Object.assign(new Error('[PRECONDITION_FAILED] held'), {
      code: 'PRECONDITION_FAILED',
    }))).toBe(false);
    expect(isUnknownRunNowOutcome(new Error('boom'))).toBe(false);
    expect(isUnknownRunNowOutcome(undefined)).toBe(false);
  });
});
