import { describe, expect, it, vi } from 'vitest';
import { ServerApiError, type ApiFetchOptions } from '../../serverApiClient.js';
import { createCloudComputerClient, type CloudComputerFetch } from '../cloudComputerClient.js';
import {
  hasActiveReconnectWindow,
  isCloudComputerTransitioning,
  isCloudHostUpdateInProgress,
  isLikelyLostAuth,
  parseCloudHostUpdateRequest,
  parseCloudHostUpdateResponse,
  parseCloudHostUpdateStatusResponse,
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
  it('locates a unique restored device privately in fresh owner receipts', async () => {
    const digest = '0edf7b53d8b2e069a181abc44ac9e66e168eb932488e99b0b131751894db260d';
    const machine = { id: OP_UUID, computerId: COMPUTER_UUID, monthlyPrice: 1, status: 'linked',
      deviceId: 'replacement', modelSourceHashes: [digest] };
    const { spy, fetchApi } = createMockFetch(async () => ({ machines: [machine] }));
    const client = createCloudComputerClient({ fetchApi });
    expect(await client.restoredModel('retired')).toEqual({ deviceId: 'replacement' });
    expect(spy).toHaveBeenCalledWith('/api/model-access/personal/cloud-computer/requests',
      expect.objectContaining({ cache: 'no-store' }));
    expect(JSON.stringify(spy.mock.calls)).not.toContain(digest);
    expect(JSON.stringify(spy.mock.calls)).not.toContain('retired');
    const ordinary = await client.list();
    expect(await client.restoredModel('share:other')).toEqual({ deviceId: null });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(ordinary.machines[0]).not.toHaveProperty('modelSourceHashes');
    for (const machines of [
      [machine, machine], [{ ...machine, status: 'retired' }], [{ ...machine, deviceId: 'share:abc' }],
      [{ ...machine, modelSourceHashes: [digest, 1] }], [{ ...machine, modelSourceHashes: undefined }],
      [{ ...machine, computerId: undefined }], [{ ...machine, modelSourceHashes: ['b'.repeat(64)] }],
    ]) {
      spy.mockResolvedValueOnce({ machines });
      expect(await client.restoredModel('retired')).toEqual({ deviceId: null });
    }
  });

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

describe('cloud Host update', () => {
  const HOST_UPDATE_PATH = `/api/model-access/personal/cloud-computer/computers/${COMPUTER_UUID}/host-update`;

  it('parses the status answer and drops what the dialog cannot show', () => {
    expect(
      parseCloudHostUpdateStatusResponse({
        available: true,
        reason: null,
        latest: { version: '0.1.160' },
        operation: {
          id: OP_UUID,
          status: 'running',
          fromVersion: '0.1.146',
          toVersion: '0.1.160',
          message: null,
          requestedAt: '2026-12-07T01:00:00.000Z',
          finishedAt: null,
        },
      }),
    ).toEqual({
      supported: true,
      available: true,
      reason: null,
      latest: { version: '0.1.160' },
      operation: {
        id: OP_UUID,
        status: 'running',
        fromVersion: '0.1.146',
        toVersion: '0.1.160',
        message: null,
        requestedAt: '2026-12-07T01:00:00.000Z',
        finishedAt: null,
      },
    });
    expect(
      parseCloudHostUpdateStatusResponse({
        available: false,
        reason: 'something_new',
        latest: { version: 'latest' },
        operation: { id: OP_UUID, status: 'exploded' },
      }),
    ).toEqual({ supported: true, available: false, reason: null, latest: null, operation: null });
    expect(parseCloudHostUpdateStatusResponse({ available: false, reason: 'host_outdated', latest: null, operation: null }))
      .toEqual({ supported: true, available: false, reason: 'host_outdated', latest: null, operation: null });
    expect(parseCloudHostUpdateStatusResponse({ reason: 'not_running' })).toBeNull();
    expect(parseCloudHostUpdateStatusResponse(null)).toBeNull();

    expect(parseCloudHostUpdateResponse({ id: OP_UUID, status: 'queued' })).toEqual({ id: OP_UUID, status: 'queued' });
    expect(parseCloudHostUpdateResponse({ id: OP_UUID, status: 'pending' })).toBeNull();

    expect(parseCloudHostUpdateRequest({ computerId: COMPUTER_UUID, operationId: OP_UUID })).toEqual({
      computerId: COMPUTER_UUID,
      operationId: OP_UUID,
      force: false,
    });
    expect(parseCloudHostUpdateRequest({ computerId: COMPUTER_UUID, operationId: OP_UUID, force: 'yes' })).toBeNull();
    expect(parseCloudHostUpdateRequest({ computerId: COMPUTER_UUID, operationId: 'op-1' })).toBeNull();

    expect(isCloudHostUpdateInProgress('queued')).toBe(true);
    expect(isCloudHostUpdateInProgress('running')).toBe(true);
    expect(isCloudHostUpdateInProgress('busy')).toBe(false);
    expect(isCloudHostUpdateInProgress(null)).toBe(false);
  });

  it('reads the status and treats an older server (404) as not supported', async () => {
    const { spy, fetchApi } = createMockFetch(async () => ({
      available: false,
      reason: 'not_running',
      latest: { version: '0.1.160' },
      operation: null,
    }));
    const client = createCloudComputerClient({ fetchApi, baseUrl: () => 'https://api.example.test' });

    await expect(client.hostUpdateStatus('bad-id')).rejects.toThrow('[INVALID_PARAMS]');
    await expect(client.hostUpdateStatus(COMPUTER_UUID)).resolves.toMatchObject({
      supported: true,
      available: false,
      reason: 'not_running',
    });
    expect(spy).toHaveBeenCalledWith(HOST_UPDATE_PATH, expect.not.objectContaining({ method: 'POST' }));

    spy.mockRejectedValueOnce(new ServerApiError('NOT_FOUND', 404, 'Not found'));
    await expect(client.hostUpdateStatus(COMPUTER_UUID)).resolves.toEqual({
      supported: false,
      available: false,
      reason: null,
      latest: null,
      operation: null,
    });

    spy.mockResolvedValueOnce({ reason: 'not_running' });
    await expect(client.hostUpdateStatus(COMPUTER_UUID)).rejects.toThrow('[INTERNAL]');
  });

  it('posts only the operation id and force, and maps an unavailable update to a state conflict', async () => {
    const { spy, fetchApi } = createMockFetch(async () => ({ id: OP_UUID, status: 'queued' }));
    const client = createCloudComputerClient({ fetchApi, baseUrl: () => 'https://api.example.test' });

    await expect(
      client.requestHostUpdate({ computerId: 'bad-id', operationId: OP_UUID, force: false }),
    ).rejects.toThrow('[INVALID_PARAMS]');

    await expect(
      client.requestHostUpdate({ computerId: COMPUTER_UUID, operationId: OP_UUID, force: true }),
    ).resolves.toEqual({ id: OP_UUID, status: 'queued' });
    expect(spy).toHaveBeenCalledWith(
      HOST_UPDATE_PATH,
      expect.objectContaining({ method: 'POST', body: { operationId: OP_UUID, force: true } }),
    );

    spy.mockRejectedValueOnce(new ServerApiError('CLOUD_HOST_UPDATE_UNAVAILABLE', 409, 'not available'));
    await expect(
      client.requestHostUpdate({ computerId: COMPUTER_UUID, operationId: OP_UUID, force: false }),
    ).rejects.toMatchObject({ code: 'CLOUD_COMPUTER_STATE_CHANGED' });

    spy.mockRejectedValueOnce(new ServerApiError('FORBIDDEN', 403, 'not owner'));
    await expect(
      client.requestHostUpdate({ computerId: COMPUTER_UUID, operationId: OP_UUID, force: false }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
});
