import { beforeEach, describe, expect, it } from 'vitest';
import { resetRouteSourceCooldownsForTests, routeSourceCooldownUntil } from '../sourceCooldown.js';
import { createModelGroupRetryFilter, recordModelGroupStartFailure } from '../startRetry.js';

const SCOPE = 'start-retry-test';
const failed = { agentKind: 'cc' as const, providerId: 'anthropic', model: 'sonnet', agentDeviceId: 'office' };
const sameSourceOtherModel = { ...failed, model: 'opus' };
const sameDeviceOtherSource = { ...failed, providerId: 'other' };
const otherDevice = { ...failed, agentDeviceId: 'mac-mini' };

describe('model group start retry', () => {
  beforeEach(() => resetRouteSourceCooldownsForTests());

  it.each([
    ['model refusal', {}, [false, true, true, true]],
    ['account unavailable', { accountUnavailable: true }, [false, false, true, true]],
    ['connection unreachable', { connectionUnreachable: true }, [false, false, true, true]],
    ['computer unavailable', { unavailableDeviceId: 'office' }, [false, false, false, true]],
  ])('keeps only candidates outside the failure for %s', (_name, failure, expected) => {
    const eligible = createModelGroupRetryFilter(failed, new Set(), failure);
    expect([failed, sameSourceOtherModel, sameDeviceOtherSource, otherDevice].map(eligible)).toEqual(expected);
  });

  it('cools the refused model without cooling the same source on another computer', () => {
    recordModelGroupStartFailure(SCOPE, failed);
    expect(routeSourceCooldownUntil(SCOPE, failed, Date.now())).not.toBeNull();
    expect(routeSourceCooldownUntil(SCOPE, otherDevice, Date.now())).toBeNull();
  });

  it('cools the whole computer when it is unavailable', () => {
    recordModelGroupStartFailure(SCOPE, failed, { unavailableDeviceId: 'office' });
    expect(routeSourceCooldownUntil(SCOPE, sameDeviceOtherSource, Date.now())).not.toBeNull();
    expect(routeSourceCooldownUntil(SCOPE, otherDevice, Date.now())).toBeNull();
  });
});
