import { describe, expect, it, vi } from 'vitest';
import { ServerApiError, type ApiFetchOptions } from '../../serverApiClient.js';
import { createCloudComputerClient, type CloudComputerFetch } from '../cloudComputerClient.js';
import {
  hasActiveReconnectWindow,
  isCloudComputerTransitioning,
  isLikelyLostAuth,
} from '../../../shared/cloudComputer.js';

const COMPUTER_UUID = '11111111-2222-4333-8444-555555555555';
const OP_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function createMockFetch(impl: (path: string, options: ApiFetchOptions) => Promise<unknown>) {
  const spy = vi.fn(impl);
  const fetchApi: CloudComputerFetch = <T>(path: string, options: ApiFetchOptions) =>
    spy(path, options) as Promise<T>;
  return { spy, fetchApi };
}

describe('createCloudComputerClient', () => {
  it('parses active cloud computers and filters deleted/cancelled entries', async () => {
    const { fetchApi } = createMockFetch(async () => ({
      maxComputers: 3,
      deliveryMode: 'enterprise',
      machines: [
        {
          id: 'req-1',
          computerId: COMPUTER_UUID,
          deviceId: 'dev-cloud-1',
          name: '研发云主机',
          runtime: 'desktop',
          region: 'sg',
          location: { id: 'sg', name: 'Singapore', nameZh: '新加坡' },
          specs: { cpu: 4, ramGb: 8, diskGb: 80, transferGb: 2000, publicIpv4: true, billingPolicy: 'monthly-prepaid' },
          monthlyPrice: 99,
          priceCurrency: 'CNY',
          status: 'linked',
          power: { state: 'running', revision: 2, failed: false, companyFunded: false },
          billing: {
            autoRenew: true,
            ceiling: 99,
            revision: 1,
            termEnd: '2026-12-31T00:00:00.000Z',
            renewalPrice: 99,
            lastStatus: 'succeeded',
            lastCompanyPaid: false,
          },
          reconnect: { expiresAt: null },
        },
        {
          id: 'req-deleted',
          runtime: 'desktop',
          region: 'sg',
          monthlyPrice: 99,
          priceCurrency: 'CNY',
          status: 'deleted',
        },
      ],
    }));

    const client = createCloudComputerClient({ fetchApi, baseUrl: () => 'https://api.example.test' });
    const res = await client.list();
    expect(res.supported).toBe(true);
    expect(res.maxComputers).toBe(3);
    expect(res.machines).toHaveLength(1);
    expect(res.machines[0]).toMatchObject({
      computerId: COMPUTER_UUID,
      deviceId: 'dev-cloud-1',
      name: '研发云主机',
      location: { id: 'sg', nameZh: '新加坡' },
      power: { state: 'running', revision: 2 },
    });
    expect(isLikelyLostAuth(res.machines[0]!, false)).toBe(true);
    expect(isLikelyLostAuth(res.machines[0]!, true)).toBe(false);
    expect(isCloudComputerTransitioning(res.machines[0]!)).toBe(false);
  });

  it('treats 403/404 as unsupported without throwing', async () => {
    const { fetchApi } = createMockFetch(async () => {
      throw new ServerApiError('FORBIDDEN', 403, 'not org member');
    });
    const client = createCloudComputerClient({ fetchApi, baseUrl: () => 'https://api.example.test' });
    await expect(client.list()).resolves.toEqual({ supported: false, machines: [], maxComputers: 0 });
  });

  it('validates power inputs and preserves a distinct error for a server state conflict', async () => {
    const { spy, fetchApi } = createMockFetch(async () => ({ id: OP_UUID, status: 'pending' }));
    const client = createCloudComputerClient({ fetchApi, baseUrl: () => 'https://api.example.test' });

    await expect(
      client.power({ computerId: 'not-a-uuid', action: 'start', operationId: OP_UUID, revision: 0 }),
    ).rejects.toThrow('[INVALID_PARAMS]');
    await expect(
      client.power({ computerId: COMPUTER_UUID, action: 'destroy', operationId: OP_UUID, revision: 0 }),
    ).rejects.toThrow('[INVALID_PARAMS]');

    const ok = await client.power({
      computerId: COMPUTER_UUID,
      action: 'stop',
      operationId: OP_UUID,
      revision: 3,
    });
    expect(ok).toEqual({ id: OP_UUID, status: 'pending' });
    expect(spy).toHaveBeenCalledWith(
      `/api/model-access/personal/cloud-computer/computers/${COMPUTER_UUID}/power`,
      expect.objectContaining({
        method: 'POST',
        body: { action: 'stop', operationId: OP_UUID, revision: 3 },
      }),
    );

    spy.mockRejectedValueOnce(new ServerApiError('CLOUD_POWER_CHANGED', 409, 'state changed'));
    await expect(
      client.power({ computerId: COMPUTER_UUID, action: 'start', operationId: OP_UUID, revision: 3 }),
    ).rejects.toMatchObject({
      code: 'CLOUD_COMPUTER_STATE_CHANGED',
      message: '[CLOUD_COMPUTER_STATE_CHANGED] state changed',
    });
  });

  it('validates reconnect computerId and returns expiresAt window', async () => {
    const expiresAt = '2026-12-02T03:00:00.000Z';
    const { fetchApi } = createMockFetch(async () => ({ reconnect: { expiresAt } }));
    const client = createCloudComputerClient({ fetchApi, baseUrl: () => 'https://api.example.test' });

    await expect(client.reconnect('bad-id')).rejects.toThrow('[INVALID_PARAMS]');
    const res = await client.reconnect(COMPUTER_UUID);
    expect(res).toEqual({ expiresAt });
    expect(hasActiveReconnectWindow({ reconnect: { expiresAt } }, Date.parse('2026-12-02T02:50:00.000Z'))).toBe(true);
    expect(hasActiveReconnectWindow({ reconnect: { expiresAt } }, Date.parse('2026-12-02T03:05:00.000Z'))).toBe(false);
  });
});
