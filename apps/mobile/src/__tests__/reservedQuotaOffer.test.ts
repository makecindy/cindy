import { describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { formatUnavailableModelGroup } from '@cindy/maker-shared/error-redaction';
import { grantReservedQuota, reservedQuotaOffer } from '../session/reservedQuotaOffer';

const held = `[MODEL_SELECTION_UNAVAILABLE] ${formatUnavailableModelGroup('', ['belowReserve'])}`;
const onPress = () => {};

describe('reserved quota on the phone', () => {
  it('asks only for the user’s own task and only when the reserve is what stopped it', () => {
    expect(reservedQuotaOffer(held, { deviceId: 'mac' }, onPress)).toMatchObject({ onPress });
    expect(reservedQuotaOffer('Network error', { deviceId: 'mac' }, onPress)).toBeNull();
    expect(reservedQuotaOffer(null, { deviceId: 'mac' }, onPress)).toBeNull();
    expect(reservedQuotaOffer(`[MODEL_SELECTION_UNAVAILABLE] ${formatUnavailableModelGroup('', ['paused'])}`, { deviceId: 'mac' }, onPress)).toBeNull();
    expect(reservedQuotaOffer(held, { deviceId: sharedTaskHostPeer('share-1', 'mac') }, onPress)).toBeNull();
    expect(reservedQuotaOffer(held, { deviceId: 'mac', agentDeviceId: 'other-mac' }, onPress)).toBeNull();
  });

  it('does not continue when the computer did not confirm', async () => {
    const invoke = vi.fn(async () => ({ granted: true, untilMs: 1 }) as unknown);
    await grantReservedQuota(invoke, 'mac', 'task-1');
    expect(invoke).toHaveBeenCalledWith('mac', 'maker:subscription-accounts', [{ action: 'use-reserve', taskId: 'task-1' }]);
    await expect(grantReservedQuota(async () => ({ accounts: [] }), 'mac', 'task-1')).rejects.toThrow();
  });
});
